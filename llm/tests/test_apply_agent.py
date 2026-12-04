"""
Apply Agent step: the endpoint grounds the model in the user's profile and returns
only valid, indexed actions; nothing follows a terminal action.
"""

import copy

import pytest
from httpx import ASGITransport, AsyncClient

from src.app.api.deps import get_gateway, get_rest
from src.app.applications.agent import clean_status, parse_step
from src.app.core.auth import AuthUser, get_current_user
from src.app.main import app
from tests.fakes import SAMPLE_PROFILE, USER_ID, FakeGateway, FakeRest

SNAPSHOT = """TEXT h1 "Software Engineer - Example Co"
[0] input[text] "What" value="" @search
[1] button "Find jobs" @search
[2] button "Apply now" ★ @job-details
[3] a "Apply on company site" href="https://jobs.example.com/apply/1" @job-details"""


def _request(**overrides):
    body = {
        "step": 0,
        "job": {"title": "Software Engineer", "company": "Example Co", "url": "https://indeed.com/viewjob?jk=1",
                "description": "Build things."},
        "pageUrl": "https://pk.indeed.com/?vjk=1",
        "pageTitle": "Jobs",
        "snapshot": SNAPSHOT,
        "elementCount": 4,
        "history": [],
        "mode": "normal",
        "submitAllowed": False,
    }
    body.update(overrides)
    return body


@pytest.fixture(autouse=True)
def clear_overrides():
    yield
    app.dependency_overrides.clear()


def _client(gateway: FakeGateway, rest: FakeRest) -> AsyncClient:
    app.dependency_overrides[get_current_user] = lambda: AuthUser(id=USER_ID, email="sam@example.com", token="t")
    app.dependency_overrides[get_rest] = lambda: rest
    app.dependency_overrides[get_gateway] = lambda: gateway
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


@pytest.mark.anyio
async def test_agent_step_returns_grounded_actions():
    seen = {}

    def handler(user: str):
        seen["user"] = user
        return {
            "thought": "Job listing; click the verified apply button.",
            "status": "Opening the application",
            "phase": "finding_application",
            "actions": [
                {"type": "click", "index": 2, "reason": "Apply now"},
                {"type": "fill", "index": 0, "value": "ignored", "reason": "after terminal? no"},
                {"type": "done", "outcome": "submitted"},
                {"type": "click", "index": 3},
            ],
        }

    gateway = FakeGateway({"Ansly Apply Agent": handler})
    rest = FakeRest(copy.deepcopy(SAMPLE_PROFILE))
    async with _client(gateway, rest) as client:
        response = await client.post("/api/v1/applications/agent/step", json=_request())
    assert response.status_code == 200, response.text
    data = response.json()
    assert [a["type"] for a in data["actions"]] == ["click", "fill", "done"]
    assert data["phase"] == "finding_application"
    assert "Sam Rivera" in seen["user"]
    assert "Acme Labs" in seen["user"]
    assert "[2] button \"Apply now\"" in seen["user"]


@pytest.mark.anyio
async def test_agent_step_unavailable_maps_to_503():
    gateway = FakeGateway({})
    rest = FakeRest(copy.deepcopy(SAMPLE_PROFILE))
    async with _client(gateway, rest) as client:
        response = await client.post("/api/v1/applications/agent/step", json=_request())
    assert response.status_code == 503


def test_parse_step_drops_out_of_range_and_unknown_urls():
    step = parse_step({
        "actions": [
            {"type": "click", "index": 99},
            {"type": "fill", "index": 1},
            {"type": "teleport"},
            {"type": "navigate", "url": "https://evil.example/phish"},
            {"type": "navigate", "url": "https://jobs.example.com/apply/1"},
        ],
    }, element_count=4, snapshot=SNAPSHOT)
    assert [(a.type, a.url) for a in step.actions] == [("navigate", "https://jobs.example.com/apply/1")]


def test_parse_step_without_valid_actions_raises():
    with pytest.raises(ValueError):
        parse_step({"actions": [{"type": "click", "index": 50}]}, element_count=4)


def test_parse_step_accepts_long_navigate_url_from_snapshot():
    url = "https://jobs.example.com/embed?token=" + "a" * 400
    snapshot = f'FRAME (cross-origin) src="{url}" @main\nELEMENTS:'
    step = parse_step({"actions": [{"type": "navigate", "url": url}]}, element_count=0, snapshot=snapshot)
    assert [(a.type, a.url) for a in step.actions] == [("navigate", url)]


def test_system_prompt_never_skips_cover_letter_fields():
    from src.app.applications.agent import SYSTEM_PROMPT
    assert "NEVER optional" in SYSTEM_PROMPT
    assert "Supporting documents" in SYSTEM_PROMPT


def test_system_prompt_fills_optional_education_and_experience():
    from src.app.applications.agent import SYSTEM_PROMPT
    assert "Optional fields and sections are NOT skippable" in SYSTEM_PROMPT
    assert '"Add education"' in SYSTEM_PROMPT and '"Add experience"' in SYSTEM_PROMPT
    assert "Optional fields you cannot ground: leave them empty." not in SYSTEM_PROMPT


def test_system_prompt_replaces_a_wrong_attached_resume_and_adds_a_cover_letter():
    from src.app.applications.agent import SYSTEM_PROMPT
    assert "Indeed keeps your last upload" in SYSTEM_PROMPT
    assert "ANSLY CHECK" in SYSTEM_PROMPT
    assert "No cover letter or additional documents added" in SYSTEM_PROMPT


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("ok ok, filling the form", "Filling the form"),
        ("Alright bro, clicking Continue!", "Clicking Continue"),
        ("Okay. Now answering 3 screening questions", "Answering 3 screening questions"),
        ("Right to work: Yes", "Right to work: Yes"),
        ("Browsing jobs", "Browsing jobs"),
    ],
)
def test_status_drops_filler_and_slang(raw, expected):
    assert clean_status(raw, "fallback") == expected


def test_vague_status_is_replaced_by_what_the_actions_do():
    step = parse_step(
        {
            "status": "Thinking",
            "actions": [
                {"type": "fill", "index": 0, "value": "Sam", "reason": "Full name"},
                {"type": "fill", "index": 1, "value": "sam@example.com", "reason": "Email"},
            ],
        },
        5,
        "",
    )
    assert step.status == "Filling 2 fields: Full name, Email"
