"""
Contacts from evidence: the job listing, the company's own pages, and search results.

Deterministic rules only. Every contact carries the sources it came from. An email address is kept only when it is
printed somewhere (never built from a name pattern); a person found only on LinkedIn has no email.
"""

import re
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Tuple
from urllib.parse import urlsplit

from src.app.discovery.contacts.domain import FREE_MAIL, host_matches_company, host_of, name_tokens, registrable
from src.app.discovery.contacts.search import SearchResult

# Priority order from the spec: lower is better.
TYPE_PRIORITY = {
    "direct_recruiter": 1, "hiring_manager": 2, "talent_hr": 3, "careers_email": 4, "founder": 5,
    "general_contact": 6,
}
CONFIDENCE_RANK = {"high": 0, "medium": 1, "low": 2}

_EMAIL = re.compile(r"(?<![\w.+-])([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})(?![\w-])")
_RECRUIT_LOCAL = {"jobs", "job", "careers", "career", "recruiting", "recruitment", "recruiter", "recruiters",
                  "talent", "hiring", "hire", "apply", "applications", "application", "join", "joinus", "work",
                  "cv", "resume", "resumes", "people", "hr", "humanresources", "talentacquisition", "ta"}
_GENERAL_LOCAL = {"info", "contact", "hello", "hi", "team", "office", "inquiries", "enquiries", "admin", "general"}
_SKIP_LOCAL = {"press", "media", "sales", "support", "help", "privacy", "legal", "abuse", "security", "billing",
               "noreply", "no-reply", "donotreply", "marketing", "partners", "partnerships", "investors", "ir",
               "dpo", "gdpr", "accounts", "invoices", "webmaster", "postmaster", "compliance", "feedback", "orders"}
_RECRUIT_CONTEXT = re.compile(r"\b(recruit\w*|talent|hiring|hire|careers?|jobs?|apply|application|resume|cv|"
                              r"vacanc\w*|position|opening|join (us|our team)|human resources|\bhr\b|people team)\b",
                              re.I)
_ROLE_RULES: List[Tuple[str, re.Pattern]] = [
    ("talent_hr", re.compile(r"\b(recruit\w*|talent acquisition|talent partner|sourcer|sourcing|technical recruiter|"
                             r"head of talent|talent lead|people partner|hr\b|human resources|hrbp|people operations|"
                             r"people & culture|people and culture|head of people|chief people)", re.I)),
    ("founder", re.compile(r"\b(co-?founder|founder|ceo|chief executive)\b", re.I)),
    ("hiring_manager", re.compile(r"\b(engineering manager|head of engineering|vp,? engineering|vp of engineering|"
                                  r"director of engineering|cto|chief technology officer|hiring manager|"
                                  r"head of product|product director|head of design|tech lead|team lead|"
                                  r"head of data|director of data|head of (marketing|sales|growth|operations))\b", re.I)),
]
_FORMER = re.compile(r"\b(former|formerly|ex-|previously|past:|alumni|alumnus)\b", re.I)
_LINKEDIN_TITLE = re.compile(r"^\s*(?P<name>[^|\-–—:]{3,60}?)\s*[-–—|]\s*(?P<rest>.+?)\s*(\|\s*LinkedIn.*)?$", re.I)
_POST_AUTHOR = re.compile(r"^\s*(?P<name>[^|:]{3,60}?)(?:'s Post| on LinkedIn| posted on the topic| \| )", re.I)


@dataclass
class Source:
    url: str
    kind: str  # job_listing | official_site | linkedin_profile | linkedin_post | web
    excerpt: str
    query: Optional[str] = None

    def as_dict(self) -> Dict[str, Optional[str]]:
        return {"url": self.url, "kind": self.kind, "excerpt": self.excerpt[:300], "query": self.query}


@dataclass
class Contact:
    contact_type: str
    confidence: str
    name: Optional[str] = None
    role: Optional[str] = None
    email: Optional[str] = None
    # official_site: printed on the company's own site; public_listing: printed in a job ad or public post;
    # none: no email found. Ansly never infers an address, so there is no "inferred" state to show.
    email_status: str = "none"
    linkedin_url: Optional[str] = None
    reason: str = ""
    sources: List[Source] = field(default_factory=list)
    flags: List[str] = field(default_factory=list)
    title_match: bool = False

    @property
    def key(self) -> str:
        if self.email:
            return f"email:{self.email.lower()}"
        if self.linkedin_url:
            return f"linkedin:{normalize_linkedin(self.linkedin_url)}"
        return f"name:{(self.name or '').lower()}|{self.role or ''}"


