"""
Company job boards: which public ATS board a user-supplied URL names.

Discovery only reads boards that are known from a board URL (a user nomination, or a maintained directory).
It never guesses a board key by trying company names against a provider API.
"""

import re
from dataclasses import dataclass
from typing import Optional
from urllib.parse import parse_qs, urlparse

PROVIDERS = ("greenhouse", "lever", "ashby")
BOARD_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$")
_RESERVED_GREENHOUSE = {"embed", "js", "boards", "v1"}


class BoardUrlError(ValueError):
    """The URL does not name a supported public job board."""


@dataclass(frozen=True)
class BoardRef:
    provider: str
    board_key: str
    careers_url: str


def _first_segment(path: str) -> Optional[str]:
    parts = [p for p in path.split("/") if p]
    return parts[0] if parts else None


def parse_board_url(raw: str) -> BoardRef:
    """Map a public career-board URL to (provider, board key). Raises BoardUrlError for anything else."""
    value = (raw or "").strip()
    if not value or len(value) > 2000:
        raise BoardUrlError("Paste the link to the company's job board.")
    parsed = urlparse(value if "://" in value else f"https://{value}")
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise BoardUrlError("Use an http or https link to the job board.")
    host = parsed.hostname.lower()

    provider: Optional[str] = None
    key: Optional[str] = None
    if host == "jobs.ashbyhq.com":
        provider, key = "ashby", _first_segment(parsed.path)
    elif host == "jobs.lever.co" or host == "jobs.eu.lever.co":
        provider, key = "lever", _first_segment(parsed.path)
    elif host.endswith("greenhouse.io"):
        provider = "greenhouse"
        if host in ("boards.greenhouse.io", "job-boards.greenhouse.io", "job-boards.eu.greenhouse.io",
                    "boards.eu.greenhouse.io"):
            segment = _first_segment(parsed.path)
            if segment == "embed":
                query = parse_qs(parsed.query)
                key = (query.get("for") or [None])[0]
            elif segment and segment.lower() not in _RESERVED_GREENHOUSE:
                key = segment
    if provider is None:
        raise BoardUrlError("Only Greenhouse, Lever and Ashby job boards are supported.")
    if not key or not BOARD_KEY_RE.match(key):
        raise BoardUrlError("This link does not name a company job board. Paste the board's main page link.")
    return BoardRef(provider=provider, board_key=key, careers_url=f"https://{parsed.hostname}{parsed.path}".rstrip("/"))


def board_listing_url(provider: str, board_key: str) -> str:
    """The provider's hosted board page, used as the source of a posting's listing URL when it has none."""
    if provider == "greenhouse":
        return f"https://job-boards.greenhouse.io/{board_key}"
    if provider == "lever":
        return f"https://jobs.lever.co/{board_key}"
    if provider == "ashby":
        return f"https://jobs.ashbyhq.com/{board_key}"
    feeds = {"remoteok": "https://remoteok.com", "remotive": "https://remotive.com", "himalayas": "https://himalayas.app/jobs",
             "jobicy": "https://jobicy.com", "arbeitnow": "https://www.arbeitnow.com"}
    if provider in feeds:
        return feeds[provider]
    raise BoardUrlError("Unsupported provider.")
