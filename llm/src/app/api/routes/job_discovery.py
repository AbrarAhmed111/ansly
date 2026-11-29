"""
Job Discovery API: verified company boards, a discovery profile, filtered and scored postings, and each user's own
state (saved, hidden, clicked, applied, emailed) for a posting.

Shared board and posting tables use the server credential (get_service_rest). User-owned rows use the signed-in
user's token, so row-level security applies to them.
"""

import asyncio
import json
import logging
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, status
from fastapi.responses import Response

from src.app.api.deps import get_rest, get_service_rest
from src.app.core.auth import AuthUser, get_current_user
from src.app.core.config import get_settings
from src.app.core.http import shared_client
from src.app.core.rate_limit import check_rate_limit
from src.app.db.rest import SupabaseError, SupabaseRest
from src.app.discovery import ingest, liveness, signals
from src.app.discovery.adapters import SOURCE_NAMES, AdapterError, adapter_for
from src.app.discovery.boards import BoardUrlError, board_listing_url, parse_board_url
from src.app.discovery.matching import profile_terms
from src.app.discovery.search import (
    DEFAULT_STATUSES,
    SORTS,
    VISA_PREFERENCES,
    SearchCriteria,
    UserContext,
    clean_terms,
    dedupe,
    normalize_url,
    posting_status,
    score_for,
    search,
    state_flags,
)
from src.app.schemas.job_discovery import (
    ApplyOut,
    BoardNominateRequest,
    BoardOut,
    ContactOut,
    DiscoveryProfileIn,
    DiscoveryProfileOut,
    OutreachRecordIn,
    PostingDetailOut,
    PostingOut,
    PostingPage,
    RefreshRequest,
    RunOut,
    SourceLink,
    StateIn,
    StateOut,
)

logger = logging.getLogger("JobDiscovery")

router = APIRouter(prefix="/jobs/discovery", tags=["Job Discovery"])

MAX_REFRESH_BOARDS = 400
REFRESH_CONCURRENCY = 6
MAX_POSTING_ROWS = 6000
RUN_COLUMNS = ("id,status,boards_checked,discovered_count,updated_count,expired_count,duplicates_skipped,"
               "errors_count,started_at,completed_at,summary")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _db_error(message: str, error: SupabaseError) -> HTTPException:
    logger.error(f"{message}: {error}")
    return HTTPException(status.HTTP_502_BAD_GATEWAY, "Job Discovery could not reach the database. Try again.")


def _board_out(row: Dict[str, Any]) -> BoardOut:
    return BoardOut(
        id=row["id"], provider=row["provider"], source_kind=row.get("source_kind") or "company_board",
        board_key=row["board_key"], company_name=row["company_name"],
        careers_url=row.get("official_careers_url") or board_listing_url(row["provider"], row["board_key"]),
        verification_status=row["verification_status"], is_enabled=row["is_enabled"],
        last_checked_at=row.get("last_checked_at"), last_success_at=row.get("last_success_at"),
        last_error_code=row.get("last_error_code"),
    )


def _profile_out(row: Dict[str, Any]) -> DiscoveryProfileOut:
    return DiscoveryProfileOut(
        id=row["id"], name=row["name"], target_roles=row["target_roles"], include_keywords=row["include_keywords"],
        exclude_keywords=row["exclude_keywords"], work_modes=row["work_modes"], regions=row["regions"],
        exclude_regions=row["exclude_regions"], include_unknown_region=row["include_unknown_region"],
        visa_preference=row["visa_preference"], auto_outreach=row["auto_outreach"], updated_at=row.get("updated_at"),
    )


async def _active_profile(rest: SupabaseRest) -> Optional[Dict[str, Any]]:
    rows = await rest.select("job_discovery_profiles", {"active": "eq.true", "limit": "1",
                                                        "order": "updated_at.desc"})
    return rows[0] if rows else None


