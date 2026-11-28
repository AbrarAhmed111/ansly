"""
Deterministic signals read from a posting: work mode, regions, visa/work-authorization, and listed contact emails.

Everything here is explicit-text matching. Nothing is inferred by the model, and an unclear signal stays "unknown"
so a filter never hides a posting on a guess.
"""

import re
from typing import Dict, Iterable, List, Optional, Tuple

WORK_MODES = ("remote", "hybrid", "onsite")
REGIONS = ("worldwide", "asia", "pakistan", "india", "europe", "north_america", "latam", "africa", "oceania",
           "middle_east")
VISA_STATUSES = ("sponsorship_offered", "no_sponsorship", "authorization_required", "unknown")

_REGION_PATTERNS: Dict[str, re.Pattern] = {
    "worldwide": re.compile(r"\b(worldwide|anywhere|global(ly)?|work from anywhere|any country|all countries|"
                            r"international)\b", re.I),
    "asia": re.compile(r"\b(asia|apac|asia[- ]pacific|south[- ]?east asia|south asia|east asia|central asia)\b", re.I),
    "pakistan": re.compile(r"\b(pakistan|karachi|lahore|islamabad|rawalpindi|faisalabad)\b", re.I),
    "india": re.compile(r"\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|delhi|chennai|noida|gurgaon|gurugram)\b", re.I),
    "europe": re.compile(r"\b(europe|eu|eea|emea|uk|united kingdom|england|scotland|germany|france|spain|netherlands|"
                         r"ireland|poland|portugal|italy|sweden|berlin|london|paris|amsterdam|dublin)\b", re.I),
    "north_america": re.compile(r"\b(north america|united states|usa?|u\.s\.a?\.?|canada|mexico|new york|california|"
                                r"texas|nyc|san francisco|toronto|vancouver|seattle|austin)\b", re.I),
    "latam": re.compile(r"\b(latin america|latam|brazil|argentina|colombia|chile|peru)\b", re.I),
    "africa": re.compile(r"\b(africa|nigeria|kenya|south africa|egypt|ghana)\b", re.I),
    "oceania": re.compile(r"\b(australia|new zealand|oceania|anz)\b", re.I),
    "middle_east": re.compile(r"\b(middle east|uae|dubai|saudi|qatar|israel)\b", re.I),
}

_REMOTE = re.compile(r"\b(remote|work from home|wfh|anywhere)\b", re.I)
_HYBRID = re.compile(r"\bhybrid\b", re.I)
_REMOTE_STRONG = re.compile(r"\b(fully remote|100% remote|remote[- ]first|remote position|remote role|"
                            r"this is a remote|remote[- ]friendly)\b", re.I)
_HYBRID_TEXT = re.compile(r"\b(hybrid (work|working|role|model|schedule)|days? (per|a|in the) office|"
                          r"in[- ]office (days|\d))", re.I)

_NO_SPONSOR = re.compile(
    r"\b(no|not|without|unable to|cannot|can't|can not|don't|do not|won't|will not|unable)\s+"
    r"(be\s+)?(offer(ing)?\s+|provid(e|ing)\s+|able to\s+|eligible for\s+|available for\s+)?"
    r"(visa\s+|work\s+|immigration\s+)?sponsor(ship|ing)?\b"
    r"|\bsponsorship (is |are )?(not|no longer) (available|offered|provided|possible)\b"
    r"|\bdoes not (offer|provide) (visa |work )?sponsorship\b",
    re.I,
)
_SPONSOR_OFFERED = re.compile(
    r"\b(we (will |can |do |are able to |are happy to )?(sponsor|offer visa sponsorship|provide visa sponsorship)"
    r"|visa sponsorship (is )?(available|provided|offered|supported)|sponsorship (is )?available|"
    r"will sponsor|open to sponsoring|h-?1b (sponsorship )?(available|supported))\b",
    re.I,
)
_AUTH_REQUIRED = re.compile(
    r"\b((must|need to|required to|should|have to)\s+(already\s+)?be\s+(legally\s+)?(authori[sz]ed|eligible|entitled)"
    r"\s+to\s+work)|((authori[sz]ed|eligible|legally entitled) to work (in|within|for|as))|"
    r"(work authori[sz]ation|right to work)\s+(is\s+)?(required|needed|necessary)|"
    r"\bwithout (the need for )?(visa )?sponsorship\b",
    re.I,
)

