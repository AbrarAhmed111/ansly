"""
Public job-board adapters: Greenhouse, Lever and Ashby.

Each adapter reads one known, verified board through the provider's documented public read endpoint and returns
normalized postings. Provider limits are explicit: Greenhouse's list endpoint has no pagination, Lever pages with
skip/limit, Ashby returns the published postings in one document. None of them offers global job search.
"""

import asyncio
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
    # Job feeds list many employers: the employer comes from the posting, not from the board row.
    company_name: Optional[str] = None
    source_expires_at: Optional[str] = None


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
    """ISO 8601 UTC from an ISO string or epoch seconds/milliseconds; None when absent or unreadable."""
    if value is None or value == "":
        return None
    try:
        if isinstance(value, str) and value.isdigit():
            value = int(value)
        if isinstance(value, (int, float)):
            # Epoch seconds stay below 1e11 until the year 5138; milliseconds are far above it.
            seconds = value / 1000 if value > 1e11 else value
            return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat()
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


USER_AGENT = "Ansly Job Discovery (+https://ansly.app)"


class _Base:
    provider = ""
    # True when one fetch returns every open posting (ATS boards): a posting missing from it has closed.
    # Job feeds return only their newest window, so absence there says nothing and never expires a posting.
    complete_listing = True

    async def _get(self, client: httpx.AsyncClient, url: str, params: Optional[Dict[str, Any]] = None) -> Any:
        try:
            response = await client.get(url, params=params, follow_redirects=True,
                                        headers={"Accept": "application/json", "User-Agent": USER_AGENT})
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


def _tags(value: Any) -> List[str]:
    if isinstance(value, list):
        return [t for t in (_text(v, 60) for v in value) if t]
    return []


def _with_tags(description: str, tags: List[str]) -> str:
    """Feed tags (skills, stack) appended to the description, so matching and keyword filters see them."""
    if not tags:
        return description
    return f"{description}\n\nTags: {', '.join(tags)}"[:MAX_DESCRIPTION_CHARS]


class RemoteOkAdapter(_Base):
    """Remote OK public API: GET remoteok.com/api. The first element is the legal notice; the rest are postings."""

    provider = "remoteok"
    complete_listing = False
    url = "https://remoteok.com/api"

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        data = await self._get(client, self.url)
        if not isinstance(data, list):
            raise AdapterError("malformed", "The job feed returned data Ansly cannot read.")
        postings: List[Posting] = []
        for item in data:
            if not isinstance(item, dict) or not item.get("id") or not item.get("position"):
                continue
            url = _https(item.get("url")) or f"https://remoteok.com/remote-jobs/{item['id']}"
            postings.append(Posting(
                provider=self.provider, external_id=str(item["id"]), canonical_url=url,
                application_url=_https(item.get("apply_url")) or url,
                title=_text(item.get("position"), 300) or "Untitled role",
                location=_text(item.get("location")) or "Remote",
                description=_with_tags(html_to_text(item.get("description")), _tags(item.get("tags"))),
                work_mode_hint="remote", published_at=_iso(item.get("date") or item.get("epoch")),
                company_name=_text(item.get("company")),
            ))
        return postings


class RemotiveAdapter(_Base):
    """Remotive public API: GET remotive.com/api/remote-jobs (all published remote jobs in one document)."""

    provider = "remotive"
    complete_listing = False
    url = "https://remotive.com/api/remote-jobs"

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        data = await self._get(client, self.url)
        jobs = data.get("jobs") if isinstance(data, dict) else None
        if not isinstance(jobs, list):
            raise AdapterError("malformed", "The job feed returned data Ansly cannot read.")
        postings: List[Posting] = []
        for job in jobs:
            if not isinstance(job, dict) or not job.get("id") or not _https(job.get("url")):
                continue
            postings.append(Posting(
                provider=self.provider, external_id=str(job["id"]), canonical_url=job["url"],
                application_url=job["url"], title=_text(job.get("title"), 300) or "Untitled role",
                location=_text(job.get("candidate_required_location")) or "Remote",
                description=_with_tags(html_to_text(job.get("description")), _tags(job.get("tags"))),
                employment_type=_text(job.get("job_type"), 100), department=_text(job.get("category"), 200),
                work_mode_hint="remote", published_at=_iso(job.get("publication_date")),
                company_name=_text(job.get("company_name")),
            ))
        return postings


