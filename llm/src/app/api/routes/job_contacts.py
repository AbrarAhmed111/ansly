"""
Find Direct Contact for a discovered job.

POST starts research in the background (or reuses a fresh cached result), GET returns its progress and the ranked,
evidence-backed contacts, PUT records what the user did with a contact (saved, marked verified). Research results are
shared per company/role in contact_research (server credential); the user's own actions are in job_contact_actions.
"""

import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status

from src.app.api.deps import get_rest, get_service_rest
from src.app.core.auth import AuthUser, get_current_user
from src.app.core.config import get_settings
from src.app.core.http import shared_client
from src.app.core.rate_limit import check_rate_limit
from src.app.db.rest import SupabaseError, SupabaseRest
from src.app.discovery.contacts import research
from src.app.discovery.contacts.search import get_provider
from src.app.schemas.job_contacts import ContactActionIn, ContactsOut, StartContactsIn

logger = logging.getLogger("ContactResearch")

router = APIRouter(prefix="/jobs/discovery/postings", tags=["Job Discovery contacts"])

COMPANY_FRESH = timedelta(days=14)
ROLE_FRESH = timedelta(days=7)
MIN_REFRESH_GAP = timedelta(hours=1)
STALLED_AFTER = timedelta(minutes=3)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _when(value: Any) -> Optional[datetime]:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")) if value else None
    except ValueError:
        return None


def _fresh(row: Optional[Dict[str, Any]], ttl: timedelta) -> bool:
    if not row:
        return False
    if row["status"] == "running":
        beat = _when(row.get("heartbeat_at"))
        return bool(beat and _now() - beat < STALLED_AFTER)
    done = _when(row.get("completed_at"))
    return row["status"] in ("completed", "partial") and bool(done and _now() - done < ttl)


async def _posting(service: SupabaseRest, posting_id: UUID) -> Dict[str, Any]:
    rows = await service.select("job_postings", {
        "id": f"eq.{posting_id}",
        "select": "id,title,company_name,description,canonical_url,application_url,company_website,"
                  "job_boards!inner(source_kind)",
        "limit": "1",
    })
    if not rows:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "This job is no longer available.")
    return rows[0]


async def _rows(service: SupabaseRest, keys: List[str]) -> Dict[str, Dict[str, Any]]:
    quoted = ",".join('"' + k.replace('"', '\\"') + '"' for k in keys)
    rows = await service.select("contact_research", {"research_key": f"in.({quoted})"})
    return {r["research_key"]: r for r in rows}


def _keys(posting: Dict[str, Any]) -> Tuple[str, str]:
    return research.company_key(posting["company_name"]), research.role_key(posting["company_name"], posting["title"])


def _small(posting: Dict[str, Any]) -> bool:
    """Feeds list mostly startups and small teams; Ansly's company boards are established employers."""
    return (posting.get("job_boards") or {}).get("source_kind") == "job_feed"


async def _write(service: SupabaseRest, key: str, values: Dict[str, Any]) -> None:
    await service.update("contact_research", {"research_key": f"eq.{key}"},
                         {**values, "heartbeat_at": _now().isoformat()})


def _outcome(out: research.ResearchOutput, searched: bool) -> Tuple[str, Optional[str]]:
    if out.errors and not out.contacts and searched and out.queries_used == 0:
        return "failed", out.errors[0]
    if out.errors:
        return "partial", out.errors[0]
    return "completed", None


