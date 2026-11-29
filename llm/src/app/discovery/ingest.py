"""
Refresh one verified job board into the shared posting cache.

Rules the code keeps (spec sections 15 and 20):
- A failed fetch never expires postings. Only a successful response can mark a posting expired.
- A successful empty response is a real "no open roles", distinct from a failure.
- Postings are keyed by (board, provider id) and by canonical URL, so repeated runs never duplicate them.
"""

import hashlib
import logging
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

import httpx

from src.app.db.rest import SupabaseRest
from src.app.discovery import liveness, signals
from src.app.discovery.adapters import AdapterError, Posting, adapter_for
from src.app.discovery.contacts.domain import website_from
from src.app.discovery.matching import stack_terms_in

STALE_FEED_AFTER = timedelta(days=30)
# Feed postings this old are almost always filled; boards that keep a role open list it again and it reappears.
MAX_FEED_AGE = timedelta(days=60)
LIVENESS_SWEEP = 80
STORED_DESCRIPTION_CHARS = 20_000

logger = logging.getLogger("JobDiscovery")

CHECK_INTERVAL = timedelta(hours=6)
RETRY_BACKOFF = {
    "rate_limited": timedelta(hours=6),
    "upstream_error": timedelta(hours=2),
    "timeout": timedelta(hours=1),
    "network": timedelta(hours=1),
    "not_found": timedelta(hours=24),
    "malformed": timedelta(hours=24),
    "http_error": timedelta(hours=12),
    "unsupported": timedelta(days=30),
}
UPSERT_CHUNK = 50  # rows per write: 200 rows with long descriptions can pass the 10 s database timeout


@dataclass
class BoardRefreshResult:
    board_id: str
    ok: bool
    error_code: Optional[str] = None
    error_message: Optional[str] = None
    fetched: int = 0
    created: int = 0
    updated: int = 0
    expired: int = 0
    duplicates_skipped: int = 0
    summary: Dict[str, Any] = field(default_factory=dict)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    return value.isoformat()


def content_hash(posting: Posting) -> str:
    raw = "\x1f".join([posting.title, posting.location or "", posting.description, posting.application_url or "",
                       posting.work_mode_hint])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def snippet(description: str, limit: int = 400) -> Optional[str]:
    """The opening of the description for a result card, cut at a word boundary."""
    text = " ".join((description or "").split())
    if len(text) <= limit:
        return text or None
    return f"{text[:limit].rsplit(' ', 1)[0]}…"


def posting_row(board: Dict[str, Any], posting: Posting, now: datetime, first_seen: Optional[str]) -> Dict[str, Any]:
    """Columns for job_postings, with every derived signal computed from explicit text."""
    work_mode = signals.resolve_work_mode(posting.work_mode_hint, posting.location, posting.title, posting.description)
    regions = signals.detect_regions(posting.location, posting.extra_locations, posting.description, work_mode)
    company = posting.company_name or board["company_name"]
    closed = liveness.closed_reason_in_text(posting.title, posting.description, now)
    return {
        "board_id": board["id"],
        "external_id": posting.external_id,
        "canonical_url": posting.canonical_url,
        "application_url": posting.application_url,
        "title": posting.title,
        "company_name": company,
        "dedupe_key": signals.dedupe_key(company, posting.title),
        "source_expires_at": posting.source_expires_at,
        "location": posting.location,
        "work_mode": work_mode,
        "regions": regions,
        "visa_status": signals.detect_visa_status(posting.description),
        "employment_type": posting.employment_type,
        "department": posting.department,
        "description": posting.description[:STORED_DESCRIPTION_CHARS],
        "stack_terms": sorted(stack_terms_in(f"{posting.title}\n{posting.description}")),
        "description_snippet": snippet(posting.description),
        "company_website": website_from(company, [posting.canonical_url, posting.application_url], posting.description),
        "contact_emails": signals.listed_contacts(posting.description),
        "published_at": posting.published_at,
        "source_updated_at": posting.source_updated_at,
        "content_hash": content_hash(posting),
        "listing_status": "expired" if closed else "active",
        "expired_reason": closed,
        "first_seen_at": first_seen or _iso(now),
        "last_seen_at": _iso(now),
        "last_verified_at": _iso(now),
    }