def normalize_linkedin(url: str) -> str:
    parts = urlsplit(url)
    path = re.sub(r"/+$", "", parts.path)
    return f"linkedin.com{path}".lower()


def _excerpt(text: str, start: int, end: int, pad: int = 140) -> str:
    return " ".join(text[max(0, start - pad):min(len(text), end + pad)].split())


def deobfuscate(text: str) -> str:
    """"jobs [at] xyz [dot] com" and "jobs(at)xyz.com" forms that people use to dodge spam bots."""
    text = re.sub(r"\s*[\[(\{]\s*at\s*[\])\}]\s*", "@", text, flags=re.I)
    return re.sub(r"\s*[\[(\{]\s*dot\s*[\])\}]\s*", ".", text, flags=re.I)


def email_kind(email: str, company: str, domain: Optional[str]) -> Optional[str]:
    """careers_email / general_contact / person, or None when the address is not a hiring route."""
    local, _, host = email.lower().partition("@")
    if local in _SKIP_LOCAL or any(local.startswith(s) for s in ("noreply", "no-reply")):
        return None
    tokens = set(re.split(r"[._+-]", local))
    if tokens & _RECRUIT_LOCAL:
        return "careers_email"
    if local in _GENERAL_LOCAL or tokens & _GENERAL_LOCAL:
        return "general_contact"
    return "person"


def on_company_domain(email: str, company: str, domain: Optional[str]) -> bool:
    host = email.lower().partition("@")[2]
    site = host_of(domain) if domain and "://" in domain else domain
    if site:
        return registrable(host) == registrable(site)
    return host not in FREE_MAIL and host_matches_company(host, company)


def emails_in(text: str) -> List[Tuple[str, str]]:
    """(email, surrounding text) pairs."""
    text = deobfuscate(text or "")
    found = []
    for match in _EMAIL.finditer(text):
        email = match.group(1).strip(".").lower()
        if email.endswith((".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp")):
            continue
        found.append((email, _excerpt(text, match.start(), match.end())))
    return found


_NOT_HIRING_CONTEXT = re.compile(r"\b(billing|invoices?|sales|press|media|support|privacy|legal|security|"
                                 r"partnerships?|investors?|accounts?|abuse)\b", re.I)


def near(text: str, email: str, before: int = 80, after: int = 30) -> str:
    """The few words right around an address: what labels it ("Recruiter: ...", "Billing: ...")."""
    flat = deobfuscate(text or "")
    index = flat.lower().find(email.lower())
    if index < 0:
        return ""
    return flat[max(0, index - before):index + len(email) + after]


def hiring_person(text: str, email: str) -> bool:
    """A staff address counts only when the words right next to it are about hiring, not billing or sales."""
    context = near(text, email)
    label = context[-(len(email) + 60):] if context else ""
    return bool(_RECRUIT_CONTEXT.search(context)) and not _NOT_HIRING_CONTEXT.search(label)


def classify_role(text: str) -> Optional[str]:
    for kind, pattern in _ROLE_RULES:
        if pattern.search(text or ""):
            return kind
    return None


def _title_words(job_title: str) -> List[str]:
    stop = {"senior", "junior", "staff", "lead", "principal", "remote", "the", "and", "for", "with", "sr", "jr", "ii",
            "iii", "of", "to", "in", "a"}
    return [w for w in re.findall(r"[a-z][a-z+#.]{1,}", (job_title or "").lower()) if w not in stop]


def mentions_role(text: str, job_title: str) -> bool:
    words = _title_words(job_title)
    if not words:
        return False
    low = (text or "").lower()
    hits = sum(1 for w in words if w in low)
    return hits >= max(1, min(2, len(words)))


# --- Extraction ---------------------------------------------------------------------------------------------------


def from_listing(description: str, listing_url: str, company: str, domain: Optional[str]) -> List[Contact]:
    """Addresses the job ad itself prints: the most direct route there is."""
    contacts = []
    for email, context in emails_in(description):
        kind = email_kind(email, company, domain)
        if kind is None:
            continue
        contacts.append(Contact(
            contact_type="careers_email" if kind != "general_contact" else "general_contact",
            confidence="high", email=email, email_status="public_listing", title_match=True,
            reason="Printed in this job's listing as a way to apply or ask about the role.",
            sources=[Source(listing_url, "job_listing", context)],
        ))
    return contacts


