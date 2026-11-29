"""
Read a company's own public pages (careers, jobs, contact, about, team) for recruitment contacts.

Same domain only, robots.txt respected, a handful of pages, each read up to 400 KB. No logins, no forms, no
JavaScript: only what the site serves to any visitor.
"""

import logging
import re
from dataclasses import dataclass
from typing import List, Optional
from urllib.robotparser import RobotFileParser

import httpx

from src.app.discovery.adapters import USER_AGENT
from src.app.discovery.contacts.domain import host_of, registrable

logger = logging.getLogger("ContactResearch")

PATHS = ["/careers", "/jobs", "/contact", "/contact-us", "/about", "/team", "/about-us", "/company", "/join-us", ""]
MAX_PAGES = 6
MAX_BYTES = 400_000


@dataclass
class Page:
    url: str
    text: str  # visible text
    mailtos: List[str]


def _visible_text(html: str) -> str:
    html = re.sub(r"<(script|style|noscript)[^>]*>.*?</\1>", " ", html, flags=re.S | re.I)
    html = re.sub(r"<br\s*/?>|</(p|div|li|h\d|tr|section)>", "\n", html, flags=re.I)
    text = re.sub(r"<[^>]+>", " ", html)
    text = re.sub(r"&nbsp;|&#160;", " ", text)
    text = re.sub(r"&amp;", "&", text)
    text = re.sub(r"&#64;|&commat;", "@", text)
    return re.sub(r"[ \t]+", " ", text)


async def _get(client: httpx.AsyncClient, url: str) -> Optional[httpx.Response]:
    try:
        async with client.stream("GET", url, follow_redirects=True, timeout=10.0,
                                 headers={"User-Agent": USER_AGENT, "Accept": "text/html"}) as response:
            if response.status_code != 200 or "html" not in response.headers.get("content-type", "html"):
                return None
            body = b""
            async for chunk in response.aiter_bytes():
                body += chunk
                if len(body) > MAX_BYTES:
                    break
            response._content = body  # keep what was read for .text
            return response
    except httpx.HTTPError:
        return None


async def _robots(client: httpx.AsyncClient, base: str) -> RobotFileParser:
    parser = RobotFileParser()
    try:
        response = await client.get(f"{base}/robots.txt", timeout=8.0, follow_redirects=True,
                                    headers={"User-Agent": USER_AGENT})
        parser.parse(response.text.splitlines() if response.status_code == 200 else [])
    except httpx.HTTPError:
        parser.parse([])
    return parser


async def read_company_site(client: httpx.AsyncClient, website: str, extra_urls: List[str] = ()) -> List[Page]:
    """The company's public contact-relevant pages. `extra_urls` (from search results) are read only when they
    are on the same domain."""
    host = host_of(website)
    if not host:
        return []
    base = f"https://{host}"
    robots = await _robots(client, base)
    domain = registrable(host)
    candidates = [base + p for p in PATHS]
    candidates += [u for u in extra_urls if (host_of(u) or "").endswith(domain)]
    pages: List[Page] = []
    seen = set()
    for url in candidates:
        if len(pages) >= MAX_PAGES:
            break
        if url in seen or not robots.can_fetch(USER_AGENT, url):
            continue
        seen.add(url)
        response = await _get(client, url)
        if response is None:
            continue
        final = str(response.url)
        if not (host_of(final) or "").endswith(domain) or final in seen and final != url:
            continue  # redirected off the company's domain, or to a page already read
        seen.add(final)
        html = response.text
        mailtos = re.findall(r"mailto:([^\"'?>\s]+)", html, flags=re.I)
        pages.append(Page(url=final, text=_visible_text(html), mailtos=[m.strip() for m in mailtos]))
    return pages


def same_site(url: str, website: str) -> bool:
    a, b = host_of(url), host_of(website)
    return bool(a and b and registrable(a) == registrable(b))