async def _user_context(rest: SupabaseRest, profile: Optional[Dict[str, Any]]) -> UserContext:
    """Profile terms, target roles, and this user's state, read with the user's token (row-level security)."""
    skills, experiences, projects, states, runs = await asyncio.gather(
        rest.select("skills", {"select": "name"}),
        rest.select("experiences", {"select": "title,technologies"}),
        rest.select("projects", {"select": "technologies"}),
        rest.select("job_user_states", {"select": "*", "limit": "10000"}),
        rest.select("application_runs", {"select": "job_url,status",
                                         "status": "in.(submitted,email_sent)", "limit": "2000"}),
    )
    tech: List[str] = []
    for experience in experiences:
        tech.extend(experience.get("technologies") or [])
        if experience.get("title"):
            tech.append(experience["title"])
    for project in projects:
        tech.extend(project.get("technologies") or [])
    profile_values = profile or {}
    return UserContext(
        states={row["posting_id"]: row for row in states},
        applied_urls={normalize_url(run["job_url"]) for run in runs if run.get("job_url")} - {""},
        profile_skills=profile_terms([s["name"] for s in skills], tech),
        target_roles=profile_values.get("target_roles") or [],
        include_keywords=profile_values.get("include_keywords") or [],
    )


def _contacts(posting: Dict[str, Any]) -> List[ContactOut]:
    return [ContactOut(**c) for c in posting.get("contact_emails") or []
            if c.get("contact_type") in ("recruitment", "general_company_contact")]


def _state_out(flags: Dict[str, Any], statuses: List[str]) -> StateOut:
    return StateOut(
        statuses=statuses, saved=flags["saved"], hidden=flags["hidden"], clicked_at=flags["clicked_at"],
        applied_at=flags["applied_at"], outreach_id=flags["outreach_id"], outreach_status=flags["outreach_status"],
        outreach_sent_at=flags["outreach_sent_at"], notes=flags["notes"],
    )


def _source_links(items: List[Dict[str, Any]]) -> List[SourceLink]:
    return [SourceLink(provider=i["provider"], source_name=SOURCE_NAMES.get(i["provider"], i["provider"]), url=i["url"])
            for i in items if i.get("url")]


def _posting_out(posting: Dict[str, Any], flags: Dict[str, Any], fit: Any) -> PostingOut:
    board = posting.get("job_boards") or {}
    provider = board.get("provider") or ""
    statuses = sorted(posting_status(flags))
    return PostingOut(
        id=posting["id"], title=posting["title"], company_name=posting["company_name"],
        provider=provider, source_name=SOURCE_NAMES.get(provider, provider),
        source_kind=board.get("source_kind") or "company_board",
        also_listed_on=_source_links(posting.get("also_listed_on") or []),
        location=posting.get("location"), work_mode=posting["work_mode"],
        regions=posting.get("regions") or [], visa_status=posting["visa_status"],
        employment_type=posting.get("employment_type"), department=posting.get("department"),
        published_at=posting.get("published_at"), first_seen_at=posting["first_seen_at"],
        last_seen_at=posting["last_seen_at"], listing_status=posting["listing_status"],
        canonical_url=posting["canonical_url"], application_url=posting.get("application_url"),
        snippet=posting.get("description_snippet"), company_website=posting.get("company_website"),
        contacts=_contacts(posting), score=fit.score, match_category=fit.category,
        matched_skills=fit.matched_skills, missing_skills=fit.missing_skills, reason=fit.reason,
        state=_state_out(flags, statuses),
    )


# Regions a wanted region is reachable from: Pakistan and India sit inside Asia, everything inside Worldwide.
_REGION_REACH = {"pakistan": ("pakistan", "asia"), "india": ("india", "asia")}


def _term(value: str) -> str:
    """A keyword safe inside a PostgREST filter expression."""
    return "".join(ch for ch in value if ch not in ',()"*\\:{}').strip()[:60]


