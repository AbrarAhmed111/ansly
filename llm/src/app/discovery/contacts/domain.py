"""
The employer's own web domain.

A domain is accepted only on evidence that ties it to the company: the host carries the company's name, or the
listing points to it. A look-alike host is not enough, and nothing is guessed from the company name alone.
"""

import re
from typing import Iterable, List, Optional
from urllib.parse import urlsplit

# Hosts that are never the employer's own site: job boards, ATS platforms, aggregators, social and data sites.
NOT_EMPLOYER = (
    "greenhouse.io", "lever.co", "ashbyhq.com", "workable.com", "smartrecruiters.com", "bamboohr.com",
    "myworkdayjobs.com", "workday.com", "icims.com", "jobvite.com", "recruitee.com", "breezy.hr", "teamtailor.com",
    "personio.de", "personio.com", "rippling.com", "jazzhr.com", "applytojob.com", "pinpointhq.com",
    "remoteok.com", "remotive.com", "himalayas.app", "jobicy.com", "arbeitnow.com", "weworkremotely.com",
    "workingnomads.com", "getonbrd.com", "ycombinator.com", "news.ycombinator.com", "workatastartup.com",
    "linkedin.com", "indeed.com", "glassdoor.com", "angel.co", "wellfound.com", "crunchbase.com", "zoominfo.com",
    "rocketreach.co", "apollo.io", "signalhire.com", "contactout.com", "lusha.com", "twitter.com", "x.com",
    "facebook.com", "instagram.com", "youtube.com", "github.com", "medium.com", "notion.site", "google.com",
    "docs.google.com", "forms.gle", "typeform.com", "calendly.com", "bit.ly", "t.co", "wikipedia.org",
    "builtin.com", "otta.com", "welcometothejungle.com", "simplyhired.com", "ziprecruiter.com", "monster.com",
    "dice.com", "jooble.org", "talent.com", "adzuna.com", "careerbuilder.com",
)
FREE_MAIL = (
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com",
    "proton.me", "protonmail.com", "aol.com", "gmx.com", "gmx.de", "yandex.com", "zoho.com", "mail.com",
)
_STOP = {"inc", "llc", "ltd", "limited", "gmbh", "corp", "corporation", "co", "company", "plc", "sa", "ag", "bv",
         "the", "group", "technologies", "technology", "tech", "labs", "lab", "software", "solutions", "systems",
         "studio", "studios", "global", "hq", "io", "ai", "app", "and"}
_URL = re.compile(r"https?://[^\s<>\"')\]]+", re.I)
_EMAIL_DOMAIN = re.compile(r"[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})")


def host_of(url: Optional[str]) -> Optional[str]:
    try:
        host = (urlsplit((url or "").strip()).hostname or "").lower()
    except ValueError:
        return None
    return host.removeprefix("www.") or None


def registrable(host: str) -> str:
    """example.co.uk / jobs.example.com -> example.co.uk / example.com (good enough for company sites)."""
    parts = host.split(".")
    if len(parts) >= 3 and parts[-2] in ("co", "com", "org", "net", "ac", "gov") and len(parts[-1]) == 2:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


def is_employer_candidate(host: Optional[str]) -> bool:
    if not host or "." not in host:
        return False
    return not any(host == bad or host.endswith(f".{bad}") for bad in (*NOT_EMPLOYER, *FREE_MAIL))


def name_tokens(company: str) -> List[str]:
    """Distinctive words of a company name ("XYZ Technologies, Inc." -> ["xyz"])."""
    words = re.findall(r"[a-z0-9]+", (company or "").lower())
    tokens = [w for w in words if w not in _STOP and len(w) >= 3]
    return tokens or [w for w in words if len(w) >= 2][:1]


def host_matches_company(host: str, company: str) -> bool:
    """The registrable domain carries the company's name ("stripe.com" for Stripe, "xyztech.io" for XYZ Tech)."""
    base = registrable(host).split(".")[0]
    tokens = name_tokens(company)
    if not tokens:
        return False
    joined = "".join(tokens)
    return base == joined or base.startswith(tokens[0]) or joined.startswith(base) and len(base) >= 4


def website_from(company: str, urls: Iterable[Optional[str]], text: str = "") -> Optional[str]:
    """The company's site from a listing's own URLs, the links in its text, and email domains it prints.
    Only a host carrying the company's name qualifies. Returns "https://domain" or None."""
    hosts: List[str] = []
    for url in urls:
        hosts.append(host_of(url) or "")
    hosts.extend(host_of(u) or "" for u in _URL.findall(text or ""))
    hosts.extend(m.lower() for m in _EMAIL_DOMAIN.findall(text or ""))
    for host in hosts:
        if is_employer_candidate(host) and host_matches_company(host, company):
            return f"https://{registrable(host)}"
    return None