_EMAIL = re.compile(r"[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}")
_RECRUIT_LOCAL = {
    "jobs", "job", "careers", "career", "recruiting", "recruitment", "recruiter", "recruiters", "hr", "talent",
    "hiring", "hire", "apply", "applications", "application", "people", "resume", "resumes", "cv", "staffing",
}
_GENERAL_LOCAL = {"info", "contact", "hello", "hi", "team", "support", "press", "office", "inquiries", "enquiries"}
_IGNORED_DOMAINS = {"example.com", "example.org", "domain.com", "email.com", "sentry.io", "yourcompany.com",
                    "company.com", "test.com"}


def resolve_work_mode(hint: str, location: Optional[str], title: str, description: str) -> str:
    """Explicit provider field first; otherwise only the location and clear phrases in the posting."""
    if hint in WORK_MODES:
        return hint
    place = f"{location or ''} {title}"
    if _HYBRID.search(place) or _HYBRID_TEXT.search(description):
        return "hybrid"
    if _REMOTE.search(place):
        return "remote"
    if _REMOTE_STRONG.search(description[:1500]):
        return "remote"
    if location:
        return "onsite"
    return "unknown"


def detect_regions(location: Optional[str], extra_locations: Iterable[str], description: str,
                   work_mode: str) -> List[str]:
    """Regions the posting is open to, from its location fields. Empty means no region was stated."""
    places = " | ".join([location or "", *extra_locations])
    found: List[str] = []
    for region, pattern in _REGION_PATTERNS.items():
        if pattern.search(places):
            found.append(region)
    if not found and work_mode == "remote":
        # Some boards put the restriction only in the description ("Open to candidates in Pakistan").
        head = description[:800]
        for region, pattern in _REGION_PATTERNS.items():
            if region != "worldwide" and pattern.search(head) and re.search(
                    r"\b(open to|based in|located in|must (reside|be located|be based)|residing in|"
                    r"eligible (to work )?in|only)\b", head, re.I):
                found.append(region)
        if re.search(r"\b(anywhere in the world|worldwide|from anywhere|global remote)\b", head, re.I):
            found.append("worldwide")
    # Keep one order, drop duplicates.
    return [r for r in REGIONS if r in set(found)]


def detect_visa_status(description: str) -> str:
    text = description[:20000]
    if _NO_SPONSOR.search(text):
        return "no_sponsorship"
    if _SPONSOR_OFFERED.search(text):
        return "sponsorship_offered"
    if _AUTH_REQUIRED.search(text):
        return "authorization_required"
    return "unknown"


def classify_email(local_part: str) -> Optional[str]:
    tokens = set(re.split(r"[._+-]", local_part.lower()))
    if tokens & _RECRUIT_LOCAL:
        return "recruitment"
    if local_part.lower() in _GENERAL_LOCAL or tokens & _GENERAL_LOCAL:
        return "general_company_contact"
    return None


def listed_contacts(description: str) -> List[Dict[str, str]]:
    """Email addresses printed in the listing itself, labeled by type. Never inferred from a domain."""
    seen: Dict[str, Dict[str, str]] = {}
    for match in _EMAIL.finditer(description or ""):
        address = match.group(0).strip(".")
        local, _, domain = address.lower().partition("@")
        if domain in _IGNORED_DOMAINS or "@" in domain:
            continue
        kind = classify_email(local)
        if kind is None:
            continue
        seen.setdefault(address.lower(), {
            "email": address.lower(),
            "contact_type": kind,
            "discovery_method": "listing_text",
            "verification_status": "source_field_only",
        })
    # Recruitment routes first, as the spec's priority order requires.
    return sorted(seen.values(), key=lambda c: (c["contact_type"] != "recruitment", c["email"]))


def region_matches(posting_regions: List[str], wanted: str) -> bool:
    """Whether a posting open to `posting_regions` can be applied to from `wanted`.

    Geography nests: Pakistan and India sit inside Asia, and Asia and every other region sit inside Worldwide.
    """
    if not posting_regions:
        return False
    if "worldwide" in posting_regions:
        return True
    if wanted in posting_regions:
        return True
    if wanted in ("pakistan", "india") and "asia" in posting_regions:
        return True
    return False


def split_regions(values: Iterable[str]) -> Tuple[str, ...]:
    return tuple(v for v in values if v in REGIONS)
