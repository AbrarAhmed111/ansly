"""
Role Resume Library: roles, location versions, and the file name employers see.

A library row is one uploaded file for one role (`role_label`). Rows whose labels match (case and spacing aside)
are versions of the same role: one per location (`location`, e.g. "Lahore"), plus at most one with no location.
Exactly one version per role is its default (`role_default`); rows saved before location versions existed are
each their role's only version and so its default.

Selection is two steps, and role matching never sees the location versions:

1. Match the job to a role, using each role's default row (see `leads.roles.match_resume`).
2. Pick that role's version for the job's location: an exact city match wins; otherwise the default. A remote
   job uses a "Remote" version if the user added one, else the default. Never a different city's version.

The city is internal metadata. Employers get `attachment_file_name`: the user's chosen name or one built from
their name and the role, with any known city name removed, and never the uploaded file's own name.
"""

import re
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

__all__ = [
    "REMOTE", "JobLocation", "RoleGroup", "VersionChoice", "attachment_file_name", "cities_in", "default_row",
    "detect_job_location", "group_library", "location_key", "names_place", "normalize_location", "pick_version",
    "role_defaults", "role_key", "strip_places",
]

REMOTE = "Remote"

# Canonical name -> spellings and short forms seen in job posts. Keys are what the library stores and shows.
CITY_ALIASES: Dict[str, Tuple[str, ...]] = {
    "Islamabad": ("islamabad", "isb", "isl"),
    "Rawalpindi": ("rawalpindi", "pindi", "rwp"),
    "Lahore": ("lahore", "lhr"),
    "Karachi": ("karachi", "khi"),
    "Faisalabad": ("faisalabad", "lyallpur", "fsd"),
    "Multan": ("multan",),
    "Peshawar": ("peshawar",),
    "Quetta": ("quetta",),
    "Sialkot": ("sialkot",),
    "Gujranwala": ("gujranwala",),
    "Hyderabad": ("hyderabad",),
    "Abbottabad": ("abbottabad", "abbotabad"),
    "Bahawalpur": ("bahawalpur",),
    "Sargodha": ("sargodha",),
    "Sukkur": ("sukkur",),
    "Mardan": ("mardan",),
    "Gujrat": ("gujrat",),
    "Wah Cantt": ("wah cantt", "wah cantonment", "wah"),
    "Mirpur": ("mirpur",),
    "Dubai": ("dubai",),
    "Abu Dhabi": ("abu dhabi",),
    "Riyadh": ("riyadh",),
    "Doha": ("doha",),
    "London": ("london",),
    "Berlin": ("berlin",),
    "Toronto": ("toronto",),
    "New York": ("new york", "nyc"),
    "San Francisco": ("san francisco", "sf bay area", "bay area"),
}
# Short forms are matched only as whole tokens next to location cues, never inside prose.
_SHORT_FORMS = {"isb", "isl", "rwp", "lhr", "khi", "fsd", "sf bay area", "nyc", "wah"}
REMOTE_WORDS = re.compile(r"\b(?:remote|work from home|wfh|anywhere|distributed)\b", re.I)
HYBRID_WORDS = re.compile(r"\bhybrid\b", re.I)
ONSITE_WORDS = re.compile(r"\b(?:on[\s\-]?site|in[\s\-]?office|office[\s\-]based|in[\s\-]person|walk[\s\-]?in)\b", re.I)
# Sentences about where the company is, not where the job is.
COMPANY_PLACE = re.compile(
    r"\b(?:headquarter(?:ed|s)?|hq|head office|founded|offices? (?:in|across)|presence in|clients? in|"
    r"customers? in|serving|operations? in|branches? in)\b", re.I)
# Description lines that state the job's location.
LOCATION_LINE = re.compile(
    r"(?:\b(?:job |work |office |duty )?location|\bbased in|\bwork(?:place|ing)? (?:from|at|in)|"
    r"\bon[\s\-]?site|\bhybrid|\bin[\s\-]?office|\bremote|\brelocat\w*|\bjoin (?:us|our team) in)\b", re.I)


def _norm(text: str) -> str:
    text = unicodedata.normalize("NFKC", text or "").casefold()
    return " ".join(re.sub(r"[^a-z0-9]+", " ", text).split())


_ALIAS_LOOKUP: Dict[str, str] = {alias: city for city, aliases in CITY_ALIASES.items() for alias in aliases}
_ALIAS_PATTERN = re.compile(
    r"\b(" + "|".join(sorted((re.escape(a) for a in _ALIAS_LOOKUP), key=len, reverse=True)) + r")\b")


def role_key(label: Optional[str]) -> str:
    """Rows with the same key are versions of the same role."""
    return _norm(label or "")