def _db_filters(criteria: Optional[SearchCriteria]) -> Dict[str, str]:
    """The user's filters as PostgREST conditions, so they search the whole cache rather than only the newest rows.
    Python applies the same filters again afterwards (search.matches), so both always agree."""
    params: Dict[str, str] = {}
    if criteria is None:
        return params
    ands: List[str] = []
    if criteria.work_modes:
        params["work_mode"] = f"in.({','.join(criteria.work_modes)})"
    if criteria.regions:
        reach = {"worldwide"}
        for region in criteria.regions:
            reach.update(_REGION_REACH.get(region, (region,)))
        region_or = f"regions.ov.{{{','.join(sorted(reach))}}}"
        ands.append(f"or({region_or},regions.eq.{{}})" if criteria.include_unknown_region else region_or)
    if criteria.visa_preference == "sponsorship_offered":
        params["visa_status"] = "eq.sponsorship_offered"
    elif criteria.visa_preference == "no_authorization_required":
        params["visa_status"] = "not.in.(authorization_required,no_sponsorship)"
    if criteria.has_email:
        params["contact_emails"] = "neq.[]"
    if criteria.company and _term(criteria.company):
        params["company_name"] = f"ilike.*{_term(criteria.company)}*"
    if criteria.posted_within_days:
        since = (datetime.now(timezone.utc) - timedelta(days=criteria.posted_within_days)).isoformat()
        ands.append(f"or(published_at.gte.{since},and(published_at.is.null,first_seen_at.gte.{since}))")
    tokens = [t for t in (_term(x) for x in criteria.query.split()) if t]
    for token in tokens:
        ands.append(f"or(title.ilike.*{token}*,company_name.ilike.*{token}*,description.ilike.*{token}*)")
    words = [t for t in (_term(x) for x in criteria.include) if t]
    if words:
        one = [f"or(title.ilike.*{w}*,description.ilike.*{w}*)" for w in words]
        ands.extend(one if criteria.include_mode == "all" else [f"or({','.join(c[3:-1] for c in one)})"])
    for word in (t for t in (_term(x) for x in criteria.exclude) if t):
        ands.append(f"title.not.ilike.*{word}*")
        ands.append(f"description.not.ilike.*{word}*")
    if ands:
        params["and"] = f"({','.join(ands)})"
    return params


# Everything a result card needs, without the description: 1,000 rows of this are ~0.6 MB, with descriptions ~6.5 MB.
LIST_COLUMNS = (
    "id,board_id,canonical_url,application_url,title,company_name,location,work_mode,regions,visa_status,"
    "employment_type,department,contact_emails,published_at,first_seen_at,last_seen_at,listing_status,dedupe_key,"
    "stack_terms,description_snippet,company_website,job_boards!inner(provider,is_enabled,verification_status,source_kind)"
)
# Shared posting rows per filter set, for a few seconds: "Show more" and quick filter changes reuse them, while
# a running refresh still shows new jobs within moments. Rows are public listings; user state is applied per request.
_ROWS_CACHE: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}
ROWS_CACHE_SECONDS = 15.0
PARALLEL_PAGES = 6
PAGE_ROWS = 1000  # Supabase returns at most 1,000 rows per request


async def _load_postings(service: SupabaseRest, criteria: Optional[SearchCriteria] = None) -> List[Dict[str, Any]]:
    """Every posting that passes the database filters, newest first, up to MAX_POSTING_ROWS, read in pages."""
    params = {
        "select": LIST_COLUMNS,
        "job_boards.is_enabled": "eq.true",
        "job_boards.verification_status": "neq.disabled",
        "listing_status": "eq.active",
        **_db_filters(criteria),
        "order": "published_at.desc.nullslast,id",
    }
    key = json.dumps(params, sort_keys=True)
    cached = _ROWS_CACHE.get(key)
    if cached and time.monotonic() - cached[0] < ROWS_CACHE_SECONDS:
        return cached[1]

    async def page(offset: int) -> List[Dict[str, Any]]:
        return await service.select("job_postings", {**params, "limit": str(PAGE_ROWS), "offset": str(offset)})

    rows = await page(0)
    if len(rows) == PAGE_ROWS:
        # More than one page: read the rest in parallel instead of one after another.
        offsets = list(range(PAGE_ROWS, MAX_POSTING_ROWS, PAGE_ROWS))
        for start in range(0, len(offsets), PARALLEL_PAGES):
            pages = await asyncio.gather(*(page(o) for o in offsets[start:start + PARALLEL_PAGES]))
            for chunk in pages:
                rows.extend(chunk)
            if any(len(chunk) < PAGE_ROWS for chunk in pages):
                break
    if len(_ROWS_CACHE) > 200:
        _ROWS_CACHE.clear()
    _ROWS_CACHE[key] = (time.monotonic(), rows)
    return rows