def from_official_page(url: str, text: str, mailtos: Iterable[str], company: str, domain: Optional[str],
                       job_title: str) -> List[Contact]:
    contacts = []
    seen = set()
    candidates = emails_in(text) + [(m.lower(), "mailto link") for m in mailtos if "@" in m]
    for email, context in candidates:
        email = email.split("?")[0]
        if email in seen or not on_company_domain(email, company, domain):
            continue
        seen.add(email)
        kind = email_kind(email, company, domain)
        if kind is None:
            continue
        if kind == "person":
            if not hiring_person(text, email):
                continue  # a staff address with no hiring context is not a recruitment route
            kind = "talent_hr"
        page = urlsplit(url).path or "/"
        contacts.append(Contact(
            contact_type=kind, confidence="high", email=email, email_status="official_site",
            title_match=mentions_role(context, job_title),
            reason=f"Published on the company's own site ({page}) "
                   + ("as a hiring contact." if kind != "general_contact" else "as its general contact address."),
            sources=[Source(url, "official_site", context)],
        ))
    return contacts


def from_search_result(result: SearchResult, company: str, domain: Optional[str], job_title: str) -> List[Contact]:
    host = host_of(result.url) or ""
    text = f"{result.title}\n{result.snippet}"
    company_named = any(t in text.lower() for t in name_tokens(company))
    if not company_named:
        return []
    if host.endswith("linkedin.com") and "/in/" in result.url:
        return _linkedin_profile(result, company, domain, job_title)
    if host.endswith("linkedin.com") and ("/posts/" in result.url or "/feed/update" in result.url
                                          or "/pulse/" in result.url):
        return _linkedin_post(result, company, domain, job_title)
    contacts = []
    site = host_of(domain) if domain and "://" in domain else domain
    official = bool(site) and registrable(host) == registrable(site or "")
    for email, context in emails_in(result.snippet):
        kind = email_kind(email, company, domain)
        company_mail = on_company_domain(email, company, domain)
        if kind is None or not company_mail:
            continue  # a third-party or personal address in a random page is not evidence for this company
        if kind == "person":
            if not hiring_person(result.snippet, email):
                continue
            kind = "talent_hr"
        contacts.append(Contact(
            contact_type=kind, confidence="high" if official else "medium", email=email,
            email_status="official_site" if official else "public_listing",
            title_match=mentions_role(text, job_title),
            reason=("Published on the company's own site." if official else
                    f"Listed on {host} next to {company}'s hiring information."),
            sources=[Source(result.url, "official_site" if official else "web", context, result.query)],
        ))
    return contacts


def _linkedin_profile(result: SearchResult, company: str, domain: Optional[str], job_title: str) -> List[Contact]:
    title = re.sub(r"\s*\|\s*LinkedIn.*$", "", result.title, flags=re.I)
    match = _LINKEDIN_TITLE.match(title)
    if not match:
        return []
    name = match.group("name").strip(" -–—")
    headline = match.group("rest").strip()
    blob = f"{headline} {result.snippet}"
    kind = classify_role(headline) or classify_role(result.snippet)
    if kind is None or len(name.split()) > 5 or any(ch.isdigit() for ch in name):
        return []
    in_headline = any(t in headline.lower() for t in name_tokens(company))
    former = bool(_FORMER.search(blob)) and not in_headline
    direct = kind == "talent_hr" and mentions_role(result.snippet, job_title)
    contact_type = "direct_recruiter" if direct else kind
    confidence = "medium" if in_headline else "low"
    if former:
        confidence = "low"
    emails = [(e, c) for e, c in emails_in(result.snippet) if on_company_domain(e, company, domain)]
    contact = Contact(
        contact_type=contact_type, confidence=confidence, name=name, role=headline[:200],
        linkedin_url=result.url.split("?")[0], title_match=direct or mentions_role(blob, job_title),
        reason=(f"{headline[:120]} — public LinkedIn profile." if in_headline else
                f"Public LinkedIn profile that mentions {company}; current role not confirmed."),
        sources=[Source(result.url, "linkedin_profile", f"{result.title} — {result.snippet}", result.query)],
        flags=["possibly_former"] if former else [],
    )
    if emails:
        contact.email, contact.email_status = emails[0][0], "public_listing"
    return [contact]


