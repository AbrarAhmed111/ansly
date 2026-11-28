"""
Deterministic fit score between a posting and the user's own profile.

The score is explainable: it names the stack terms that match, the stack terms the posting asks for that the profile
does not show, and whether the title is one of the user's target roles. It never invents a skill, and a missing
preferred skill lowers the rank without excluding the posting.
"""

import re
from dataclasses import dataclass, field
from typing import Iterable, List, Optional, Set

# Canonical stack terms. Postings and profiles are both reduced to these before comparison.
TECH_TERMS = [
    "python", "javascript", "typescript", "java", "rust", "c++", "c#", "ruby", "php", "kotlin", "swift",
    "scala", "react", "next.js", "vue", "angular", "svelte", "node.js", "express", "django", "flask", "fastapi",
    "spring", "rails", ".net", "postgresql", "mysql", "mongodb", "redis", "kafka", "elasticsearch", "snowflake",
    "bigquery", "aws", "gcp", "azure", "kubernetes", "docker", "terraform", "graphql", "tailwind",
    "supabase", "firebase", "llm", "langchain", "pytorch", "tensorflow", "sql", "linux", "git", "ios", "android",
    "react native", "flutter", "playwright", "selenium", "jest", "pytest", "celery", "ci/cd", "machine learning",
    "html", "css", "figma", "vercel", "sveltekit", "nestjs", "prisma", "dynamodb", "rabbitmq", "airflow", "spark",
]

ALIASES = {
    "js": "javascript", "ts": "typescript", "node": "node.js", "nodejs": "node.js", "node js": "node.js",
    "nextjs": "next.js", "next js": "next.js", "postgres": "postgresql", "golang": "go", "k8s": "kubernetes",
    "reactjs": "react", "react.js": "react", "vuejs": "vue", "vue.js": "vue", "amazon web services": "aws",
    "google cloud": "gcp", "google cloud platform": "gcp", "ml": "machine learning", "dotnet": ".net",
    "c sharp": "c#", "cpp": "c++", "tailwindcss": "tailwind", "tailwind css": "tailwind", "cicd": "ci/cd",
    "ci cd": "ci/cd", "llms": "llm", "large language models": "llm",
}


def canonical_term(value: str) -> str:
    key = " ".join(value.strip().lower().split())
    return ALIASES.get(key, key)


def _term_pattern(term: str) -> re.Pattern:
    return re.compile(r"(?<![\w+#.])" + re.escape(term) + r"(?![\w+#])", re.I)


_PATTERNS = {term: _term_pattern(term) for term in TECH_TERMS}


def stack_terms_in(text: str) -> Set[str]:
    return {term for term, pattern in _PATTERNS.items() if pattern.search(text or "")}


def profile_terms(skills: Iterable[str], technologies: Iterable[str]) -> Set[str]:
    terms = set()
    for value in [*skills, *technologies]:
        term = canonical_term(str(value or ""))
        if term:
            terms.add(term)
    return terms


_STOPWORDS = {"and", "or", "the", "of", "for", "a", "an", "in", "to", "with", "senior", "junior", "lead", "staff",
              "principal", "remote", "engineer", "developer", "role", "position"}


def _role_tokens(value: str) -> Set[str]:
    return {t for t in re.findall(r"[a-z][a-z+#.]{1,}", value.lower()) if t not in _STOPWORDS}


@dataclass
class FitScore:
    score: int
    category: str
    matched_skills: List[str] = field(default_factory=list)
    missing_skills: List[str] = field(default_factory=list)
    title_matches_target: bool = False
    reason: str = ""


def score_posting(title: str, description: str, profile: Set[str], target_roles: Iterable[str],
                  include_keywords: Iterable[str] = (), terms: Optional[Iterable[str]] = None) -> FitScore:
    """0-100. 60 points: stack overlap. 25 points: title against target roles. 15 points: include keywords.
    `terms` are the posting's stack terms computed when it was stored; without them they are read from the text."""
    posting_terms = set(terms) if terms is not None else stack_terms_in(f"{title}\n{description}")
    matched = sorted(posting_terms & profile)
    missing = sorted(posting_terms - profile)

    if posting_terms:
        stack_points = 60.0 * len(matched) / len(posting_terms)
    else:
        stack_points = 30.0 if profile else 0.0

    roles = [r for r in target_roles if r and r.strip()]
    title_tokens = _role_tokens(title)
    title_matches = False
    role_points = 0.0
    if roles:
        best = 0.0
        for role in roles:
            role_set = _role_tokens(role)
            if not role_set:
                continue
            overlap = len(role_set & title_tokens) / len(role_set)
            best = max(best, overlap)
            if overlap >= 0.99 or (overlap >= 0.5 and len(role_set) <= 2):
                title_matches = True
        role_points = 25.0 * best
    else:
        role_points = 12.5

    keywords = [k.strip().lower() for k in include_keywords if k and k.strip()]
    haystack = f"{title}\n{description}".lower()
    hits = sum(1 for k in keywords if k in haystack)
    keyword_points = 15.0 * (hits / len(keywords)) if keywords else 7.5

    total = int(round(min(100.0, stack_points + role_points + keyword_points)))
    if total >= 70:
        category = "strong_match"
    elif total >= 45:
        category = "partial_match"
    elif total > 0:
        category = "weak_match"
    else:
        category = "no_match"

    parts = []
    if posting_terms:
        parts.append(f"Shares {len(matched)} of {len(posting_terms)} stack terms in the posting"
                     + (f" ({', '.join(matched[:5])})." if matched else "."))
    else:
        parts.append("The posting names no stack terms Ansly can compare.")
    if roles:
        parts.append("Title matches one of your target roles." if title_matches
                     else "Title is not one of your target roles.")
    if keywords:
        parts.append(f"{hits} of {len(keywords)} include keywords found.")

    return FitScore(
        score=total,
        category=category,
        matched_skills=matched[:12],
        missing_skills=missing[:8],
        title_matches_target=title_matches,
        reason=" ".join(parts),
    )