def _safe_http_url(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    parsed = urlparse(value)
    return value if parsed.scheme in ("http", "https") and parsed.hostname else None


# Profile -----------------------------------------------------------------------------------------------------------


@router.get("/profile", response_model=Optional[DiscoveryProfileOut], summary="The active job-discovery profile")
async def get_profile(user: AuthUser = Depends(get_current_user), rest: SupabaseRest = Depends(get_rest)):
    try:
        row = await _active_profile(rest)
    except SupabaseError as e:
        raise _db_error("Could not load the discovery profile", e) from e
    return _profile_out(row) if row else None


@router.put("/profile", response_model=DiscoveryProfileOut, summary="Save the active job-discovery profile")
async def save_profile(body: DiscoveryProfileIn, user: AuthUser = Depends(get_current_user),
                       rest: SupabaseRest = Depends(get_rest)) -> DiscoveryProfileOut:
    values = {
        "name": body.name.strip() or "My job search",
        "target_roles": clean_terms(body.target_roles),
        "include_keywords": clean_terms(body.include_keywords),
        "exclude_keywords": clean_terms(body.exclude_keywords),
        "work_modes": list(dict.fromkeys(body.work_modes)),
        "regions": [r for r in dict.fromkeys(body.regions) if r in signals.REGIONS],
        "exclude_regions": [r for r in dict.fromkeys(body.exclude_regions) if r in signals.REGIONS],
        "include_unknown_region": body.include_unknown_region,
        "visa_preference": body.visa_preference,
        "auto_outreach": body.auto_outreach,
    }
    try:
        current = await _active_profile(rest)
        if current:
            rows = await rest.update("job_discovery_profiles", {"id": f"eq.{current['id']}"}, values)
            row = rows[0] if rows else current
        else:
            row = await rest.insert("job_discovery_profiles", {**values, "user_id": str(user.id), "active": True})
    except SupabaseError as e:
        raise _db_error("Could not save the discovery profile", e) from e
    return _profile_out(row)


# Boards ------------------------------------------------------------------------------------------------------------


@router.get("/boards", response_model=List[BoardOut], summary="Verified company job boards Ansly reads")
async def list_boards(user: AuthUser = Depends(get_current_user),
                      service: SupabaseRest = Depends(get_service_rest)) -> List[BoardOut]:
    try:
        rows = await service.select("job_boards", {"order": "company_name.asc", "limit": "500"})
    except SupabaseError as e:
        raise _db_error("Could not load job boards", e) from e
    return [_board_out(r) for r in rows if r["verification_status"] != "disabled"]


@router.post("/boards", response_model=BoardOut, status_code=status.HTTP_201_CREATED,
             summary="Add a company job board from its public link")
async def nominate_board(body: BoardNominateRequest, user: AuthUser = Depends(get_current_user),
                         rest: SupabaseRest = Depends(get_rest),
                         service: SupabaseRest = Depends(get_service_rest)) -> BoardOut:
    try:
        ref = parse_board_url(body.url)
    except BoardUrlError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e
    await check_rate_limit(rest, get_settings().RATE_LIMIT_PER_MINUTE)
    try:
        existing = await service.select("job_boards", {"provider": f"eq.{ref.provider}",
                                                       "board_key": f"eq.{ref.board_key}", "limit": "1"})
    except SupabaseError as e:
        raise _db_error("Could not check job boards", e) from e
    if existing:
        return _board_out(existing[0])
    # Only a board that answers with postings is stored. The fetch is the verification.
    try:
        await adapter_for(ref.provider).fetch(shared_client(), ref.board_key)
    except AdapterError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            f"{e.message} Check the link and try again.") from e
    try:
        row = await service.insert("job_boards", {
            "provider": ref.provider, "board_key": ref.board_key, "company_name": body.company_name.strip(),
            "official_careers_url": ref.careers_url, "verification_status": "nominated", "is_enabled": True,
            "next_check_at": _now_iso(),
        })
        board = await service.select("job_boards", {"id": f"eq.{row['id']}", "limit": "1"})
        result = await ingest.refresh_board(service, board[0], shared_client())
    except SupabaseError as e:
        raise _db_error("Could not save the job board", e) from e
    if not result.ok:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "The board could not be read. Try again later.")
    fresh = await service.select("job_boards", {"id": f"eq.{row['id']}", "limit": "1"})
    return _board_out(fresh[0])


# Refresh -----------------------------------------------------------------------------------------------------------