async def _run(posting_id: UUID, run_company: bool, run_role: bool) -> None:
    settings = get_settings()
    service = SupabaseRest(settings, settings.SUPABASE_SERVICE_ROLE_KEY)
    provider = get_provider()
    client = shared_client()
    try:
        posting = await _posting(service, posting_id)
        ckey, rkey = _keys(posting)
        company, title = posting["company_name"], posting["title"]
        website = posting.get("company_website")
        found_site: Optional[str] = website
        if run_role:
            out = await research.research_role(company, title, posting.get("description") or "",
                                               posting.get("application_url") or posting["canonical_url"], website,
                                               provider, client)
            found_site = found_site or out.website
            state, error = _outcome(out, provider is not None)
            await _write(service, rkey, {
                "status": state, "error_code": error, "completed_at": _now().isoformat(),
                "contacts": [research.evidence.as_dict(c) for c in out.contacts], "sources": out.sources[:40],
                "company_domain": out.website, "queries_used": out.queries_used,
                "search_provider": provider.name if provider else None,
            })
        if run_company:
            out = await research.research_company(company, found_site, _small(posting), title, provider, client)
            found_site = found_site or out.website
            state, error = _outcome(out, provider is not None)
            await _write(service, ckey, {
                "status": state, "error_code": error, "completed_at": _now().isoformat(),
                "contacts": [research.evidence.as_dict(c) for c in out.contacts], "sources": out.sources[:60],
                "company_domain": out.website, "queries_used": out.queries_used, "pages_read": out.pages_read,
                "search_provider": provider.name if provider else None,
            })
        if found_site and not website:
            # Every posting from this employer now links to its site.
            await service.update("job_postings", {"company_name": f"eq.{company}", "company_website": "is.null"},
                                 {"company_website": found_site})
    except Exception as e:  # The rows must end in a terminal state.
        logger.exception(f"Contact research for posting {posting_id} failed: {e}")
        for key, ran in (("company", run_company), ("role", run_role)):
            if not ran:
                continue
            try:
                posting = await _posting(service, posting_id)
                ckey, rkey = _keys(posting)
                await _write(service, ckey if key == "company" else rkey,
                             {"status": "failed", "error_code": "unexpected", "completed_at": _now().isoformat()})
            except Exception:  # noqa: BLE001 - nothing else to do; the row times out as stalled
                logger.error(f"Could not close contact research rows for posting {posting_id}")


async def _claim(service: SupabaseRest, key: str, posting: Dict[str, Any], scope: str,
                 existing: Optional[Dict[str, Any]]) -> None:
    values = {"status": "running", "error_code": None, "started_at": _now().isoformat(),
              "heartbeat_at": _now().isoformat(), "completed_at": None}
    if existing:
        await service.update("contact_research", {"research_key": f"eq.{key}"}, values)
    else:
        await service.insert("contact_research", {
            "research_key": key, "scope": scope, "company_name": posting["company_name"][:300],
            "role_title": posting["title"][:300] if scope == "role" else None, **values,
        })


async def _actions(rest: SupabaseRest, posting_id: UUID) -> Dict[str, Dict[str, Any]]:
    rows = await rest.select("job_contact_actions", {"posting_id": f"eq.{posting_id}"})
    return {r["contact_key"]: r for r in rows}


def _response(posting: Dict[str, Any], rows: Dict[str, Dict[str, Any]], actions: Dict[str, Dict[str, Any]]
              ) -> ContactsOut:
    ckey, rkey = _keys(posting)
    company, role = rows.get(ckey), rows.get(rkey)
    present = [r for r in (company, role) if r]
    if not present:
        state = "none"
    elif any(r["status"] == "running" and _fresh(r, COMPANY_FRESH) for r in present):
        state = "running"
    elif all(r["status"] == "failed" for r in present):
        state = "failed"
    elif any(r["status"] in ("partial", "failed") for r in present):
        state = "partial"
    else:
        state = "completed"
    contacts = research.combine((company or {}).get("contacts") or [], (role or {}).get("contacts") or [],
                                posting["title"], _small(posting))
    for contact in contacts:
        action = actions.get(contact["key"]) or {}
        contact["saved"] = bool(action.get("saved"))
        contact["verified_by_user"] = bool(action.get("verified_by_user"))
    finished = [_when(r.get("completed_at")) for r in present if r.get("completed_at")]
    errors = sorted({r["error_code"] for r in present if r.get("error_code")})
    return ContactsOut(
        status=state, contacts=contacts,
        website=posting.get("company_website") or (company or {}).get("company_domain")
        or (role or {}).get("company_domain"),
        searched_at=max(finished).isoformat() if finished else None,
        search_enabled=get_provider() is not None,
        queries_used=sum(r.get("queries_used") or 0 for r in present),
        pages_read=sum(r.get("pages_read") or 0 for r in present),
        errors=errors,
    )


