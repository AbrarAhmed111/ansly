"""
Apply Agent step schemas.

The extension sends a compact, indexed snapshot of the page's interactive
elements; the agent answers with the next actions to perform on that snapshot.
"""

from typing import List, Literal, Optional
from uuid import UUID

from pydantic import Field

from src.app.schemas.application import ApplicationMode, CamelModel

AgentActionType = Literal[
    "click", "fill", "select", "check", "upload_resume", "scroll", "wait",
    "navigate", "submit", "ask_user", "done",
]
AgentPhase = Literal["finding_application", "filling", "reviewing", "submitting", "complete", "blocked"]
AgentOutcome = Literal["submitted", "already_applied", "cannot_apply"]


class AgentJob(CamelModel):
    title: str = Field(default="", max_length=300)
    company: str = Field(default="", max_length=300)
    url: str = Field(default="", max_length=2000)
    description: str = Field(default="", max_length=8000)


class AgentResume(CamelModel):
    name: str = Field(max_length=300)
    file_name: str = Field(max_length=300)


class AgentHistoryItem(CamelModel):
    step: int = Field(ge=0, le=1000)
    url: str = Field(default="", max_length=2000)
    status: str = Field(default="", max_length=500)
    actions: List[str] = Field(default_factory=list, max_length=20)
    results: List[str] = Field(default_factory=list, max_length=20)


class AgentStepRequest(CamelModel):
    run_id: Optional[UUID] = None
    step: int = Field(default=0, ge=0, le=1000)
    job: AgentJob
    page_url: str = Field(max_length=4000)
    page_title: str = Field(default="", max_length=500)
    snapshot: str = Field(max_length=80_000)
    element_count: int = Field(ge=0, le=2000)
    history: List[AgentHistoryItem] = Field(default_factory=list, max_length=40)
    mode: ApplicationMode = "normal"
    submit_allowed: bool = False
    resume: Optional[AgentResume] = None
    user_notes: List[str] = Field(default_factory=list, max_length=20)


class AgentAction(CamelModel):
    type: AgentActionType
    index: Optional[int] = None
    value: Optional[str] = Field(default=None, max_length=10_000)
    checked: Optional[bool] = None
    url: Optional[str] = Field(default=None, max_length=4000)
    direction: Optional[Literal["up", "down"]] = None
    seconds: Optional[float] = None
    question: Optional[str] = Field(default=None, max_length=1000)
    outcome: Optional[AgentOutcome] = None
    reason: str = Field(default="", max_length=500)


class AgentStepResponse(CamelModel):
    thought: str = ""
    status: str = ""
    phase: AgentPhase = "filling"
    actions: List[AgentAction] = Field(default_factory=list)
