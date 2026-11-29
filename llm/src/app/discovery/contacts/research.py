"""
The research pipeline for one company (and one role there):

1. the job listing's own addresses;
2. targeted web searches (company-level once per company, role-level once per role);
3. the company's own careers/contact/team pages, including any found by the searches;
4. merge, score, rank.

Company-level research is cached and reused for every role at that company; a new role adds only its two
role-level searches. No step asks an LLM to invent, guess or "validate" a contact.
"""

import asyncio
import logging
import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional

import httpx

from src.app.discovery.contacts import evidence
from src.app.discovery.contacts.domain import (
    host_matches_company,
    host_of,
    is_employer_candidate,
    registrable,
    website_from,
)
from src.app.discovery.contacts.search import SearchError, SearchProvider, SearchResult
from src.app.discovery.contacts.site import read_company_site

logger = logging.getLogger("ContactResearch")

SEARCH_CONCURRENCY = 4


def company_key(company: str) -> str:
    return "company:" + re.sub(r"[^a-z0-9]+", " ", company.lower()).strip()[:300]


def role_key(company: str, job_title: str) -> str:
    core = re.sub(r"\(.*?\)|\s[-|]\s.*$", " ", job_title.lower())
    return f"role:{company_key(company)[8:]}|" + re.sub(r"[^a-z0-9+#]+", " ", core).strip()[:80]


def company_queries(company: str, small_company: bool) -> List[str]:
    q = f'"{company}"'
    queries = [
        f"{q} careers email",
        f"{q} recruitment OR recruiting email contact",
        f'{q} HR OR "talent acquisition" email',
        f'site:linkedin.com/in {q} recruiter OR "talent acquisition" OR "HR"',
        f"site:linkedin.com/posts {q} hiring email",
    ]
    if small_company:
        queries.append(f"site:linkedin.com/in {q} founder OR CEO OR CTO")
    else:
        queries.append(f'site:linkedin.com/in {q} "engineering manager" OR "head of engineering" OR "hiring manager"')
    return queries


def role_queries(company: str, job_title: str) -> List[str]:
    q, t = f'"{company}"', f'"{job_title[:80]}"'
    return [f"{q} {t} hiring email OR apply", f"site:linkedin.com/posts {q} {t}"]


@dataclass
class ResearchOutput:
    contacts: List[evidence.Contact] = field(default_factory=list)
    sources: List[Dict[str, str]] = field(default_factory=list)
    website: Optional[str] = None
    queries_used: int = 0
    pages_read: int = 0
    errors: List[str] = field(default_factory=list)


async def _search_all(provider: SearchProvider, client: httpx.AsyncClient, queries: List[str],
                      out: ResearchOutput) -> List[SearchResult]:
    gate = asyncio.Semaphore(SEARCH_CONCURRENCY)
    results: List[SearchResult] = []

    async def one(query: str) -> None:
        async with gate:
            try:
                found = await provider.search(client, query)
            except SearchError as e:
                out.errors.append(e.code)
                return
            out.queries_used += 1
            results.extend(found)
            out.sources.append({"kind": "search", "query": query, "results": str(len(found))})

    await asyncio.gather(*(one(q) for q in queries))
    return results


def website_from_results(company: str, results: List[SearchResult]) -> Optional[str]:
    for result in results:
        host = host_of(result.url)
        if host and is_employer_candidate(host) and host_matches_company(host, company):
            return f"https://{registrable(host)}"
    return None


async def research_company(company: str, website: Optional[str], small_company: bool, job_title: str,
                           provider: Optional[SearchProvider], client: httpx.AsyncClient) -> ResearchOutput:
    out = ResearchOutput(website=website)
    results: List[SearchResult] = []
    if provider:
        results = await _search_all(provider, client, company_queries(company, small_company), out)
        out.website = out.website or website_from_results(company, results)
    for result in results:
        out.contacts.extend(evidence.from_search_result(result, company, out.website, job_title))
    if out.website:
        same_site = [r.url for r in results if host_of(r.url) and registrable(host_of(r.url)) ==
                     registrable(host_of(out.website) or "")]
        try:
            pages = await read_company_site(client, out.website, same_site[:4])
        except httpx.HTTPError:
            pages = []
            out.errors.append("site_unreachable")
        out.pages_read = len(pages)
        for page in pages:
            out.sources.append({"kind": "official_site", "url": page.url})
            out.contacts.extend(evidence.from_official_page(page.url, page.text, page.mailtos, company,
                                                            out.website, job_title))
    return out


async def research_role(company: str, job_title: str, description: str, listing_url: str, website: Optional[str],
                        provider: Optional[SearchProvider], client: httpx.AsyncClient) -> ResearchOutput:
    out = ResearchOutput(website=website or website_from(company, [listing_url], description))
    out.contacts.extend(evidence.from_listing(description, listing_url, company, out.website))
    if provider:
        results = await _search_all(provider, client, role_queries(company, job_title), out)
        out.website = out.website or website_from_results(company, results)
        for result in results:
            out.contacts.extend(evidence.from_search_result(result, company, out.website, job_title))
    return out


def contact_from_dict(data: Dict[str, object]) -> evidence.Contact:
    return evidence.Contact(
        contact_type=str(data.get("contact_type") or "general_contact"),
        confidence=str(data.get("confidence") or "low"),
        name=data.get("name"), role=data.get("role"), email=data.get("email"),
        email_status=str(data.get("email_status") or "none"), linkedin_url=data.get("linkedin_url"),
        reason=str(data.get("reason") or ""), flags=list(data.get("flags") or []),
        title_match=bool(data.get("relevant_to_role")),
        sources=[evidence.Source(url=str(s.get("url") or ""), kind=str(s.get("kind") or "web"),
                                 excerpt=str(s.get("excerpt") or ""), query=s.get("query"))
                 for s in (data.get("sources") or []) if isinstance(s, dict)],
    )


def combine(company_contacts: List[Dict[str, object]], role_contacts: List[Dict[str, object]], job_title: str,
            small_company: bool) -> List[Dict[str, object]]:
    """Company-level and role-level findings for one job, merged and ranked for that job's title."""
    contacts = [contact_from_dict(c) for c in [*role_contacts, *company_contacts]]
    for contact in contacts:
        about_role = contact.title_match or any(evidence.mentions_role(s.excerpt, job_title) for s in contact.sources)
        contact.title_match = about_role
        if about_role and contact.contact_type == "talent_hr" and contact.name:
            contact.contact_type = "direct_recruiter"
    return [evidence.as_dict(c) for c in evidence.rank(evidence.merge(contacts), small_company)]
