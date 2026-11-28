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

def _words(*names: str) -> re.Pattern:
    return re.compile(r"\b(" + "|".join(names) + r")\b", re.I)


# Region -> place names that mean "open to people there". Countries and big job cities, checked against live feeds.
_REGION_PATTERNS: Dict[str, re.Pattern] = {
    "worldwide": _words("worldwide", "anywhere", "global(?:ly)?", "work from anywhere", "any country", "all countries",
                        "international"),
    "asia": _words("asia", "apac", "asia[- ]pacific", r"south[- ]?east asia", "south asia", "east asia", "central asia",
                   "philippines", "china", "taiwan", "japan", "singapore", "malaysia", "hong kong", "indonesia",
                   "vietnam", "thailand", "korea", "bangladesh", "sri lanka", "nepal", "taipei", "beijing", "shanghai",
                   "shenzhen", "tokyo", "seoul", "manila", "jakarta", "kuala lumpur", "bangkok"),
    "pakistan": _words("pakistan", "karachi", "lahore", "islamabad", "rawalpindi", "faisalabad"),
    "india": _words("india", "bengaluru", "bangalore", "hyderabad", "pune", "mumbai", "delhi", "chennai", "noida",
                    "gurgaon", "gurugram"),
    "europe": _words("europe", "european", "eu", "eea", "emea", "uk", "united kingdom", "england", "scotland", "wales",
                     "germany", "france", "spain", "netherlands", "ireland", "poland", "portugal", "italy", "sweden",
                     "greece", "albania", "belgium", "switzerland", "austria", "denmark", "romania", "bulgaria",
                     "finland", "norway", "czech(?:ia| republic)?", "hungary", "croatia", "serbia", "ukraine",
                     "estonia", "latvia", "lithuania", "slovakia", "slovenia", "luxembourg", "berlin", "london",
                     "paris", "amsterdam", "dublin", "munich", "stuttgart", "cologne", "hamburg", "frankfurt",
                     "vienna", "z(?:u|ü)rich", "lausanne", "geneva", "madrid", "barcelona", "lisbon", "milan", "rome",
                     "prague", "warsaw", "copenhagen", "stockholm", "oslo", "helsinki", "brussels"),
    "north_america": _words("north america", "americas", "united states", "usa?", r"u\.s\.(?:a\.)?", "canada",
                            "mexico", "new york", "california", "texas", "nyc", "san francisco", "toronto",
                            "vancouver", "seattle", "austin", "boston", "chicago", "denver", "montreal"),
    "latam": _words("latin america", "latam", "americas", "south america", "central america", "brazil", "argentina",
                    "colombia", "chile", "peru", "guatemala", "panama", "costa rica", "uruguay", "ecuador",
                    "venezuela", "bolivia", "paraguay", "dominican republic", "sao paulo", "buenos aires", "bogota"),
    "africa": _words("africa", "emea", "nigeria", "kenya", "south africa", "egypt", "ghana", "morocco", "tunisia",
                     "ethiopia", "uganda", "rwanda", "tanzania", "lagos", "nairobi", "cape town"),
    "oceania": _words("australia", "new zealand", "oceania", "anz", "sydney", "melbourne", "auckland"),
    "middle_east": _words("middle east", "emea", "mena", "uae", "dubai", "abu dhabi", "saudi(?: arabia)?", "qatar",
                          "israel", "jordan", "lebanon", "bahrain", "oman", "kuwait", "turkey", "istanbul"),
}

# "Home based" is how some boards (Canonical, for one) say remote.
_REMOTE = _words("remote", "work from home", "wfh", "anywhere", "home[- ]based", "distributed")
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


_COMPANY_SUFFIXES = re.compile(
    r"\b(inc|llc|ltd|limited|gmbh|corp|corporation|co|company|plc|sa|ag|bv|pvt|pte|technologies|labs|the)\b", re.I)
# "(Remote)", "Remote" and a tail after " - " or " | " ("- Remote, US", "| Berlin") are not part of the role.
# A comma is kept: "Software Engineer, Backend" and "Software Engineer, Frontend" are different roles.
_TITLE_NOISE = re.compile(r"\([^)]*\)|\b(100% remote|remote|hybrid)\b|\s[-|]\s.*$", re.I)


def dedupe_key(company: Optional[str], title: str) -> str:
    """Same company + same role title, ignoring legal suffixes, punctuation, "Remote" and location tails."""
    name = _COMPANY_SUFFIXES.sub(" ", (company or "").lower())
    name = re.sub(r"[^a-z0-9]+", "", name)
    role = _TITLE_NOISE.sub(" ", title.lower())
    role = re.sub(r"[^a-z0-9+#]+", " ", role)
    role = re.sub(r"\bsr\b", "senior", role)
    role = re.sub(r"\bjr\b", "junior", role)
    return f"{name}|{' '.join(role.split())}"[:400]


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
