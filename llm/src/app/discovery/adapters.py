"""
Public job-board adapters: Greenhouse, Lever and Ashby.

Each adapter reads one known, verified board through the provider's documented public read endpoint and returns
normalized postings. Provider limits are explicit: Greenhouse's list endpoint has no pagination, Lever pages with
skip/limit, Ashby returns the published postings in one document. None of them offers global job search.
"""

import html
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import quote

import httpx

from src.app.discovery.boards import board_listing_url

logger = logging.getLogger("JobDiscovery")

MAX_DESCRIPTION_CHARS = 50_000
LEVER_PAGE_SIZE = 100
LEVER_MAX_PAGES = 20


class AdapterError(Exception):
    """A board could not be read. `code` is stored on the board and shown to the user; never a fabricated result."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class Posting:
    """One normalized public posting. Only allowlisted fields; no raw provider payload is kept."""

    provider: str
    external_id: str
    canonical_url: str
    application_url: Optional[str]
    title: str
    location: Optional[str]
    description: str
    employment_type: Optional[str] = None
    department: Optional[str] = None
    work_mode_hint: str = "unknown"  # remote | hybrid | onsite | unknown, from explicit provider fields only
    published_at: Optional[str] = None
    source_updated_at: Optional[str] = None
    extra_locations: List[str] = field(default_factory=list)


_TAG_BREAKS = re.compile(r"<\s*(br|/p|/div|/li|/h[1-6]|/tr)\s*/?\s*>", re.IGNORECASE)
_TAGS = re.compile(r"<[^>]+>")
_SPACES = re.compile(r"[ \t\r\f\v]+")
_BLANK_LINES = re.compile(r"\n{3,}")


def html_to_text(value: Optional[str]) -> str:
    """Readable plain text from provider HTML (which may itself be entity-escaped)."""
    if not value:
        return ""
    text = html.unescape(value)
    text = _TAG_BREAKS.sub("\n", text)
    text = re.sub(r"<\s*li[^>]*>", "- ", text, flags=re.IGNORECASE)
    text = _TAGS.sub("", text)
    text = html.unescape(text)
    text = _SPACES.sub(" ", text)
    text = "\n".join(line.strip() for line in text.splitlines())
    text = _BLANK_LINES.sub("\n\n", text).strip()
    return text[:MAX_DESCRIPTION_CHARS]


def _iso(value: Any) -> Optional[str]:
    """ISO 8601 UTC from an ISO string or epoch milliseconds; None when absent or unreadable."""
    if value is None or value == "":
        return None
    try:
        if isinstance(value, (int, float)):
            return datetime.fromtimestamp(value / 1000, tz=timezone.utc).isoformat()
        text = str(value).replace("Z", "+00:00")
        return datetime.fromisoformat(text).astimezone(timezone.utc).isoformat()
    except (ValueError, OSError, OverflowError):
        return None


def _text(value: Any, limit: int = 300) -> Optional[str]:
    if value is None:
        return None
    text = " ".join(str(value).split())
    return text[:limit] or None


def _https(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value if value.startswith(("https://", "http://")) and len(value) <= 2000 else None


class _Base:
    provider = ""

    async def _get(self, client: httpx.AsyncClient, url: str, params: Optional[Dict[str, Any]] = None) -> Any:
        try:
            response = await client.get(url, params=params, headers={"Accept": "application/json"})
        except httpx.TimeoutException as e:
            raise AdapterError("timeout", "The job board did not respond in time.") from e
        except httpx.HTTPError as e:
            raise AdapterError("network", "The job board could not be reached.") from e
        if response.status_code == 404:
            raise AdapterError("not_found", "No public job board was found at this address.")
        if response.status_code == 429:
            raise AdapterError("rate_limited", "The job board asked us to slow down. Try again later.")
        if response.status_code >= 500:
            raise AdapterError("upstream_error", "The job board is unavailable right now.")
        if response.status_code != 200:
            raise AdapterError("http_error", f"The job board returned an unexpected status ({response.status_code}).")
        try:
            return response.json()
        except ValueError as e:
            raise AdapterError("malformed", "The job board returned data Ansly cannot read.") from e

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        raise NotImplementedError


class GreenhouseAdapter(_Base):
    """Greenhouse Job Board API: GET boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true (no pagination)."""

    provider = "greenhouse"
    url = "https://boards-api.greenhouse.io/v1/boards/{token}/jobs"

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        data = await self._get(client, self.url.format(token=quote(board_key, safe="")), {"content": "true"})
        jobs = data.get("jobs") if isinstance(data, dict) else None
        if not isinstance(jobs, list):
            raise AdapterError("malformed", "The job board returned data Ansly cannot read.")
        postings: List[Posting] = []
        for job in jobs:
            if not isinstance(job, dict) or job.get("id") is None:
                continue
            location = (job.get("location") or {}).get("name") if isinstance(job.get("location"), dict) else None
            url = _https(job.get("absolute_url")) or board_listing_url(self.provider, board_key)
            departments = job.get("departments") or []
            department = _text(departments[0].get("name")) if departments and isinstance(departments[0], dict) else None
            postings.append(Posting(
                provider=self.provider,
                external_id=str(job["id"]),
                canonical_url=url,
                application_url=url,
                title=_text(job.get("title"), 300) or "Untitled role",
                location=_text(location),
                description=html_to_text(job.get("content")),
                department=department,
                published_at=_iso(job.get("first_published")),
                source_updated_at=_iso(job.get("updated_at")),
            ))
        return postings


class LeverAdapter(_Base):
    """Lever Postings API: GET api.lever.co/v0/postings/{site}?mode=json&skip&limit (paged)."""

    provider = "lever"
    url = "https://api.lever.co/v0/postings/{site}"

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        postings: List[Posting] = []
        skip = 0
        for _ in range(LEVER_MAX_PAGES):
            data = await self._get(client, self.url.format(site=quote(board_key, safe="")), {
                "mode": "json", "skip": str(skip), "limit": str(LEVER_PAGE_SIZE),
            })
            if not isinstance(data, list):
                raise AdapterError("malformed", "The job board returned data Ansly cannot read.")
            for item in data:
                if isinstance(item, dict) and item.get("id"):
                    postings.append(self._normalize(item, board_key))
            if len(data) < LEVER_PAGE_SIZE:
                break
            skip += LEVER_PAGE_SIZE
        return postings

    def _normalize(self, item: Dict[str, Any], board_key: str) -> Posting:
        categories = item.get("categories") if isinstance(item.get("categories"), dict) else {}
        hosted = _https(item.get("hostedUrl")) or board_listing_url(self.provider, board_key)
        apply_url = _https(item.get("applyUrl")) or hosted
        description = _text_or_html(item.get("descriptionPlain"), item.get("description"))
        extra = categories.get("allLocations") if isinstance(categories.get("allLocations"), list) else []
        workplace = str(item.get("workplaceType") or "").lower()
        mode = {"remote": "remote", "hybrid": "hybrid", "on-site": "onsite", "onsite": "onsite"}.get(workplace, "unknown")
        return Posting(
            provider=self.provider,
            external_id=str(item["id"]),
            canonical_url=hosted,
            application_url=apply_url,
            title=_text(item.get("text"), 300) or "Untitled role",
            location=_text(categories.get("location")),
            description=description,
            employment_type=_text(categories.get("commitment"), 100),
            department=_text(categories.get("department") or categories.get("team"), 200),
            work_mode_hint=mode,
            published_at=_iso(item.get("createdAt")),
            source_updated_at=_iso(item.get("updatedAt")),
            extra_locations=[_text(v) for v in extra if _text(v)],
        )


class AshbyAdapter(_Base):
    """Ashby Job Postings API: GET api.ashbyhq.com/posting-api/job-board/{name} (published postings, one document)."""

    provider = "ashby"
    url = "https://api.ashbyhq.com/posting-api/job-board/{name}"

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        data = await self._get(client, self.url.format(name=quote(board_key, safe="")))
        jobs = data.get("jobs") if isinstance(data, dict) else None
        if not isinstance(jobs, list):
            raise AdapterError("malformed", "The job board returned data Ansly cannot read.")
        postings: List[Posting] = []
        for job in jobs:
            if not isinstance(job, dict) or not job.get("id") or job.get("isListed") is False:
                continue
            hosted = _https(job.get("jobUrl")) or board_listing_url(self.provider, board_key)
            apply_url = _https(job.get("applyUrl")) or hosted
            workplace = str(job.get("workplaceType") or "").lower()
            if workplace in ("remote", "hybrid"):
                mode = workplace
            elif workplace == "onsite":
                mode = "onsite"
            elif job.get("isRemote") is True:
                mode = "remote"
            else:
                mode = "unknown"
            extra = [_text(loc.get("location")) for loc in (job.get("secondaryLocations") or [])
                     if isinstance(loc, dict) and _text(loc.get("location"))]
            postings.append(Posting(
                provider=self.provider,
                external_id=str(job["id"]),
                canonical_url=hosted,
                application_url=apply_url,
                title=_text(job.get("title"), 300) or "Untitled role",
                location=_text(job.get("location")),
                description=_text_or_html(job.get("descriptionPlain"), job.get("descriptionHtml")),
                employment_type=_text(job.get("employmentType"), 100),
                department=_text(job.get("department") or job.get("team"), 200),
                work_mode_hint=mode,
                published_at=_iso(job.get("publishedAt")),
                extra_locations=extra,
            ))
        return postings


def _text_or_html(plain: Any, rich: Any) -> str:
    if isinstance(plain, str) and plain.strip():
        return plain.strip()[:MAX_DESCRIPTION_CHARS]
    return html_to_text(rich if isinstance(rich, str) else None)


ADAPTERS: Dict[str, _Base] = {
    "greenhouse": GreenhouseAdapter(),
    "lever": LeverAdapter(),
    "ashby": AshbyAdapter(),
}


def adapter_for(provider: str) -> _Base:
    adapter = ADAPTERS.get(provider)
    if adapter is None:
        raise AdapterError("unsupported", "This job board provider is not supported.")
    return adapter
