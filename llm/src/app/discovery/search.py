"""
Discovery search: filter, score and order the cached postings for one user.

Pure functions here take plain dicts so the filter rules are testable without a database. The route layer loads the
rows (shared cache with the service credential, user state and profile with the user's own token).
"""

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple
from urllib.parse import urlsplit

from src.app.discovery import signals
from src.app.discovery.matching import FitScore, score_posting, stack_terms_in

STATUSES = ("new", "saved", "clicked", "applied", "emailed", "hidden")
SORTS = ("relevance", "newest", "company")
VISA_PREFERENCES = ("any", "sponsorship_offered", "no_authorization_required")
DEFAULT_STATUSES = ("new", "saved", "clicked", "applied", "emailed")
# Postings a user has already interacted with; the UI badges them, and "New" hides them.
INTERACTED = ("saved", "clicked", "applied", "emailed")


@dataclass
class SearchCriteria:
    work_modes: List[str] = field(default_factory=list)
    regions: List[str] = field(default_factory=list)
    exclude_regions: List[str] = field(default_factory=list)
    include_unknown_region: bool = False
    visa_preference: str = "any"
    include: List[str] = field(default_factory=list)
    include_mode: str = "any"
    exclude: List[str] = field(default_factory=list)
    query: str = ""
    statuses: List[str] = field(default_factory=list)
    posted_within_days: Optional[int] = None
    min_score: int = 0
    company: str = ""
    sort: str = "relevance"
    has_email: bool = False


@dataclass
class UserContext:
    """What the user has already done and what their profile says. Loaded per request."""

    states: Dict[str, Dict[str, Any]] = field(default_factory=dict)  # posting_id -> job_user_states row
    applied_urls: Set[str] = field(default_factory=set)  # normalized URLs of runs the user submitted
    profile_skills: Set[str] = field(default_factory=set)
    target_roles: List[str] = field(default_factory=list)
    include_keywords: List[str] = field(default_factory=list)


def normalize_url(value: Optional[str]) -> str:
    """Comparable form of a URL: host and path, without scheme, query, fragment or trailing slash."""
    if not value:
        return ""
    try:
        parts = urlsplit(value.strip())
    except ValueError:
        return ""
    host = (parts.hostname or "").lower().removeprefix("www.")
    path = parts.path.rstrip("/")
    return f"{host}{path}" if host else ""


def state_flags(state: Optional[Dict[str, Any]], posting: Dict[str, Any], ctx: UserContext) -> Dict[str, Any]:
    state = state or {}
    applied_at = state.get("applied_at")
    if not applied_at and (normalize_url(posting.get("canonical_url")) in ctx.applied_urls
                           or normalize_url(posting.get("application_url")) in ctx.applied_urls):
        applied_at = "from_application_run"
    return {
        "saved": bool(state.get("saved")),
        "hidden": bool(state.get("hidden")),
        "clicked_at": state.get("clicked_at"),
        "applied_at": applied_at,
        "outreach_id": state.get("outreach_id"),
        "outreach_status": state.get("outreach_status"),
        "outreach_sent_at": state.get("outreach_sent_at"),
        "notes": state.get("notes"),
    }


def posting_status(flags: Dict[str, Any]) -> Set[str]:
    """Every status a posting is in. A posting can be both saved and clicked."""
    statuses: Set[str] = set()
    if flags["hidden"]:
        statuses.add("hidden")
    if flags["saved"]:
        statuses.add("saved")
    if flags["clicked_at"]:
        statuses.add("clicked")
    if flags["applied_at"]:
        statuses.add("applied")
    if flags["outreach_status"] == "sent":
        statuses.add("emailed")
    if not (statuses - {"hidden"}):
        statuses.add("new")
    return statuses


def _haystack(posting: Dict[str, Any]) -> str:
    return " ".join([posting.get("title") or "", posting.get("company_name") or "",
                     posting.get("location") or "", posting.get("description") or ""]).lower()


def _excluded_region(regions: List[str], region: str) -> bool:
    if not regions or "worldwide" in regions:
        return False
    if region in regions:
        return True
    return region in ("pakistan", "india") and "asia" in regions


def _visa_ok(status: str, preference: str) -> bool:
    if preference == "sponsorship_offered":
        return status == "sponsorship_offered"
    if preference == "no_authorization_required":
        return status not in ("authorization_required", "no_sponsorship")
    return True


def _within(posting: Dict[str, Any], days: Optional[int], now: datetime) -> bool:
    if not days:
        return True
    stamp = posting.get("published_at") or posting.get("first_seen_at")
    if not stamp:
        return False
    when = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    return when >= now - timedelta(days=days)


def matches(posting: Dict[str, Any], flags: Dict[str, Any], criteria: SearchCriteria, now: datetime) -> bool:
    """Every filter the user chose. Each filter only removes; none of them guesses."""
    statuses = set(criteria.statuses or DEFAULT_STATUSES)
    if flags["hidden"] and "hidden" not in statuses:
        return False
    if not (posting_status(flags) & statuses):
        return False
    if criteria.work_modes and posting.get("work_mode") not in criteria.work_modes:
        return False
    if criteria.regions:
        hit = False
        for region in criteria.regions:
            if signals.region_matches(posting.get("regions") or [], region):
                hit = True
                break
        if not hit and not (criteria.include_unknown_region and not posting.get("regions")):
            return False
    for region in criteria.exclude_regions:
        if _excluded_region(posting.get("regions") or [], region):
            return False
    if not _visa_ok(posting.get("visa_status") or "unknown", criteria.visa_preference):
        return False
    if criteria.has_email and not any(c.get("contact_type") in ("recruitment", "general_company_contact")
                                      for c in posting.get("contact_emails") or []):
        return False
    if criteria.company and criteria.company.lower() not in (posting.get("company_name") or "").lower():
        return False
    # Search loads rows without their description; the database already applied the text filters to those.
    if "description" in posting:
        text = _haystack(posting)
        if criteria.include:
            needles = [k.lower() for k in criteria.include]
            if criteria.include_mode == "all":
                if not all(n in text for n in needles):
                    return False
            elif not any(n in text for n in needles):
                return False
        if any(k.lower() in text for k in criteria.exclude if k):
            return False
        if criteria.query and not all(token in text for token in criteria.query.lower().split()):
            return False
    return _within(posting, criteria.posted_within_days, now)


