"""Job Discovery API schemas. Keep in sync with packages/types/src/job-discovery.ts."""

from typing import Any, Dict, List, Literal, Optional
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

Strict = ConfigDict(extra="forbid")
WorkMode = Literal["remote", "hybrid", "onsite"]
VisaPreference = Literal["any", "sponsorship_offered", "no_authorization_required"]
Status = Literal["new", "saved", "clicked", "applied", "emailed", "hidden"]


class BoardNominateRequest(BaseModel):
    model_config = Strict
    url: str = Field(min_length=1, max_length=2000)
    company_name: str = Field(min_length=1, max_length=300)


class BoardOut(BaseModel):
    id: UUID
    provider: str
    source_kind: Literal["company_board", "job_feed"] = "company_board"
    board_key: str
    company_name: str
    careers_url: Optional[str] = None
    verification_status: str
    is_enabled: bool
    last_checked_at: Optional[str] = None
    last_success_at: Optional[str] = None
    last_error_code: Optional[str] = None


class DiscoveryProfileIn(BaseModel):
    model_config = Strict
    name: str = Field(default="My job search", min_length=1, max_length=100)
    target_roles: List[str] = Field(default_factory=list, max_length=20)
    include_keywords: List[str] = Field(default_factory=list, max_length=30)
    exclude_keywords: List[str] = Field(default_factory=list, max_length=30)
    work_modes: List[WorkMode] = Field(default_factory=list, max_length=3)
    regions: List[str] = Field(default_factory=list, max_length=10)
    exclude_regions: List[str] = Field(default_factory=list, max_length=10)
    include_unknown_region: bool = False
    visa_preference: VisaPreference = "any"
    auto_outreach: bool = False


class DiscoveryProfileOut(DiscoveryProfileIn):
    id: UUID
    updated_at: Optional[str] = None


class StateIn(BaseModel):
    model_config = Strict
    saved: Optional[bool] = None
    hidden: Optional[bool] = None
    notes: Optional[str] = Field(default=None, max_length=2000)


class OutreachRecordIn(BaseModel):
    model_config = Strict
    outreach_id: UUID
    status: Literal["sent", "draft", "needs_review", "failed"]


class RefreshRequest(BaseModel):
    model_config = Strict
    board_ids: List[UUID] = Field(default_factory=list, max_length=50)


class RunOut(BaseModel):
    id: UUID
    status: str
    boards_checked: int
    discovered_count: int
    updated_count: int
    expired_count: int
    duplicates_skipped: int
    errors_count: int
    started_at: str
    completed_at: Optional[str] = None
    summary: Dict[str, Any] = Field(default_factory=dict)


class ContactOut(BaseModel):
    email: str
    contact_type: Literal["recruitment", "general_company_contact"]
    verification_status: str
    discovery_method: str


class StateOut(BaseModel):
    statuses: List[str]
    saved: bool
    hidden: bool
    clicked_at: Optional[str] = None
    applied_at: Optional[str] = None
    outreach_id: Optional[str] = None
    outreach_status: Optional[str] = None
    outreach_sent_at: Optional[str] = None
    notes: Optional[str] = None


class SourceLink(BaseModel):
    provider: str
    source_name: str
    url: str


class PostingOut(BaseModel):
    id: UUID
    title: str
    company_name: str
    provider: str
    source_name: str = ""
    source_kind: Literal["company_board", "job_feed"] = "company_board"
    also_listed_on: List[SourceLink] = Field(default_factory=list)
    location: Optional[str] = None
    work_mode: str
    regions: List[str]
    visa_status: str
    employment_type: Optional[str] = None
    department: Optional[str] = None
    published_at: Optional[str] = None
    first_seen_at: str
    last_seen_at: str
    listing_status: str
    canonical_url: str
    application_url: Optional[str] = None
    snippet: Optional[str] = None
    company_website: Optional[str] = None
    contacts: List[ContactOut]
    score: int
    match_category: str
    matched_skills: List[str]
    missing_skills: List[str]
    reason: str
    state: StateOut


class PostingDetailOut(PostingOut):
    description: str


class PostingPage(BaseModel):
    total: int
    limit: int
    offset: int
    status_counts: Dict[str, int]
    items: List[PostingOut]


class ApplyOut(BaseModel):
    url: str
    clicked_at: str


class OutreachStateOut(BaseModel):
    outreach_id: str
    outreach_status: str