class HimalayasAdapter(_Base):
    """Himalayas public API: GET himalayas.app/jobs/api, 20 per page, cursor paging; Ansly reads the newest pages."""

    provider = "himalayas"
    complete_listing = False
    url = "https://himalayas.app/jobs/api"
    max_pages = 50  # 20 per page: the newest ~1,000 of its worldwide feed per refresh
    page_pause = 0.4  # seconds between pages, so one refresh never trips its rate limit

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        postings: List[Posting] = []
        cursor: Optional[str] = None
        for _ in range(self.max_pages):
            data = await self._get(client, self.url, {"limit": "20", **({"cursor": cursor} if cursor else {})})
            jobs = data.get("jobs") if isinstance(data, dict) else None
            if not isinstance(jobs, list):
                raise AdapterError("malformed", "The job feed returned data Ansly cannot read.")
            for job in jobs:
                url = _https(job.get("applicationLink")) if isinstance(job, dict) else None
                if not url or not job.get("title"):
                    continue
                places = _tags(job.get("locationRestrictions"))
                postings.append(Posting(
                    provider=self.provider, external_id=str(job.get("guid") or url)[:200], canonical_url=url,
                    application_url=url, title=_text(job.get("title"), 300) or "Untitled role",
                    # No location restriction on Himalayas means the role is open anywhere.
                    location=", ".join(places) if places else "Anywhere",
                    description=_with_tags(html_to_text(job.get("description")), _tags(job.get("categories"))),
                    employment_type=_text(job.get("employmentType"), 100),
                    work_mode_hint="remote", published_at=_iso(job.get("pubDate")),
                    source_expires_at=_iso(job.get("expiryDate")), company_name=_text(job.get("companyName")),
                ))
            cursor = data.get("nextCursor")
            if not cursor or not jobs:
                break
            await asyncio.sleep(self.page_pause)
        return postings


class JobicyAdapter(_Base):
    """Jobicy unified API: GET jobicy.com/api/jobs?count=100&cursor=... (newest remote jobs, cursor paging)."""

    provider = "jobicy"
    complete_listing = False
    url = "https://jobicy.com/api/jobs"
    max_pages = 10

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        jobs: List[Any] = []
        cursor: Optional[str] = None
        for _ in range(self.max_pages):
            data = await self._get(client, self.url, {"count": "100", **({"cursor": cursor} if cursor else {})})
            page = data.get("jobs") if isinstance(data, dict) else None
            if not isinstance(page, list):
                raise AdapterError("malformed", "The job feed returned data Ansly cannot read.")
            jobs.extend(page)
            cursor = data.get("nextCursor")
            if not page or not cursor or str(data.get("hasMore")).lower() != "true":
                break
        postings: List[Posting] = []
        for job in jobs:
            if not isinstance(job, dict) or not job.get("id") or not _https(job.get("url")):
                continue
            types = _tags(job.get("jobType"))
            postings.append(Posting(
                provider=self.provider, external_id=str(job["id"]), canonical_url=job["url"],
                application_url=job["url"], title=_text(job.get("jobTitle"), 300) or "Untitled role",
                location=_text(job.get("jobGeo")) or "Remote",
                description=_with_tags(html_to_text(job.get("jobDescription")), _tags(job.get("jobIndustry"))),
                employment_type=types[0] if types else None, work_mode_hint="remote",
                published_at=_iso(job.get("pubDate")), company_name=_text(job.get("companyName")),
            ))
        return postings