async def _run_refresh(run_id: str, board_ids: List[str], user_token: str) -> None:
    """Background refresh. Each source is stored as soon as it is read and the run row is updated after every
    source, so the page shows jobs while the rest are still loading. Feeds go first: they carry the most jobs."""
    settings = get_settings()
    service = SupabaseRest(settings, settings.SUPABASE_SERVICE_ROLE_KEY)
    user_rest = SupabaseRest(settings, user_token)
    totals = {"boards_checked": 0, "discovered_count": 0, "updated_count": 0, "expired_count": 0,
              "duplicates_skipped": 0, "errors_count": 0}
    errors: List[Dict[str, str]] = []
    summary: Dict[str, Any] = {"errors": errors, "total_boards": 0}
    lock = asyncio.Lock()

    async def save(status_value: str = "running", **extra: Any) -> None:
        # heartbeat_at shows the run is alive; a run silent for RUN_STALE_AFTER was interrupted (a server restart).
        values: Dict[str, Any] = {**totals, "status": status_value,
                                  "summary": {**summary, "errors": errors[:50], "heartbeat_at": _now_iso()}, **extra}
        try:
            await user_rest.update("job_discovery_runs", {"id": f"eq.{run_id}"}, values)
        except SupabaseError as e:
            logger.warning(f"Could not save discovery run progress {run_id}: {e}")

    try:
        if board_ids:
            boards = await service.select("job_boards", {"id": f"in.({','.join(board_ids)})",
                                                         "is_enabled": "eq.true", "limit": "100"})
        else:
            boards = await ingest.due_boards(service, MAX_REFRESH_BOARDS)
        boards.sort(key=lambda b: 0 if b.get("source_kind") == "job_feed" else 1)
        chosen = boards[:MAX_REFRESH_BOARDS]
        summary["total_boards"] = len(chosen)
        await save()
        client = shared_client()
        gate = asyncio.Semaphore(REFRESH_CONCURRENCY)

        async def one(board: Dict[str, Any]) -> None:
            async with gate:
                try:
                    result = await ingest.refresh_board(service, board, client)
                except SupabaseError as e:  # One board's database error must not stop the others.
                    logger.error(f"Job discovery could not store board {board['id']}: {e}")
                    result = ingest.BoardRefreshResult(board_id=board["id"], ok=False, error_code="store_failed")
                except Exception as e:  # Nor may any other surprise from one source.
                    logger.exception(f"Job discovery failed on board {board['id']}: {e}")
                    result = ingest.BoardRefreshResult(board_id=board["id"], ok=False, error_code="unexpected")
            async with lock:
                totals["boards_checked"] += 1
                totals["discovered_count"] += result.created
                totals["updated_count"] += result.updated
                totals["expired_count"] += result.expired
                totals["duplicates_skipped"] += result.duplicates_skipped
                if not result.ok:
                    totals["errors_count"] += 1
                    errors.append({"company": board["company_name"], "code": result.error_code or "error"})
                await save()

        await asyncio.gather(*(one(b) for b in chosen))
        # Then open the least recently checked feed postings and close any whose page is gone.
        try:
            sweep = await ingest.sweep_liveness(service, client)
            totals["expired_count"] += sweep["closed"]
            summary["liveness"] = sweep
        except Exception as e:  # The sweep is a bonus; the sources it follows are already stored.
            logger.exception(f"Job discovery liveness sweep failed: {e}")
        await save("completed", completed_at=_now_iso())
    except Exception as e:  # The run row must end in a terminal state even when something unexpected fails.
        logger.exception(f"Job discovery run {run_id} failed: {e}")
        summary["failure"] = "unexpected"
        await save("failed", completed_at=_now_iso())


@router.post("/refresh", response_model=RunOut, status_code=status.HTTP_202_ACCEPTED,
             summary="Start a background refresh of due job boards")