def score_for(posting: Dict[str, Any], ctx: UserContext) -> FitScore:
    """Score from the stack terms stored with the posting. A row stored before stack terms existed (an empty list
    and no description loaded) scores from its title until its source's next refresh."""
    terms = posting.get("stack_terms")
    if "description" in posting and not terms:
        terms = None  # full row: read the terms from its text
    elif not terms:
        terms = sorted(stack_terms_in(posting.get("title") or ""))
    return score_posting(posting.get("title") or "", posting.get("description") or "", ctx.profile_skills,
                         ctx.target_roles, ctx.include_keywords, terms=terms)


def _published_key(posting: Dict[str, Any]) -> str:
    return posting.get("published_at") or posting.get("first_seen_at") or ""


def search(postings: Iterable[Dict[str, Any]], criteria: SearchCriteria, ctx: UserContext,
           now: Optional[datetime] = None) -> List[Tuple[Dict[str, Any], Dict[str, Any], FitScore]]:
    """Filtered and ordered (posting, state, score) triples. Scores only what the filters kept."""
    now = now or datetime.now(timezone.utc)
    kept: List[Tuple[Dict[str, Any], Dict[str, Any], FitScore]] = []
    for posting in postings:
        flags = state_flags(ctx.states.get(posting["id"]), posting, ctx)
        if not matches(posting, flags, criteria, now):
            continue
        fit = score_for(posting, ctx)
        if fit.score < criteria.min_score:
            continue
        kept.append((posting, flags, fit))

    if criteria.sort == "newest":
        kept.sort(key=lambda t: _published_key(t[0]), reverse=True)
    elif criteria.sort == "company":
        kept.sort(key=lambda t: ((t[0].get("company_name") or "").lower(), (t[0].get("title") or "").lower()))
    else:
        kept.sort(key=lambda t: _published_key(t[0]), reverse=True)
        kept.sort(key=lambda t: -t[2].score)
    return kept


def clean_terms(values: Iterable[str], limit: int = 30, size: int = 60) -> List[str]:
    """Trimmed, de-duplicated keyword list. Empty strings are dropped."""
    seen: List[str] = []
    for value in values:
        text = " ".join(str(value or "").split())[:size]
        if text and text.lower() not in [s.lower() for s in seen]:
            seen.append(text)
        if len(seen) >= limit:
            break
    return seen


def _rank(posting: Dict[str, Any], ctx: UserContext) -> Tuple[int, int, str]:
    """Which copy of a duplicated job to show: one the user already acted on, then the company's own board (the
    official application route), then the newest."""
    state = ctx.states.get(posting["id"]) or {}
    interacted = any(state.get(k) for k in ("saved", "clicked_at", "applied_at", "outreach_id", "hidden"))
    direct = (posting.get("job_boards") or {}).get("source_kind", "company_board") == "company_board"
    return (0 if interacted else 1, 0 if direct else 1, _published_key(posting))


def dedupe(postings: Iterable[Dict[str, Any]], ctx: UserContext) -> List[Dict[str, Any]]:
    """One posting per job. Copies of the same job (same dedupe key) on *different* sources collapse into one,
    which lists where else it appears and keeps every email address any copy printed. Two postings on the same
    board are always different jobs and are never merged."""
    groups: Dict[str, List[Dict[str, Any]]] = {}
    order: List[str] = []
    for posting in postings:
        key = posting.get("dedupe_key") or f"id:{posting['id']}"
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(posting)

    shown: List[Dict[str, Any]] = []
    for key in order:
        members = groups[key]
        if len(members) == 1:
            shown.append({**members[0], "also_listed_on": []})
            continue
        # Best copy first (newest sorts last in ascending order, so sort newest-first within each rank).
        members = sorted(members, key=lambda p: _published_key(p), reverse=True)
        members = sorted(members, key=lambda p: _rank(p, ctx)[:2])
        reps: List[Dict[str, Any]] = []
        for member in members:
            target = next((r for r in reps if member["board_id"] not in r["_boards"]), None)
            if target is None:
                reps.append({**member, "also_listed_on": [], "_boards": {member["board_id"]}})
                continue
            target["_boards"].add(member["board_id"])
            target["also_listed_on"].append({
                "provider": (member.get("job_boards") or {}).get("provider") or "",
                "url": member.get("canonical_url"),
            })
            emails = {c.get("email") for c in target.get("contact_emails") or []}
            extra = [c for c in member.get("contact_emails") or [] if c.get("email") not in emails]
            if extra:
                target["contact_emails"] = [*(target.get("contact_emails") or []), *extra]
        for rep in reps:
            rep.pop("_boards", None)
            shown.append(rep)
    return shown