class ArbeitnowAdapter(_Base):
    """Arbeitnow public API: GET arbeitnow.com/api/job-board-api?page=N (300 per page, newest first)."""

    provider = "arbeitnow"
    complete_listing = False
    url = "https://www.arbeitnow.com/api/job-board-api"
    max_pages = 10

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        postings: List[Posting] = []
        for page in range(1, self.max_pages + 1):
            data = await self._get(client, self.url, {"page": str(page)})
            jobs = data.get("data") if isinstance(data, dict) else None
            if not isinstance(jobs, list):
                raise AdapterError("malformed", "The job feed returned data Ansly cannot read.")
            for job in jobs:
                if not isinstance(job, dict) or not job.get("slug") or not _https(job.get("url")):
                    continue
                types = _tags(job.get("job_types"))
                postings.append(Posting(
                    provider=self.provider, external_id=str(job["slug"])[:200], canonical_url=job["url"],
                    application_url=job["url"], title=_text(job.get("title"), 300) or "Untitled role",
                    location=_text(job.get("location")),
                    description=_with_tags(html_to_text(job.get("description")), _tags(job.get("tags"))),
                    employment_type=types[0] if types else None,
                    work_mode_hint="remote" if job.get("remote") is True else "unknown",
                    published_at=_iso(job.get("created_at")), company_name=_text(job.get("company_name")),
                ))
            if not (data.get("links") or {}).get("next") or not jobs:
                break
        return postings


class WeWorkRemotelyAdapter(_Base):
    """We Work Remotely RSS: one feed per category; titles read "Company: Role"."""

    provider = "weworkremotely"
    complete_listing = False
    feeds = [
        "https://weworkremotely.com/remote-jobs.rss",
        "https://weworkremotely.com/categories/remote-programming-jobs.rss",
        "https://weworkremotely.com/categories/remote-full-stack-programming-jobs.rss",
        "https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss",
        "https://weworkremotely.com/categories/remote-front-end-programming-jobs.rss",
        "https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss",
        "https://weworkremotely.com/categories/remote-design-jobs.rss",
        "https://weworkremotely.com/categories/remote-product-jobs.rss",
        "https://weworkremotely.com/categories/remote-customer-support-jobs.rss",
        "https://weworkremotely.com/categories/remote-sales-and-marketing-jobs.rss",
        "https://weworkremotely.com/categories/all-other-remote-jobs.rss",
    ]

    async def _rss(self, client: httpx.AsyncClient, url: str) -> str:
        try:
            response = await client.get(url, follow_redirects=True, headers={"User-Agent": USER_AGENT})
        except httpx.HTTPError as e:
            raise AdapterError("network", "The job feed could not be reached.") from e
        if response.status_code == 429:
            raise AdapterError("rate_limited", "The job feed asked us to slow down. Try again later.")
        if response.status_code != 200:
            raise AdapterError("upstream_error", "The job feed is unavailable right now.")
        return response.text

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        from xml.etree import ElementTree

        postings: Dict[str, Posting] = {}
        for url in self.feeds:
            try:
                root = ElementTree.fromstring(await self._rss(client, url))
            except ElementTree.ParseError as e:
                raise AdapterError("malformed", "The job feed returned data Ansly cannot read.") from e
            for item in root.iter("item"):
                link = _https(item.findtext("link"))
                raw_title = (item.findtext("title") or "").strip()
                if not link or not raw_title:
                    continue
                company, _, role = raw_title.partition(": ")
                if not role:
                    company, role = "", raw_title
                pub = item.findtext("pubDate")
                published = None
                if pub:
                    try:
                        from email.utils import parsedate_to_datetime
                        published = parsedate_to_datetime(pub).astimezone(timezone.utc).isoformat()
                    except (TypeError, ValueError):
                        published = None
                postings[link] = Posting(
                    provider=self.provider, external_id=(item.findtext("guid") or link)[:200], canonical_url=link,
                    application_url=link, title=_text(role, 300) or "Untitled role",
                    location=_text(item.findtext("region")) or "Remote",
                    description=html_to_text(item.findtext("description")),
                    employment_type=_text(item.findtext("type"), 100), department=_text(item.findtext("category"), 200),
                    work_mode_hint="remote", published_at=published, company_name=_text(company),
                )
        return list(postings.values())


