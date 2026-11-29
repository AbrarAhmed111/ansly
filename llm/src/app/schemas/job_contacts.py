"""Find Direct Contact API schemas. Keep in sync with packages/types/src/job-discovery.ts."""

from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field


class StartContactsIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    refresh: bool = False


class ContactActionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    contact_key: str = Field(min_length=1, max_length=300)
    contact: Dict[str, Any] = Field(default_factory=dict)
    saved: Optional[bool] = None
    verified: Optional[bool] = None


class ContactSourceOut(BaseModel):
    url: str
    kind: Literal["job_listing", "official_site", "linkedin_profile", "linkedin_post", "web"]
    excerpt: str = ""
    query: Optional[str] = None


class ContactOut(BaseModel):
    key: str
    name: Optional[str] = None
    role: Optional[str] = None
    email: Optional[str] = None
    email_status: Literal["official_site", "public_listing", "none"]
    linkedin_url: Optional[str] = None
    contact_type: Literal["direct_recruiter", "hiring_manager", "talent_hr", "careers_email", "founder",
                          "general_contact"]
    confidence: Literal["high", "medium", "low"]
    reason: str
    relevant_to_role: bool = False
    flags: List[str] = Field(default_factory=list)
    sources: List[ContactSourceOut] = Field(default_factory=list)
    saved: bool = False
    verified_by_user: bool = False


class ContactsOut(BaseModel):
    status: Literal["none", "running", "completed", "partial", "failed"]
    contacts: List[ContactOut]
    website: Optional[str] = None
    searched_at: Optional[str] = None
    search_enabled: bool
    queries_used: int = 0
    pages_read: int = 0
    errors: List[str] = Field(default_factory=list)