async def refresh(body: RefreshRequest, background: BackgroundTasks, user: AuthUser = Depends(get_current_user),
                  rest: SupabaseRest = Depends(get_rest), service: SupabaseRest = Depends(get_service_rest)) -> RunOut:
    await check_rate_limit(rest, get_settings().RATE_LIMIT_PER_MINUTE)
    try:
        running = await rest.select("job_discovery_runs", {"status": "eq.running", "order": "started_at.desc"})
        for run in running:
            if _alive(run):
                return _run_out(run)
            # Its server process stopped (a deploy or restart) before it finished: close it, keep what it stored.
            await rest.update("job_discovery_runs", {"id": f"eq.{run['id']}"}, {
                "status": "failed", "completed_at": _now_iso(),
                "summary": {**(run.get("summary") or {}), "failure": "interrupted"},
            })
        row = await rest.insert("job_discovery_runs", {"user_id": str(user.id), "status": "running"})
        # Two requests at the same moment (two tabs, a double click) can both get here. The earliest run wins;
        # a later one closes itself and hands back the winner, so sources are never read twice in parallel.
        live = [r for r in await rest.select("job_discovery_runs", {"status": "eq.running", "order": "started_at.asc"})
                if _alive(r)]
        first = live[0] if live else row
        if first["id"] != row["id"]:
            await rest.update("job_discovery_runs", {"id": f"eq.{row['id']}"}, {
                "status": "failed", "completed_at": _now_iso(), "summary": {"failure": "duplicate"}})
            return _run_out(first)
    except SupabaseError as e:
        raise _db_error("Could not start a discovery run", e) from e
    background.add_task(_run_refresh, row["id"], [str(b) for b in body.board_ids], user.token)
    return _run_out(row)


RUN_STALE_AFTER = timedelta(minutes=3)


def _alive(run: Dict[str, Any]) -> bool:
    """A running run that saved progress recently. Runs save after every source, so silence means it stopped."""
    stamp = (run.get("summary") or {}).get("heartbeat_at") or run.get("started_at")
    try:
        when = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
    except ValueError:
        return False
    return datetime.now(timezone.utc) - when < RUN_STALE_AFTER


def _run_out(row: Dict[str, Any]) -> RunOut:
    return RunOut(
        id=row["id"], status=row["status"], boards_checked=row.get("boards_checked", 0),
        discovered_count=row.get("discovered_count", 0), updated_count=row.get("updated_count", 0),
        expired_count=row.get("expired_count", 0), duplicates_skipped=row.get("duplicates_skipped", 0),
        errors_count=row.get("errors_count", 0), started_at=row.get("started_at") or _now_iso(),
        completed_at=row.get("completed_at"), summary=row.get("summary") or {},
    )


@router.get("/runs/latest", response_model=Optional[RunOut], summary="The most recent discovery run")
async def latest_run(user: AuthUser = Depends(get_current_user), rest: SupabaseRest = Depends(get_rest)):
    try:
        rows = await rest.select("job_discovery_runs", {"select": RUN_COLUMNS, "order": "started_at.desc", "limit": "1"})
    except SupabaseError as e:
        raise _db_error("Could not load discovery runs", e) from e
    return _run_out(rows[0]) if rows else None


# Postings ----------------------------------------------------------------------------------------------------------


@router.get("/postings", response_model=PostingPage, summary="Search and filter discovered postings")
async def list_postings(
    work_mode: List[str] = Query(default=[]),
    region: List[str] = Query(default=[]),
    exclude_region: List[str] = Query(default=[]),
    include_unknown_region: bool = False,
    visa: str = "any",
    include: List[str] = Query(default=[]),
    include_mode: str = "any",
    exclude: List[str] = Query(default=[]),
    q: str = Query(default="", max_length=200),
    status_filter: List[str] = Query(default=[], alias="status"),
    posted_within_days: Optional[int] = Query(default=None, ge=1, le=365),
    min_score: int = Query(default=0, ge=0, le=100),
    company: str = Query(default="", max_length=200),
    sort: str = "relevance",
    has_email: bool = False,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0, le=5000),
    user: AuthUser = Depends(get_current_user),
    rest: SupabaseRest = Depends(get_rest),
    service: SupabaseRest = Depends(get_service_rest),
) -> PostingPage:
    if visa not in VISA_PREFERENCES:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown visa filter.")
    if sort not in SORTS:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown sort.")
    if include_mode not in ("any", "all"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "include_mode must be any or all.")
    unknown_status = [s for s in status_filter if s not in DEFAULT_STATUSES + ("hidden",)]
    if unknown_status:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown status filter.")
    regions = [r for r in dict.fromkeys(region) if r in signals.REGIONS]
    if len(regions) != len(set(region)):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown region filter.")
    criteria = SearchCriteria(
        work_modes=[m for m in dict.fromkeys(work_mode) if m in ("remote", "hybrid", "onsite")],
        regions=regions,
        exclude_regions=[r for r in dict.fromkeys(exclude_region) if r in signals.REGIONS],
        include_unknown_region=include_unknown_region,
        visa_preference=visa, include=clean_terms(include), include_mode=include_mode,
        exclude=clean_terms(exclude), query=q.strip(), statuses=list(dict.fromkeys(status_filter)),
        posted_within_days=posted_within_days, min_score=min_score, company=company.strip(), sort=sort,
        has_email=has_email,
    )
    try:
        profile = await _active_profile(rest)
        ctx = await _user_context(rest, profile)
        postings = dedupe(await _load_postings(service, criteria), ctx)
    except SupabaseError as e:
        raise _db_error("Could not load postings", e) from e
    counts: Dict[str, int] = {s: 0 for s in ("new", "saved", "clicked", "applied", "emailed", "hidden")}
    for posting in postings:
        for s in posting_status(state_flags(ctx.states.get(posting["id"]), posting, ctx)):
            counts[s] += 1

    results = search(postings, criteria, ctx)
    page = results[offset:offset + limit]
    items = [_posting_out(p, f, fit) for p, f, fit in page]
    return PostingPage(total=len(results), limit=limit, offset=offset, status_counts=counts, items=items)