class WorkingNomadsAdapter(_Base):
    """Working Nomads public JSON: GET workingnomads.com/api/exposed_jobs/ (current remote jobs)."""

    provider = "workingnomads"
    complete_listing = False
    url = "https://www.workingnomads.com/api/exposed_jobs/"

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        data = await self._get(client, self.url)
        if not isinstance(data, list):
            raise AdapterError("malformed", "The job feed returned data Ansly cannot read.")
        postings: List[Posting] = []
        for job in data:
            url = _https(job.get("url")) if isinstance(job, dict) else None
            if not url or not job.get("title"):
                continue
            tags = [t.strip() for t in str(job.get("tags") or "").split(",") if t.strip()]
            postings.append(Posting(
                provider=self.provider, external_id=url[-200:], canonical_url=url, application_url=url,
                title=_text(job.get("title"), 300) or "Untitled role",
                location=_text(str(job.get("location") or "").strip(" ,")) or "Remote",
                description=_with_tags(html_to_text(job.get("description")), tags),
                department=_text(job.get("category_name"), 200), work_mode_hint="remote",
                published_at=_iso(job.get("pub_date")), company_name=_text(job.get("company_name")),
            ))
        return postings


_HN_URL = re.compile(r"https?://[^\s<>\"')]+")


class HackerNewsAdapter(_Base):
    """Hacker News "Ask HN: Who is hiring?": the newest monthly thread, one job per top-level comment, read through
    the HN Algolia API. Posts follow "Company | Role | Location | REMOTE" on the first line and often print an email."""

    provider = "hackernews"
    complete_listing = False
    search_url = "https://hn.algolia.com/api/v1/search_by_date"
    item_url = "https://hn.algolia.com/api/v1/items/{id}"

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        found = await self._get(client, self.search_url, {"tags": "story,author_whoishiring", "hitsPerPage": "6"})
        hits = found.get("hits") if isinstance(found, dict) else None
        if not isinstance(hits, list):
            raise AdapterError("malformed", "The job feed returned data Ansly cannot read.")
        thread = next((h for h in hits if "who is hiring" in str(h.get("title", "")).lower()), None)
        if not thread:
            return []
        data = await self._get(client, self.item_url.format(id=quote(str(thread["objectID"]), safe="")))
        postings: List[Posting] = []
        for comment in data.get("children") or []:
            text = comment.get("text") if isinstance(comment, dict) else None
            if not text or not comment.get("id"):
                continue
            plain = html_to_text(text)
            first = plain.split("\n", 1)[0]
            parts = [p.strip() for p in first.split("|") if p.strip()]
            if len(parts) < 2:
                continue  # Not in the thread's job format (a question, a reply, a deleted post).
            company = parts[0][:120]
            role_words = re.compile(r"engineer|developer|designer|manager|scientist|analyst|lead|architect|"
                                    r"head|director|researcher|devops|sre|product|marketing|sales|support|intern", re.I)
            role = next((p for p in parts[1:] if role_words.search(p)), parts[1])
            places = [p for p in parts[1:] if p is not role and (re.search(r"remote|onsite|on-site|hybrid", p, re.I)
                      or any(pattern.search(p) for pattern in _place_patterns()))]
            mode = "remote" if re.search(r"\bremote\b", first, re.I) else (
                "hybrid" if re.search(r"\bhybrid\b", first, re.I) else (
                    "onsite" if re.search(r"\bon-?site\b", first, re.I) else "unknown"))
            url = f"https://news.ycombinator.com/item?id={comment['id']}"
            links = [u for u in _HN_URL.findall(html.unescape(text)) if "ycombinator.com" not in u]
            postings.append(Posting(
                provider=self.provider, external_id=str(comment["id"]), canonical_url=url,
                application_url=links[0] if links else url, title=_text(role, 300) or "Role",
                location=_text(" | ".join(places)), description=plain, work_mode_hint=mode,
                published_at=_iso(comment.get("created_at")), company_name=_text(company),
            ))
        return postings