def normalize_location(value: Optional[str]) -> Optional[str]:
    """The library's name for a user-entered location: a known city's canonical name, "Remote", or the text
    tidied up (any city works, not only known ones). None for empty input."""
    text = " ".join(str(value or "").split())[:80]
    if not text:
        return None
    key = _norm(text)
    if not key:
        return None
    if key in ("remote", "remote only", "work from home", "wfh"):
        return REMOTE
    if key in _ALIAS_LOOKUP:
        return _ALIAS_LOOKUP[key]
    # "Lahore, Punjab, Pakistan" -> Lahore: the first known city named.
    found = cities_in(text)
    if found:
        return found[0]
    return text.strip(" ,-/").title() if text.islower() else text.strip(" ,-/")


def location_key(value: Optional[str]) -> str:
    return _norm(normalize_location(value) or "")


def cities_in(text: str, short_forms: bool = True) -> List[str]:
    """Known cities named in `text`, in the order they appear, without repeats."""
    found: List[str] = []
    for match in _ALIAS_PATTERN.finditer(_norm(text)):
        alias = match.group(1)
        if alias in _SHORT_FORMS and not short_forms:
            continue
        city = _ALIAS_LOOKUP[alias]
        if city not in found:
            found.append(city)
    return found


@dataclass
class JobLocation:
    """Where the job is done. `cities` is empty for remote jobs and for jobs that don't say."""

    cities: List[str] = field(default_factory=list)
    work_mode: str = "unknown"  # remote | hybrid | onsite | unknown
    source: Optional[str] = None  # listing | form | description
    raw: Optional[str] = None

    @property
    def city(self) -> Optional[str]:
        return self.cities[0] if self.cities else None

    @property
    def label(self) -> Optional[str]:
        if self.cities:
            return " / ".join(self.cities)
        return REMOTE if self.work_mode == "remote" else None


def _from_text(text: str, source: str, short_forms: bool) -> Optional[JobLocation]:
    cities = cities_in(text, short_forms=short_forms)
    remote = bool(REMOTE_WORDS.search(text))
    hybrid = bool(HYBRID_WORDS.search(text))
    onsite = bool(ONSITE_WORDS.search(text))
    if hybrid:
        mode = "hybrid"
    elif onsite:
        mode = "onsite"  # also "Remote or onsite in Lahore": the job can be done in that city
    elif remote:
        # "Remote - Pakistan", "Remote (US)", "Remote, Lahore-based team": no city resume needed.
        return JobLocation([], "remote", source, text[:200])
    elif cities:
        mode = "onsite"
    else:
        return None
    return JobLocation(cities, mode, source, text[:200])


def _description_lines(description: str) -> Iterable[str]:
    for chunk in re.split(r"[\n\r]+|(?<=[.!?])\s+|\s[|•·]\s", description or ""):
        chunk = chunk.strip()
        if chunk:
            yield chunk[:300]


def detect_job_location(listing: Optional[str] = None, description: Optional[str] = None,
                        form_location: Optional[str] = None) -> JobLocation:
    """The job's location, most reliable source first: the listing's own location field (job board metadata,
    JSON-LD), then a location the application form states, then explicit location lines in the description.
    Lines about the company (headquarters, offices, clients) are ignored."""
    for value, source in ((listing, "listing"), (form_location, "form")):
        if value and value.strip():
            found = _from_text(value, source, short_forms=True)
            if found is not None:
                # A listing that only says "Pakistan" or "Hybrid" may still name the city in the description.
                if not found.cities and found.work_mode != "remote" and description:
                    more = _from_description(description)
                    if more is not None and more.cities:
                        return JobLocation(more.cities, found.work_mode if found.work_mode != "unknown"
                                           else more.work_mode, "description", more.raw)
                return found
    found = _from_description(description or "")
    return found or JobLocation()


def _from_description(description: str) -> Optional[JobLocation]:
    best: Optional[JobLocation] = None
    for line in _description_lines(description):
        if COMPANY_PLACE.search(line) or not LOCATION_LINE.search(line):
            continue
        found = _from_text(line, "description", short_forms=False)
        if found is None:
            continue
        if found.cities:
            return found
        if best is None and found.work_mode == "remote":
            best = found
    return best


# --------------------------------------------------------------------------- roles and versions


@dataclass
class RoleGroup:
    key: str
    label: str
    rows: List[Dict[str, Any]]

    @property
    def default(self) -> Dict[str, Any]:
        return default_row(self.rows)