@router.get("/postings/{posting_id}", response_model=PostingDetailOut, summary="One discovered posting, with its match")
async def get_posting(posting_id: UUID, user: AuthUser = Depends(get_current_user),
                      rest: SupabaseRest = Depends(get_rest), service: SupabaseRest = Depends(get_service_rest)):
    try:
        rows = await service.select("job_postings", {
            "id": f"eq.{posting_id}", "select": "*,job_boards!inner(provider,is_enabled,verification_status,source_kind)",
            "job_boards.is_enabled": "eq.true", "limit": "1",
        })
        if not rows:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "This job is no longer available.")
        twins: List[Dict[str, Any]] = []
        if rows[0].get("dedupe_key"):
            twins = await service.select("job_postings", {
                "dedupe_key": f"eq.{rows[0]['dedupe_key']}", "listing_status": "eq.active",
                "select": "id,board_id,canonical_url,job_boards!inner(provider,is_enabled)",
                "job_boards.is_enabled": "eq.true", "limit": "20",
            })
        profile = await _active_profile(rest)
        ctx = await _user_context(rest, profile)
    except SupabaseError as e:
        raise _db_error("Could not load this posting", e) from e
    posting = rows[0]
    posting["also_listed_on"] = [
        {"provider": (t.get("job_boards") or {}).get("provider") or "", "url": t.get("canonical_url")}
        for t in twins if t["id"] != posting["id"] and t.get("board_id") != posting.get("board_id")
    ]
    flags = state_flags(ctx.states.get(posting["id"]), posting, ctx)
    base = _posting_out(posting, flags, score_for(posting, ctx))
    return PostingDetailOut(**base.model_dump(), description=posting.get("description") or "")


async def _state_row(rest: SupabaseRest, posting_id: UUID) -> Optional[Dict[str, Any]]:
    rows = await rest.select("job_user_states", {"posting_id": f"eq.{posting_id}", "limit": "1"})
    return rows[0] if rows else None


async def _ensure_posting(service: SupabaseRest, posting_id: UUID) -> None:
    rows = await service.select("job_postings", {"id": f"eq.{posting_id}", "select": "id", "limit": "1"})
    if not rows:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "This job is no longer available.")


@router.put("/postings/{posting_id}/state", response_model=StateOut,
            summary="Save, hide, or note a posting (only for this user)")
async def update_state(posting_id: UUID, body: StateIn, user: AuthUser = Depends(get_current_user),
                       rest: SupabaseRest = Depends(get_rest), service: SupabaseRest = Depends(get_service_rest)):
    try:
        await _ensure_posting(service, posting_id)
        changes: Dict[str, Any] = {}
        if body.saved is not None:
            changes["saved"] = body.saved
        if body.hidden is not None:
            changes["hidden"] = body.hidden
        if body.notes is not None:
            changes["notes"] = body.notes.strip() or None
        current = await _state_row(rest, posting_id)
        if current:
            rows = await rest.update("job_user_states", {"id": f"eq.{current['id']}"}, changes) if changes else [current]
            row = rows[0]
        else:
            row = await rest.insert("job_user_states", {"user_id": str(user.id), "posting_id": str(posting_id), **changes})
    except SupabaseError as e:
        raise _db_error("Could not save this job", e) from e
    ctx_flags = {"saved": bool(row.get("saved")), "hidden": bool(row.get("hidden")), "clicked_at": row.get("clicked_at"),
                 "applied_at": row.get("applied_at"), "outreach_id": row.get("outreach_id"),
                 "outreach_status": row.get("outreach_status"), "outreach_sent_at": row.get("outreach_sent_at"),
                 "notes": row.get("notes")}
    statuses = sorted(posting_status(ctx_flags))
    return _state_out(ctx_flags, statuses)