def _place_patterns():
    from src.app.discovery.signals import _REGION_PATTERNS
    return _REGION_PATTERNS.values()


class GetOnBoardAdapter(_Base):
    """GetOnBoard public API (Latin America and remote): GET getonbrd.com/api/v0/search/jobs, 100 per page."""

    provider = "getonboard"
    complete_listing = False
    url = "https://www.getonbrd.com/api/v0/search/jobs"
    max_pages = 10

    async def fetch(self, client: httpx.AsyncClient, board_key: str) -> List[Posting]:
        postings: List[Posting] = []
        for page in range(1, self.max_pages + 1):
            data = await self._get(client, self.url, {"query": "", "per_page": "100", "page": str(page),
                                                      "expand": '["company"]'})
            jobs = data.get("data") if isinstance(data, dict) else None
            if not isinstance(jobs, list):
                raise AdapterError("malformed", "The job feed returned data Ansly cannot read.")
            for job in jobs:
                attrs = job.get("attributes") if isinstance(job, dict) else None
                url = _https((job.get("links") or {}).get("public_url")) if attrs else None
                if not url or not attrs.get("title"):
                    continue
                company = (((attrs.get("company") or {}).get("data") or {}).get("attributes") or {}).get("name")
                modality = str(attrs.get("remote_modality") or "").lower()
                mode = "remote" if attrs.get("remote") is True or modality in ("fully_remote", "remote_local") else (
                    "hybrid" if modality == "hybrid" else ("onsite" if modality == "no_remote" else "unknown"))
                countries = _tags(attrs.get("countries"))
                if modality == "fully_remote" and not countries:
                    countries = ["Anywhere"]
                postings.append(Posting(
                    provider=self.provider, external_id=str(job.get("id"))[:200], canonical_url=url,
                    application_url=url, title=_text(attrs.get("title"), 300) or "Untitled role",
                    location=", ".join(countries) or None,
                    description=html_to_text("\n".join(str(attrs.get(k) or "") for k in
                                                         ("description", "functions", "desirable", "benefits"))),
                    department=_text(attrs.get("category_name"), 200), work_mode_hint=mode,
                    published_at=_iso(attrs.get("published_at")), company_name=_text(company),
                ))
            meta = data.get("meta") or {}
            if not jobs or page >= int(meta.get("total_pages") or 0):
                break
        return postings


ADAPTERS: Dict[str, _Base] = {
    "greenhouse": GreenhouseAdapter(),
    "lever": LeverAdapter(),
    "ashby": AshbyAdapter(),
    "remoteok": RemoteOkAdapter(),
    "remotive": RemotiveAdapter(),
    "himalayas": HimalayasAdapter(),
    "jobicy": JobicyAdapter(),
    "arbeitnow": ArbeitnowAdapter(),
    "weworkremotely": WeWorkRemotelyAdapter(),
    "workingnomads": WorkingNomadsAdapter(),
    "hackernews": HackerNewsAdapter(),
    "getonboard": GetOnBoardAdapter(),
}

# Display names, for crediting the source on every posting.
SOURCE_NAMES = {
    "greenhouse": "Greenhouse", "lever": "Lever", "ashby": "Ashby", "remoteok": "Remote OK", "remotive": "Remotive",
    "himalayas": "Himalayas", "jobicy": "Jobicy", "arbeitnow": "Arbeitnow", "weworkremotely": "We Work Remotely",
    "workingnomads": "Working Nomads", "hackernews": "Hacker News", "getonboard": "GetOnBoard",
}


def adapter_for(provider: str) -> _Base:
    adapter = ADAPTERS.get(provider)
    if adapter is None:
        raise AdapterError("unsupported", "This job board provider is not supported.")
    return adapter