def _linkedin_post(result: SearchResult, company: str, domain: Optional[str], job_title: str) -> List[Contact]:
    """A public hiring post. Valuable when it names the role and prints an address to send applications to."""
    text = f"{result.title}\n{result.snippet}"
    if not _RECRUIT_CONTEXT.search(text):
        return []
    author_match = _POST_AUTHOR.match(result.title)
    author = author_match.group("name").strip() if author_match else None
    about_role = mentions_role(text, job_title)
    contacts = []
    for email, context in emails_in(result.snippet):
        kind = email_kind(email, company, domain)
        if kind is None:
            continue
        company_mail = on_company_domain(email, company, domain)
        free = email.partition("@")[2] in FREE_MAIL
        if not company_mail and not (free and author):
            continue  # an address on some other company's domain is not this company's route
        contacts.append(Contact(
            contact_type="direct_recruiter" if about_role else ("careers_email" if kind == "careers_email" else "talent_hr"),
            confidence="high" if company_mail and author else "medium",
            name=author if kind == "person" or free else None,
            email=email, email_status="public_listing", title_match=about_role,
            reason=(f"Shared in a public LinkedIn hiring post{f' by {author}' if author else ''}"
                    + (" about this role." if about_role else " for open roles at the company.")
                    + ("" if company_mail else " Personal address, not on the company's domain.")),
            sources=[Source(result.url, "linkedin_post", context, result.query)],
        ))
    if not contacts and author and about_role:
        contacts.append(Contact(
            contact_type="direct_recruiter", confidence="medium", name=author,
            linkedin_url=result.url.split("?")[0], title_match=True,
            reason="Posted publicly on LinkedIn about hiring for this role; no email in the post.",
            sources=[Source(result.url, "linkedin_post", text, result.query)],
        ))
    return contacts


# --- Merge and rank -----------------------------------------------------------------------------------------------


def _bump(confidence: str) -> str:
    return {"low": "medium", "medium": "high"}.get(confidence, confidence)


def merge(contacts: Iterable[Contact]) -> List[Contact]:
    """One entry per person or address. Sources are combined; the strongest type and confidence win, and an
    address confirmed by two independent sites gains one confidence level."""
    merged: Dict[str, Contact] = {}
    by_name: Dict[str, str] = {}
    for contact in contacts:
        key = contact.key
        name_key = (contact.name or "").lower().strip()
        if key not in merged and name_key and name_key in by_name:
            key = by_name[name_key]  # same person found once by profile and once by email
        if key not in merged:
            merged[key] = contact
            if name_key:
                by_name[name_key] = key
            continue
        base = merged[key]
        base.sources.extend(s for s in contact.sources if s.url not in {x.url for x in base.sources})
        if TYPE_PRIORITY[contact.contact_type] < TYPE_PRIORITY[base.contact_type]:
            base.contact_type = contact.contact_type
        if CONFIDENCE_RANK[contact.confidence] < CONFIDENCE_RANK[base.confidence]:
            base.confidence = contact.confidence
        base.email = base.email or contact.email
        if contact.email_status == "official_site" or base.email_status == "none":
            base.email_status = contact.email_status if contact.email else base.email_status
        base.linkedin_url = base.linkedin_url or contact.linkedin_url
        base.name = base.name or contact.name
        base.role = base.role or contact.role
        base.title_match = base.title_match or contact.title_match
        base.flags = sorted(set(base.flags + contact.flags))
    for contact in merged.values():
        hosts = {registrable(host_of(s.url) or "") for s in contact.sources}
        if contact.email and len(hosts) >= 2 and "possibly_former" not in contact.flags:
            contact.confidence = _bump(contact.confidence)
    return list(merged.values())


def rank(contacts: List[Contact], small_company: bool) -> List[Contact]:
    """Spec order: direct recruiter, hiring manager, talent/HR, careers inbox, founder, general. At a small company
    a founder outranks the inboxes. Within a type: higher confidence, role match, then an email over none."""
    def priority(contact: Contact) -> int:
        value = TYPE_PRIORITY[contact.contact_type]
        if small_company and contact.contact_type == "founder":
            value = 2.5  # founders hire directly at startups
        return value

    return sorted(contacts, key=lambda c: (
        CONFIDENCE_RANK[c.confidence] >= 2 and priority(c) <= 3,  # a low-confidence person sinks below solid inboxes
        priority(c), CONFIDENCE_RANK[c.confidence], not c.title_match, c.email is None, c.name or c.email or "",
    ))


def as_dict(contact: Contact) -> Dict[str, object]:
    return {
        "key": contact.key, "name": contact.name, "role": contact.role, "email": contact.email,
        "email_status": contact.email_status, "linkedin_url": contact.linkedin_url,
        "contact_type": contact.contact_type, "confidence": contact.confidence, "reason": contact.reason,
        "relevant_to_role": contact.title_match, "flags": contact.flags,
        "sources": [s.as_dict() for s in contact.sources[:6]],
    }