def _newest_first(rows: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return sorted(rows, key=lambda r: (str(r.get("updated_at") or ""), str(r.get("id"))), reverse=True)


def default_row(rows: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """The role's designated default; if none is marked, the version without a location; then the newest."""
    ordered = _newest_first(rows)
    for row in ordered:
        if row.get("role_default"):
            return row
    for row in ordered:
        if not row.get("location"):
            return row
    return ordered[0]


def group_library(rows: Iterable[Dict[str, Any]]) -> List[RoleGroup]:
    """Active library rows grouped into roles, in the order each role first appears."""
    groups: Dict[str, RoleGroup] = {}
    for row in rows:
        if row.get("archived_at") or not row.get("role_label"):
            continue
        key = role_key(row["role_label"])
        if key not in groups:
            groups[key] = RoleGroup(key, str(row["role_label"]).strip(), [])
        groups[key].rows.append(row)
    return list(groups.values())


def role_defaults(rows: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """One row per role (its default), for role matching."""
    return [group.default for group in group_library(rows)]


@dataclass
class VersionChoice:
    row: Dict[str, Any]
    location: Optional[str]  # the job location Ansly detected (display form), if any
    matched_location: Optional[str]  # the version's location when it was chosen for that location

    @property
    def used_default(self) -> bool:
        return self.matched_location is None


def pick_version(rows: Sequence[Dict[str, Any]], role_row_id: str, job: JobLocation) -> Optional[VersionChoice]:
    """The version of `role_row_id`'s role to attach for a job at `job`. None if the id isn't in `rows`."""
    chosen = next((r for r in rows if str(r.get("id")) == str(role_row_id)), None)
    if chosen is None:
        return None
    group = next((g for g in group_library(rows) if g.key == role_key(chosen.get("role_label"))), None)
    if group is None:
        return VersionChoice(chosen, job.label, None)
    by_location: Dict[str, Dict[str, Any]] = {}
    for row in _newest_first(group.rows):
        key = location_key(row.get("location"))
        if key and key not in by_location:
            by_location[key] = row
    wanted = list(job.cities) if job.cities else ([REMOTE] if job.work_mode == "remote" else [])
    for city in wanted:
        row = by_location.get(location_key(city))
        if row is not None:
            return VersionChoice(row, job.label, normalize_location(row.get("location")))
    return VersionChoice(group.default, job.label, None)


# --------------------------------------------------------------------------- employer-facing file name

_KNOWN_PLACES = re.compile(
    r"(?<![A-Za-z0-9])(?:" + "|".join(sorted((re.escape(a) for a in _ALIAS_LOOKUP if a not in _SHORT_FORMS), key=len, reverse=True))
    + r"|pakistan|punjab|sindh|kpk|khyber pakhtunkhwa|balochistan|uae|remote|onsite|on site|hybrid)(?![A-Za-z0-9])", re.I)


def strip_places(text: str, extra: Iterable[str] = ()) -> str:
    """`text` without known city/region names or the given locations (underscores and dashes count as breaks)."""
    result = _KNOWN_PLACES.sub(" ", text or "")
    for place in extra:
        if place and place.strip():
            result = re.sub(r"(?i)(?<![A-Za-z0-9])" + re.escape(place.strip()) + r"(?![A-Za-z0-9])", " ", result)
    return result


def names_place(text: str, extra: Iterable[str] = ()) -> bool:
    return _norm(strip_places(text, extra)) != _norm(text)


def _slug(text: str) -> str:
    words = re.findall(r"[A-Za-z0-9+#]+", unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode())
    return "_".join(words)


def attachment_file_name(row: Dict[str, Any], full_name: Optional[str] = None) -> str:
    """The name an employer sees for a library resume: the user's chosen name, else Name_Role.ext built from
    their profile name and the role label. Location never appears, and the uploaded file's name is never used."""
    ext = str(row.get("file_type") or "pdf").lower()
    places = [str(row.get("location") or "")]
    custom = str(row.get("attachment_name") or "").strip()
    if custom:
        base = re.sub(r"(?i)\.(pdf|docx?)$", "", custom)
        cleaned = _slug_keep(strip_places(base, places))
        if cleaned:
            return f"{cleaned}.{ext}"
    person = _slug(strip_places(full_name or "", places))
    role = _slug(strip_places(str(row.get("role_label") or ""), places))
    parts = [p for p in (person, role) if p]
    if not parts:
        return f"Resume.{ext}"
    if not person:
        parts.append("Resume")
    return f"{'_'.join(parts)[:140]}.{ext}"


def _slug_keep(text: str) -> str:
    """A user's chosen name, kept as typed apart from unsafe characters and leftover separators."""
    text = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', " ", text)
    text = re.sub(r"\(\s*\)|\[\s*\]", " ", text)
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"\s*([_\-])[\s_\-]*", r"\1", text)
    return text.strip(" -_.,")[:140]