@router.get("/{posting_id}/contacts", response_model=ContactsOut, summary="Direct contacts found for this job")
async def get_contacts(posting_id: UUID, user: AuthUser = Depends(get_current_user),
                       rest: SupabaseRest = Depends(get_rest),
                       service: SupabaseRest = Depends(get_service_rest)) -> ContactsOut:
    try:
        posting = await _posting(service, posting_id)
        rows = await _rows(service, list(_keys(posting)))
        actions = await _actions(rest, posting_id)
    except SupabaseError as e:
        logger.error(f"Could not load contacts for {posting_id}: {e}")
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Could not load contacts. Try again.") from e
    return _response(posting, rows, actions)


@router.post("/{posting_id}/contacts", response_model=ContactsOut, status_code=status.HTTP_202_ACCEPTED,
             summary="Research direct contacts for this job")
async def start_contacts(posting_id: UUID, body: StartContactsIn, background: BackgroundTasks,
                         user: AuthUser = Depends(get_current_user), rest: SupabaseRest = Depends(get_rest),
                         service: SupabaseRest = Depends(get_service_rest)) -> ContactsOut:
    try:
        posting = await _posting(service, posting_id)
        ckey, rkey = _keys(posting)
        rows = await _rows(service, [ckey, rkey])
        company, role = rows.get(ckey), rows.get(rkey)

        def due(row: Optional[Dict[str, Any]], ttl: timedelta) -> bool:
            if row and row["status"] == "running" and _fresh(row, ttl):
                return False  # already being researched
            if body.refresh and row and row.get("completed_at"):
                return _now() - (_when(row["completed_at"]) or _now()) > MIN_REFRESH_GAP
            return not _fresh(row, ttl)

        run_company, run_role = due(company, COMPANY_FRESH), due(role, ROLE_FRESH)
        if run_company or run_role:
            await check_rate_limit(rest, get_settings().RATE_LIMIT_PER_MINUTE)
            if run_company:
                await _claim(service, ckey, posting, "company", company)
            if run_role:
                await _claim(service, rkey, posting, "role", role)
            background.add_task(_run, posting_id, run_company, run_role)
        rows = await _rows(service, [ckey, rkey])
        actions = await _actions(rest, posting_id)
    except SupabaseError as e:
        logger.error(f"Could not start contact research for {posting_id}: {e}")
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Could not start the research. Try again.") from e
    return _response(posting, rows, actions)


@router.put("/{posting_id}/contacts/actions", summary="Save a contact or mark it verified (this user only)")
async def contact_action(posting_id: UUID, body: ContactActionIn, user: AuthUser = Depends(get_current_user),
                         rest: SupabaseRest = Depends(get_rest),
                         service: SupabaseRest = Depends(get_service_rest)) -> Dict[str, Any]:
    try:
        await _posting(service, posting_id)
        current = await rest.select("job_contact_actions", {"posting_id": f"eq.{posting_id}",
                                                             "contact_key": f"eq.{body.contact_key}", "limit": "1"})
        values: Dict[str, Any] = {"contact": body.contact}
        if body.saved is not None:
            values["saved"] = body.saved
        if body.verified is not None:
            values["verified_by_user"] = body.verified
        if current:
            rows = await rest.update("job_contact_actions", {"id": f"eq.{current[0]['id']}"}, values)
            row = rows[0] if rows else {**current[0], **values}
        else:
            row = await rest.insert("job_contact_actions", {"user_id": str(user.id), "posting_id": str(posting_id),
                                                            "contact_key": body.contact_key, **values})
    except SupabaseError as e:
        logger.error(f"Could not save contact action for {posting_id}: {e}")
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Could not save this contact.") from e
    return {"contact_key": row["contact_key"], "saved": bool(row.get("saved")),
            "verified_by_user": bool(row.get("verified_by_user"))}