@router.post("/postings/{posting_id}/apply", response_model=ApplyOut,
             summary="Record that the user opened this job's application page")
async def open_application(posting_id: UUID, user: AuthUser = Depends(get_current_user),
                           rest: SupabaseRest = Depends(get_rest),
                           service: SupabaseRest = Depends(get_service_rest)) -> ApplyOut:
    """The user opens the official application page; the extension's Apply Agent takes over there, and only the
    user's authorization there can start an application. This endpoint never submits anything."""
    try:
        rows = await service.select("job_postings", {
            "id": f"eq.{posting_id}", "select": "id,canonical_url,application_url", "limit": "1"})
        if not rows:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "This job is no longer available.")
        url = _safe_http_url(rows[0].get("application_url")) or _safe_http_url(rows[0].get("canonical_url"))
        if not url:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "This job has no usable application link.")
        # Check the page is still live before sending the user there; only clear proof closes the job.
        verdict = await liveness.check_url(shared_client(), url)
        if verdict.state == "dead":
            await service.update("job_postings", {"id": f"eq.{posting_id}"}, {
                "listing_status": "expired", "expired_reason": verdict.reason, "last_verified_at": _now_iso()})
            raise HTTPException(status.HTTP_410_GONE,
                                "This job has closed: its application page is gone or no longer accepts applications.")
        now = _now_iso()
        current = await _state_row(rest, posting_id)
        if current:
            await rest.update("job_user_states", {"id": f"eq.{current['id']}"},
                              {"clicked_at": current.get("clicked_at") or now})
        else:
            await rest.insert("job_user_states", {"user_id": str(user.id), "posting_id": str(posting_id),
                                                  "clicked_at": now})
    except SupabaseError as e:
        raise _db_error("Could not record this click", e) from e
    return ApplyOut(url=url, clicked_at=now)


@router.put("/postings/{posting_id}/outreach", response_model=StateOut,
            summary="Record the Job Outreach result for this posting")
async def record_outreach(posting_id: UUID, body: OutreachRecordIn, user: AuthUser = Depends(get_current_user),
                          rest: SupabaseRest = Depends(get_rest), service: SupabaseRest = Depends(get_service_rest)):
    try:
        await _ensure_posting(service, posting_id)
        sent_at = _now_iso() if body.status == "sent" else None
        values: Dict[str, Any] = {"outreach_id": str(body.outreach_id), "outreach_status": body.status,
                                  "outreach_sent_at": sent_at}
        current = await _state_row(rest, posting_id)
        if current:
            rows = await rest.update("job_user_states", {"id": f"eq.{current['id']}"}, values)
            row = rows[0] if rows else {**current, **values}
        else:
            row = await rest.insert("job_user_states", {"user_id": str(user.id), "posting_id": str(posting_id),
                                                        **values})
    except SupabaseError as e:
        raise _db_error("Could not record the outreach", e) from e
    flags = {"saved": bool(row.get("saved")), "hidden": bool(row.get("hidden")), "clicked_at": row.get("clicked_at"),
             "applied_at": row.get("applied_at"), "outreach_id": row.get("outreach_id"),
             "outreach_status": row.get("outreach_status"), "outreach_sent_at": row.get("outreach_sent_at"),
             "notes": row.get("notes")}
    return _state_out(flags, sorted(posting_status(flags)))


@router.delete("/postings/{posting_id}/state", status_code=status.HTTP_204_NO_CONTENT,
               summary="Forget the user's own state for a posting")
async def clear_state(posting_id: UUID, user: AuthUser = Depends(get_current_user),
                      rest: SupabaseRest = Depends(get_rest)) -> Response:
    try:
        await rest.delete("job_user_states", {"posting_id": f"eq.{posting_id}"})
    except SupabaseError as e:
        raise _db_error("Could not clear this job", e) from e
    return Response(status_code=status.HTTP_204_NO_CONTENT)