def _fit(value: Optional[str], limit: int) -> Optional[str]:
    """Clamp text to its column limit and drop NUL bytes, which Postgres text cannot store."""
    if value is None:
        return None
    value = value.replace("\x00", "")
    return value[:limit] if len(value) > limit else value


def _clamp(posting: Posting) -> Posting:
    """Every field within the job_postings column limits, so one long value never fails a whole board."""
    posting.external_id = _fit(posting.external_id, 200) or ""
    posting.title = _fit(posting.title, 300) or "Untitled role"
    posting.location = _fit(posting.location, 300)
    posting.employment_type = _fit(posting.employment_type, 100)
    posting.department = _fit(posting.department, 200)
    posting.company_name = _fit(posting.company_name, 300)
    posting.description = _fit(posting.description, STORED_DESCRIPTION_CHARS) or ""
    if posting.application_url and len(posting.application_url) > 2000:
        posting.application_url = None
    return posting


def _valid(posting: Posting) -> bool:
    return bool(posting.external_id and posting.title and posting.canonical_url.startswith(("https://", "http://")))


async def _record_board_state(rest: SupabaseRest, board: Dict[str, Any], values: Dict[str, Any]) -> None:
    await rest.update("job_boards", {"id": f"eq.{board['id']}"}, values)


async def refresh_board(rest: SupabaseRest, board: Dict[str, Any], client: httpx.AsyncClient) -> BoardRefreshResult:
    """Fetch one board and store the result. `rest` must be the service credential (shared tables)."""
    now = _now()
    result = BoardRefreshResult(board_id=board["id"], ok=False)
    adapter = None
    try:
        adapter = adapter_for(board["provider"])
        postings = await adapter.fetch(client, board["board_key"])
    except AdapterError as e:
        result.error_code, result.error_message = e.code, e.message
        status = "failing" if board.get("verification_status") == "verified" else board.get("verification_status")
        await _record_board_state(rest, board, {
            "last_checked_at": _iso(now),
            "last_error_at": _iso(now),
            "last_error_code": e.code,
            "verification_status": status,
            "next_check_at": _iso(now + RETRY_BACKOFF.get(e.code, timedelta(hours=6))),
        })
        return result

    seen_ids: set = set()
    unique: List[Posting] = []
    for posting in postings:
        posting = _clamp(posting)
        if not _valid(posting) or len(posting.canonical_url) > 2000:
            continue
        if posting.external_id in seen_ids:
            result.duplicates_skipped += 1
            continue
        seen_ids.add(posting.external_id)
        unique.append(posting)
    result.fetched = len(unique)

    existing_rows = await rest.select("job_postings", {
        "board_id": f"eq.{board['id']}",
        "select": "id,external_id,content_hash,listing_status,first_seen_at,last_seen_at,source_expires_at",
    })
    existing = {row["external_id"]: row for row in existing_rows}

    rows: List[Dict[str, Any]] = []
    for posting in unique:
        previous = existing.get(posting.external_id)
        row = posting_row(board, posting, now, previous["first_seen_at"] if previous else None)
        if previous:
            if previous["content_hash"] != row["content_hash"] or previous["listing_status"] != "active":
                result.updated += 1
        else:
            result.created += 1
        if (not adapter.complete_listing and row["listing_status"] == "active"
                and (row.get("published_at") or "9999") < _iso(now - MAX_FEED_AGE)):
            row["listing_status"], row["expired_reason"] = "expired", "older_than_60_days"
        rows.append(row)

    for start in range(0, len(rows), UPSERT_CHUNK):
        await rest.upsert("job_postings", rows[start:start + UPSERT_CHUNK], on_conflict="board_id,external_id")

    # A complete board response is authoritative: postings it no longer lists are expired. A job feed only returns
    # its newest window, so there a posting expires when the feed's own expiry date passes or it has not been seen
    # for 30 days. Expiry is a state, not a delete, so saved jobs and outreach history keep pointing at the posting.
    fetched_ids = {p.external_id for p in unique}
    gone: Dict[str, List[str]] = {}
    if adapter.complete_listing:
        for row in existing_rows:
            if row["listing_status"] == "active" and row["external_id"] not in fetched_ids:
                gone.setdefault("removed_from_board", []).append(row["external_id"])
    else:
        stale_before = _iso(now - STALE_FEED_AFTER)
        for row in existing_rows:
            if row["listing_status"] != "active" or row["external_id"] in fetched_ids:
                continue
            if (row.get("source_expires_at") or "9999") < _iso(now):
                gone.setdefault("feed_expiry", []).append(row["external_id"])
            elif (row.get("last_seen_at") or "") < stale_before:
                gone.setdefault("not_seen_30_days", []).append(row["external_id"])
    for reason, ids in gone.items():
        for start in range(0, len(ids), UPSERT_CHUNK):
            chunk = ids[start:start + UPSERT_CHUNK]
            quoted = ",".join('"' + value.replace('"', '\\"') + '"' for value in chunk)
            await rest.update("job_postings", {
                "board_id": f"eq.{board['id']}",
                "external_id": f"in.({quoted})",
            }, {"listing_status": "expired", "expired_reason": reason, "last_verified_at": _iso(now)})
    result.expired = sum(len(ids) for ids in gone.values()) + sum(
        1 for row in rows if row["listing_status"] == "expired")

    await _record_board_state(rest, board, {
        "verification_status": "verified",
        "last_checked_at": _iso(now),
        "last_success_at": _iso(now),
        "last_error_code": None,
        "next_check_at": _iso(now + CHECK_INTERVAL),
    })
    result.ok = True
    result.summary = {"fetched": result.fetched, "created": result.created, "updated": result.updated,
                      "expired": result.expired}
    return result


