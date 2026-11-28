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
from src.app.discovery import signals
from src.app.discovery.adapters import AdapterError, Posting, adapter_for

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
UPSERT_CHUNK = 200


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


def posting_row(board: Dict[str, Any], posting: Posting, now: datetime, first_seen: Optional[str]) -> Dict[str, Any]:
    """Columns for job_postings, with every derived signal computed from explicit text."""
    work_mode = signals.resolve_work_mode(posting.work_mode_hint, posting.location, posting.title, posting.description)
    regions = signals.detect_regions(posting.location, posting.extra_locations, posting.description, work_mode)
    return {
        "board_id": board["id"],
        "external_id": posting.external_id,
        "canonical_url": posting.canonical_url,
        "application_url": posting.application_url,
        "title": posting.title,
        "company_name": board["company_name"],
        "location": posting.location,
        "work_mode": work_mode,
        "regions": regions,
        "visa_status": signals.detect_visa_status(posting.description),
        "employment_type": posting.employment_type,
        "department": posting.department,
        "description": posting.description,
        "contact_emails": signals.listed_contacts(posting.description),
        "published_at": posting.published_at,
        "source_updated_at": posting.source_updated_at,
        "content_hash": content_hash(posting),
        "listing_status": "active",
        "first_seen_at": first_seen or _iso(now),
        "last_seen_at": _iso(now),
        "last_verified_at": _iso(now),
    }


def _valid(posting: Posting) -> bool:
    return bool(posting.external_id and posting.title and posting.canonical_url.startswith(("https://", "http://")))


async def _record_board_state(rest: SupabaseRest, board: Dict[str, Any], values: Dict[str, Any]) -> None:
    await rest.update("job_boards", {"id": f"eq.{board['id']}"}, values)


async def refresh_board(rest: SupabaseRest, board: Dict[str, Any], client: httpx.AsyncClient) -> BoardRefreshResult:
    """Fetch one board and store the result. `rest` must be the service credential (shared tables)."""
    now = _now()
    result = BoardRefreshResult(board_id=board["id"], ok=False)
    try:
        postings = await adapter_for(board["provider"]).fetch(client, board["board_key"])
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
        if not _valid(posting):
            continue
        if posting.external_id in seen_ids:
            result.duplicates_skipped += 1
            continue
        seen_ids.add(posting.external_id)
        unique.append(posting)
    result.fetched = len(unique)

    existing_rows = await rest.select("job_postings", {
        "board_id": f"eq.{board['id']}",
        "select": "id,external_id,content_hash,listing_status,first_seen_at",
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
        rows.append(row)

    for start in range(0, len(rows), UPSERT_CHUNK):
        await rest.upsert("job_postings", rows[start:start + UPSERT_CHUNK], on_conflict="board_id,external_id")

    # A successful response is authoritative for this board: postings it no longer lists are expired.
    # Expiry is a state, not a delete, so saved jobs and outreach history keep pointing at the posting.
    fetched_ids = {p.external_id for p in unique}
    gone = [row["external_id"] for row in existing_rows
            if row["listing_status"] == "active" and row["external_id"] not in fetched_ids]
    for start in range(0, len(gone), UPSERT_CHUNK):
        chunk = gone[start:start + UPSERT_CHUNK]
        quoted = ",".join('"' + value.replace('"', '\\"') + '"' for value in chunk)
        await rest.update("job_postings", {
            "board_id": f"eq.{board['id']}",
            "external_id": f"in.({quoted})",
        }, {"listing_status": "expired", "last_verified_at": _iso(now)})
    result.expired = len(gone)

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

