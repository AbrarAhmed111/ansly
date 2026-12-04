"""
Web search for contact research, through a search API the server is configured with.

Ansly's own code never scrapes a search engine's result pages. One provider is used, chosen by which setting is
present, in this order: SERPER_API_KEY (Google results through Serper), BRAVE_SEARCH_API_KEY (Brave Search API), or
SEARXNG_URL (a self-hosted SearXNG instance: free, no key, it queries public engines from that server's IP). With
none, research still reads the company's own website; it just cannot find recruiters or LinkedIn announcements.
"""

import logging
from dataclasses import dataclass
from typing import List, Optional

import httpx

from src.app.core.config import get_settings

logger = logging.getLogger("ContactResearch")

RESULTS_PER_QUERY = 10


@dataclass(frozen=True)
class SearchResult:
    title: str
    url: str
    snippet: str
    query: str


class SearchError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class SearchProvider:
    name = ""

    async def search(self, client: httpx.AsyncClient, query: str) -> List[SearchResult]:
        raise NotImplementedError

    @staticmethod
    def _check(response: httpx.Response) -> None:
        if response.status_code == 429:
            raise SearchError("search_rate_limited")
        if response.status_code in (401, 403):
            raise SearchError("search_key_rejected")
        if response.status_code == 402:
            raise SearchError("search_out_of_credits")
        if response.status_code != 200:
            raise SearchError("search_failed")


class SerperProvider(SearchProvider):
    """POST https://google.serper.dev/search with X-API-KEY; Google organic results."""

    name = "serper"

    def __init__(self, key: str):
        self.key = key

    async def search(self, client: httpx.AsyncClient, query: str) -> List[SearchResult]:
        try:
            response = await client.post("https://google.serper.dev/search", timeout=15.0,
                                         headers={"X-API-KEY": self.key, "Content-Type": "application/json"},
                                         json={"q": query, "num": RESULTS_PER_QUERY})
        except httpx.HTTPError as e:
            raise SearchError("search_unreachable") from e
        self._check(response)
        items = (response.json() or {}).get("organic") or []
        return [SearchResult(title=str(i.get("title") or ""), url=str(i.get("link") or ""),
                             snippet=str(i.get("snippet") or ""), query=query)
                for i in items if isinstance(i, dict) and i.get("link")]


class BraveProvider(SearchProvider):
    """GET https://api.search.brave.com/res/v1/web/search with X-Subscription-Token."""

    name = "brave"

    def __init__(self, key: str):
        self.key = key

    async def search(self, client: httpx.AsyncClient, query: str) -> List[SearchResult]:
        try:
            response = await client.get("https://api.search.brave.com/res/v1/web/search", timeout=15.0,
                                        params={"q": query, "count": str(RESULTS_PER_QUERY)},
                                        headers={"X-Subscription-Token": self.key, "Accept": "application/json"})
        except httpx.HTTPError as e:
            raise SearchError("search_unreachable") from e
        self._check(response)
        items = ((response.json() or {}).get("web") or {}).get("results") or []
        return [SearchResult(title=str(i.get("title") or ""), url=str(i.get("url") or ""),
                             snippet=str(i.get("description") or ""), query=query)
                for i in items if isinstance(i, dict) and i.get("url")]


class SearxngProvider(SearchProvider):
    """GET {SEARXNG_URL}/search?format=json on a self-hosted SearXNG. Its settings.yml must list json under
    search.formats, or SearXNG answers 403."""

    name = "searxng"

    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")

    async def search(self, client: httpx.AsyncClient, query: str) -> List[SearchResult]:
        try:
            response = await client.get(f"{self.base_url}/search", timeout=20.0,
                                        params={"q": query, "format": "json", "language": "en", "safesearch": "0"},
                                        headers={"Accept": "application/json"})
        except httpx.HTTPError as e:
            raise SearchError("search_unreachable") from e
        if response.status_code == 403:
            raise SearchError("searxng_json_disabled")
        self._check(response)
        try:
            items = (response.json() or {}).get("results") or []
        except ValueError as e:
            raise SearchError("search_failed") from e
        return [SearchResult(title=str(i.get("title") or ""), url=str(i.get("url") or ""),
                             snippet=str(i.get("content") or ""), query=query)
                for i in items[:RESULTS_PER_QUERY] if isinstance(i, dict) and i.get("url")]


def get_provider() -> Optional[SearchProvider]:
    settings = get_settings()
    if settings.SERPER_API_KEY:
        return SerperProvider(settings.SERPER_API_KEY)
    if settings.BRAVE_SEARCH_API_KEY:
        return BraveProvider(settings.BRAVE_SEARCH_API_KEY)
    if settings.SEARXNG_URL:
        return SearxngProvider(settings.SEARXNG_URL)
    return None