async def due_boards(rest: SupabaseRest, limit: int) -> List[Dict[str, Any]]:
    return await rest.select("job_boards", {
        "is_enabled": "eq.true",
        "verification_status": "neq.disabled",
        "next_check_at": f"lte.{_iso(_now())}",
        "order": "next_check_at.asc",
        "limit": str(limit),
    })



async def sweep_liveness(rest: SupabaseRest, client: httpx.AsyncClient, limit: int = LIVENESS_SWEEP,
                         concurrency: int = 6) -> Dict[str, int]:
    """Open the least recently verified feed postings and close the ones whose page is gone or says closed.
    Company boards need no sweep: their full listing already tells which roles closed."""
    import asyncio

    rows = await rest.select("job_postings", {
        "select": "id,canonical_url,application_url,job_boards!inner(source_kind)",
        "job_boards.source_kind": "eq.job_feed", "listing_status": "eq.active",
        "order": "last_verified_at.asc", "limit": str(limit),
    })
    counts = {"checked": 0, "closed": 0, "unknown": 0}
    gate = asyncio.Semaphore(concurrency)

    async def one(row: Dict[str, Any]) -> None:
        async with gate:
            verdict = await liveness.check_url(client, row.get("application_url") or row["canonical_url"])
        counts["checked"] += 1
        now = _iso(_now())
        if verdict.state == "dead":
            counts["closed"] += 1
            await rest.update("job_postings", {"id": f"eq.{row['id']}"},
                              {"listing_status": "expired", "expired_reason": verdict.reason, "last_verified_at": now})
        elif verdict.state == "alive":
            await rest.update("job_postings", {"id": f"eq.{row['id']}"}, {"last_verified_at": now})
        else:
            counts["unknown"] += 1

    await asyncio.gather(*(one(r) for r in rows))
    return counts
