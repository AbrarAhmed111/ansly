"""
Dead-job detection.

A posting is closed only on positive evidence: the listing itself says so, its deadline has passed, its page is gone
(404/410), it now redirects to a generic careers or search page, or that page says applications are closed. A
timeout, an error, a login wall or a page Ansly cannot read means "unknown", and unknown never closes a job.
"""

import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import urlsplit

import httpx

from src.app.discovery.adapters import USER_AGENT

# Phrases boards and feeds print once a role is gone.
CLOSED_PHRASES = re.compile(
    r"\b(no longer (accepting|taking) applications|this (job|position|role|posting|vacancy) (has been|is) "
    r"(filled|closed|expired|removed|no longer available)|position (has been )?filled|applications (are |have )?"
    r"(now )?closed|job (is )?no longer available|this job (has )?expired|posting (has )?expired|"
    r"we('re| are) no longer hiring for this|vacancy (is )?closed|the job you are looking for (is no longer|"
    r"could not be found|doesn't exist)|job not found|position (is )?no longer open)\b",
    re.I,
)

_MONTHS = {m: i for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], start=1)}
_DEADLINE = re.compile(
    r"\b(deadline|apply by|applications? close[sd]?|closing date|last date to apply|apply before)\b[^0-9a-z]{0,20}"
    r"(?:on\s+)?((\d{4})-(\d{2})-(\d{2})|(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3})[a-z]*,?\s+(\d{4})|"
    r"([a-z]{3})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}))",
    re.I,
)
# A redirect that lands on one of these paths means the specific job page is gone.
_GENERIC_PATHS = re.compile(r"^/?((careers?|jobs?|openings|positions|join(-us)?|search|remote-jobs)/?)?$", re.I)


def deadline_in(text: str) -> Optional[datetime]:
    """The application deadline the listing states, if it states one in a readable form."""
    match = _DEADLINE.search(text or "")
    if not match:
        return None
    try:
        if match.group(3):
            return datetime(int(match.group(3)), int(match.group(4)), int(match.group(5)), tzinfo=timezone.utc)
        if match.group(6):
            month = _MONTHS.get(match.group(7).lower()[:3])
            return datetime(int(match.group(8)), month, int(match.group(6)), tzinfo=timezone.utc) if month else None
        month = _MONTHS.get(match.group(9).lower()[:3])
        return datetime(int(match.group(11)), month, int(match.group(10)), tzinfo=timezone.utc) if month else None
    except ValueError:
        return None


def closed_reason_in_text(title: str, description: str, now: Optional[datetime] = None) -> Optional[str]:
    """Why the listing's own text says it is closed, or None."""
    now = now or datetime.now(timezone.utc)
    head = f"{title}\n{(description or '')[:4000]}"
    if CLOSED_PHRASES.search(head):
        return "listing_says_closed"
    deadline = deadline_in(description or "")
    if deadline and deadline.date() < now.date():
        return "deadline_passed"
    return None


@dataclass
class Liveness:
    state: str  # alive | dead | unknown
    reason: Optional[str] = None


async def check_url(client: httpx.AsyncClient, url: str) -> Liveness:
    """Open the posting's page the way a browser would and read the evidence. Reads at most 300 KB."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return Liveness("unknown")
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return Liveness("unknown")
    try:
        async with client.stream("GET", url, follow_redirects=True, timeout=12.0,
                                 headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/json"}) as response:
            if response.status_code in (404, 410):
                return Liveness("dead", f"page_{response.status_code}")
            if response.status_code != 200:
                return Liveness("unknown")  # 401/403/429/5xx: a wall or a hiccup, not proof the job is gone
            final = response.url
            if response.history and final.path != parts.path and _GENERIC_PATHS.match(final.path or "/"):
                return Liveness("dead", "redirected_to_listing_index")
            body = b""
            async for chunk in response.aiter_bytes():
                body += chunk
                if len(body) > 300_000:
                    break
    except (httpx.HTTPError, UnicodeError):
        return Liveness("unknown")
    text = body.decode("utf-8", errors="ignore")
    # Strip scripts and tags so the phrase check reads what a person would read.
    text = re.sub(r"<script.*?</script>|<style.*?</style>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    if CLOSED_PHRASES.search(text[:200_000]):
        return Liveness("dead", "page_says_closed")
    return Liveness("alive")
