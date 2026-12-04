"""
Location versions in the Role Resume Library: job location detection, role + location selection with the
default fallback, the library API (versions, default, replace, delete), and the employer-facing file name
(never the uploaded name, never a city) in downloads, email attachments and the Apply Agent.
"""

import pytest
from httpx import ASGITransport, AsyncClient

from src.app.api.deps import get_gateway, get_rest, get_storage
from src.app.core.auth import AuthUser, get_current_user
from src.app.leads.roles import MatchResult, match_resume
from src.app.main import app
from src.app.resume.library import (
    JobLocation,
    attachment_file_name,
    detect_job_location,
    group_library,
    normalize_location,
    pick_version,
    role_defaults,
)
from src.app.schemas.resume import ResumeRecord, resume_file_name
from tests.fakes import USER_ID, FakeGateway, FakeRest, FakeStorage


def row(id_, label, location=None, default=False, updated="2026-11-01", name=None, **extra):
    return {"id": id_, "user_id": USER_ID, "name": name or f"{label} - {location or 'General'}.pdf",
            "role_label": label, "role_note": None, "location": location, "role_default": default,
            "attachment_name": None, "file_path": f"{USER_ID}/library/{id_}.pdf", "file_type": "pdf",
            "archived_at": None, "parse_status": "parsed", "parsed_content": None, "parse_error": None,
            "version": 1, "is_master": False, "file_size": 10, "created_at": updated, "updated_at": updated, **extra}


SFE = [row("sfe-isb", "Senior Full Stack Engineer", "Islamabad", default=True),
       row("sfe-lhr", "Senior Full Stack Engineer", "Lahore"),
       row("sfe-khi", "Senior Full Stack Engineer", "Karachi"),
       row("sfe-rwp", "Senior Full Stack Engineer", "Rawalpindi")]
FSE = [row("fse", "Full Stack Engineer", None, default=True), row("fse-khi", "Full Stack Engineer", "Karachi")]
SSE = [row("sse-isb", "Senior Software Engineer", "Islamabad"), row("sse", "Senior Software Engineer", None, default=True)]
LIBRARY = SFE + FSE + SSE


# --------------------------------------------------------------------------- location detection


@pytest.mark.parametrize("listing, cities, mode", [
    ("Lahore", ["Lahore"], "onsite"),
    ("Lahore, Punjab, Pakistan", ["Lahore"], "onsite"),
    ("Onsite - Lahore", ["Lahore"], "onsite"),
    ("Karachi, Pakistan", ["Karachi"], "onsite"),
    ("Islamabad / Rawalpindi", ["Islamabad", "Rawalpindi"], "onsite"),
    ("Remote - Pakistan", [], "remote"),
    ("Remote - Worldwide", [], "remote"),
    ("Remote - US", [], "remote"),
    ("Hybrid - Lahore", ["Lahore"], "hybrid"),
    ("LHR (On-site)", ["Lahore"], "onsite"),
])
def test_listing_locations_are_normalized(listing, cities, mode):
    found = detect_job_location(listing)
    assert (found.cities, found.work_mode, found.source) == (cities, mode, "listing")


def test_structured_location_wins_over_the_description():
    found = detect_job_location("Karachi, Pakistan", "Location: Lahore. Join our Lahore office.")
    assert found.cities == ["Karachi"] and found.source == "listing"


def test_form_location_is_used_when_the_listing_has_none():
    found = detect_job_location(None, "Location: Lahore", form_location="Preferred office: Islamabad")
    assert found.cities == ["Islamabad"] and found.source == "form"


def test_description_lines_state_the_location_but_company_facts_do_not():
    assert detect_job_location(None, "We're headquartered in Karachi.\nLocation: Lahore (Onsite)").cities == ["Lahore"]
    assert detect_job_location(None, "Our offices in Karachi serve 200 clients.").cities == []
    assert detect_job_location(None, "Company HQ: Karachi. Great team.").cities == []
    assert detect_job_location(None, "A Lahore-based startup building fintech.").cities == []
    # A country-only listing still finds the city the description gives.
    assert detect_job_location("Pakistan", "Job location: Rawalpindi").cities == ["Rawalpindi"]
    assert detect_job_location("Hybrid", "Work location: Islamabad").work_mode == "hybrid"


def test_missing_location():
    found = detect_job_location(None, "We build fintech products with React and Node.js.")
    assert found.cities == [] and found.work_mode == "unknown" and found.label is None


def test_user_entered_locations_are_normalized():
    assert normalize_location("lahore") == "Lahore"
    assert normalize_location(" Lahore, Punjab ") == "Lahore"
    assert normalize_location("pindi") == "Rawalpindi"
    assert normalize_location("remote") == "Remote"
    assert normalize_location("Kuala Lumpur") == "Kuala Lumpur"  # any city works, not only known ones
    assert normalize_location("  ") is None


# --------------------------------------------------------------------------- picking the version


def test_roles_group_versions_and_matching_sees_one_row_per_role():
    groups = group_library(LIBRARY)
    assert [g.label for g in groups] == ["Senior Full Stack Engineer", "Full Stack Engineer", "Senior Software Engineer"]
    assert [r["id"] for r in role_defaults(LIBRARY)] == ["sfe-isb", "fse", "sse"]


def pick(role_id, listing=None, description=None, rows=LIBRARY):
    choice = pick_version(rows, role_id, detect_job_location(listing, description))
    return choice.row["id"], choice.matched_location


def test_exact_role_and_location_match():
    assert pick("sfe-isb", "Lahore, Pakistan") == ("sfe-lhr", "Lahore")
    assert pick("sfe-isb", "Hybrid - Karachi") == ("sfe-khi", "Karachi")
    assert pick("sse", "Islamabad, Pakistan") == ("sse-isb", "Islamabad")


def test_missing_city_version_uses_the_roles_default_never_another_city():
    assert pick("sfe-isb", "Multan, Pakistan") == ("sfe-isb", None)
    assert pick("fse", "Lahore") == ("fse", None)  # only a Karachi version: not used for Lahore


def test_no_location_remote_and_unknown_use_the_default():
    assert pick("sfe-isb") == ("sfe-isb", None)
    assert pick("sfe-isb", "Remote - Pakistan") == ("sfe-isb", None)
    assert pick("sfe-isb", None, "We build things.") == ("sfe-isb", None)


def test_remote_version_is_used_for_remote_jobs_when_the_user_added_one():
    rows = FSE + [row("fse-remote", "Full Stack Engineer", "Remote")]
    assert pick("fse", "Remote - Worldwide", rows=rows) == ("fse-remote", "Remote")
    assert pick("fse", "Lahore", rows=rows) == ("fse", None)


def test_multiple_cities_take_the_first_listed_city_with_a_version():
    assert pick("sfe-isb", "Islamabad / Rawalpindi") == ("sfe-isb", "Islamabad")
    assert pick("sfe-isb", "Rawalpindi / Islamabad") == ("sfe-rwp", "Rawalpindi")
    assert pick("fse", "Lahore / Karachi") == ("fse-khi", "Karachi")


def test_existing_rows_without_versions_keep_working():
    """Rows saved before location versions: no location, no default flag. Each is its own role and its default."""
    legacy = [{k: v for k, v in row("be", "Backend Engineer").items() if k not in ("location", "role_default")},
              {k: v for k, v in row("fe", "Frontend Developer").items() if k not in ("location", "role_default")}]
    assert [r["id"] for r in role_defaults(legacy)] == ["be", "fe"]
    assert pick("be", "Lahore", rows=legacy) == ("be", None)
    assert ResumeRecord.from_row(legacy[0]).role_default is False


# --------------------------------------------------------------------------- match_resume: role, then location


@pytest.mark.asyncio
@pytest.mark.parametrize("title, family, listing, expected, matched", [
    ("Senior Full Stack Engineer", "full_stack", "Lahore, Pakistan", "sfe-lhr", "Lahore"),
    ("Senior Full-Stack Developer", "full_stack", "Karachi, Pakistan", "sfe-khi", "Karachi"),
    ("Senior Software Engineer", "other", "Islamabad, Pakistan", "sse-isb", "Islamabad"),
    ("Senior Full Stack Engineer", "full_stack", "Peshawar", "sfe-isb", None),
    ("Senior Full Stack Engineer", "full_stack", "Remote - Worldwide", "sfe-isb", None),
])
async def test_match_picks_the_role_then_its_location_version(title, family, listing, expected, matched):
    # One role per test so the label rule decides the role with no AI call.
    rows = [r for r in LIBRARY if r["role_label"].startswith(title.split()[0]) and
            ("Software" in r["role_label"]) == ("Software" in title)]
    match = await match_resume(object(), {"title": title, "role_family": family, "technologies": []}, "",
                               rows, location=detect_job_location(listing))
    assert (match.resume_id, match.matched_location, match.confidence) == (expected, matched, "high")


@pytest.mark.asyncio
async def test_different_title_same_role_and_city():
    """'Full Stack Developer' in Karachi: the Full Stack Engineer role's Karachi version."""
    match = await match_resume(object(), {"title": "Full Stack Developer", "role_family": "full_stack",
                                          "technologies": []}, "Location: Karachi, Pakistan", FSE)
    assert (match.resume_id, match.matched_location, match.role_label) == ("fse-khi", "Karachi", "Full Stack Engineer")
    assert "Karachi version" in match.reason


@pytest.mark.asyncio
async def test_default_fallback_is_explained():
    match = await match_resume(object(), {"title": "Full Stack Engineer", "role_family": "full_stack",
                                          "technologies": []}, "Location: Lahore", FSE)
    assert match.resume_id == "fse" and match.matched_location is None and match.location == "Lahore"
    assert "No Lahore version" in match.reason


@pytest.mark.asyncio
async def test_the_ai_only_ever_sees_one_resume_per_role(monkeypatch):
    seen = {}

    async def fake_call_json(gateway, system, user, parse, budget, max_tokens):
        seen["user"] = user
        return parse({"resume_id": "sfe-isb", "confidence": "high", "reason": "Fits.", "gaps": []})

    monkeypatch.setattr("src.app.leads.roles.call_json", fake_call_json)
    match = await match_resume(object(), {"title": "Platform Developer", "role_family": "other", "technologies": []},
                               "", LIBRARY, location=JobLocation(["Lahore"], "onsite", "listing"))
    assert match.resume_id == "sfe-lhr"
    assert "sfe-lhr" not in seen["user"] and "Lahore" not in seen["user"]
    assert seen["user"].count("Senior Full Stack Engineer") == 1


@pytest.mark.asyncio
async def test_no_role_match_attaches_nothing():
    match = await match_resume(object(), {"title": "Data Analyst", "role_family": "data", "technologies": []},
                               "", [], location=detect_job_location("Lahore"))
    assert match.resume_id is None and match.matched_location is None


# --------------------------------------------------------------------------- employer-facing file name


def test_attachment_name_never_names_the_city_or_the_uploaded_file():
    lahore = row("x", "Senior Full Stack Engineer", "Lahore", name="Abrar_Ahmed_Lahore.pdf")
    assert attachment_file_name(lahore, "Muhammad Abrar Ahmed") == "Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer.pdf"
    assert resume_file_name(lahore) == "Senior_Full_Stack_Engineer_Resume.pdf"
    assert resume_file_name({**lahore, "attachment_name": "Muhammad_Abrar_Ahmed_CV"}) == "Muhammad_Abrar_Ahmed_CV.pdf"
    # A city in a chosen name or in the role label is removed, whichever city it is.
    assert resume_file_name({**lahore, "attachment_name": "Abrar_Ahmed_Karachi.pdf"}) == "Abrar_Ahmed.pdf"
    assert resume_file_name({**lahore, "attachment_name": "Abrar Ahmed - Lahore"}) == "Abrar Ahmed.pdf"
    assert resume_file_name(row("y", "Backend Engineer Islamabad", "Islamabad")) == "Backend_Engineer_Resume.pdf"
    assert resume_file_name({**row("z", "Ops", "Kuala Lumpur"), "attachment_name": "Sam_Kuala Lumpur_CV"}) == "Sam_CV.pdf"


def test_master_resumes_keep_their_uploaded_name():
    master = {"name": "Sam Rivera Resume.docx", "file_type": "docx", "file_path": f"{USER_ID}/masters/1-a.docx"}
    assert resume_file_name(master) == "Sam Rivera Resume.docx"


# --------------------------------------------------------------------------- library API


@pytest.fixture(autouse=True)
def clear_overrides():
    yield
    app.dependency_overrides.clear()


def client(rest, storage=None, gateway=None):
    app.dependency_overrides[get_current_user] = lambda: AuthUser(id=USER_ID, email="sam@example.com", token="t")
    app.dependency_overrides[get_rest] = lambda: rest
    app.dependency_overrides[get_storage] = lambda: storage or FakeStorage()
    app.dependency_overrides[get_gateway] = lambda: gateway or FakeGateway({})
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def library_rest(rows):
    return FakeRest({"profiles": [{"id": USER_ID, "full_name": "Muhammad Abrar Ahmed"}], "resumes": [dict(r) for r in rows]})


def upload(id_, location=None, label="Senior Full Stack Engineer", **extra):
    return {"name": f"{label} - {location}.pdf", "filePath": f"{USER_ID}/library/{id_}.pdf", "fileType": "pdf",
            "roleLabel": label, **({"location": location} if location else {}), **extra}


@pytest.mark.asyncio
async def test_adding_location_versions_to_a_role():
    rest = library_rest([])
    storage = FakeStorage({f"{USER_ID}/library/{i}.pdf": b"not a pdf" for i in ("a", "b", "c", "d")})
    async with client(rest, storage) as c:
        first = (await c.post("/api/v1/resumes", json=upload("a", "Islamabad"))).json()
        lahore = (await c.post("/api/v1/resumes", json=upload("b", "lahore", label="senior full stack engineer"))).json()
        duplicate = await c.post("/api/v1/resumes", json=upload("c", "Lahore"))
        leaky = await c.post("/api/v1/resumes", json=upload("d", "Karachi", label="Backend",
                                                                attachmentName="Abrar_Karachi"))
    assert first["roleDefault"] is True and first["location"] == "Islamabad"
    assert first["attachmentName"] == "Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer"
    assert first["fileName"] == "Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer.pdf"
    # Same role (label case aside): joins it, keeps its label and name, isn't the default.
    assert lahore["roleLabel"] == "Senior Full Stack Engineer" and lahore["location"] == "Lahore"
    assert lahore["roleDefault"] is False and lahore["fileName"] == first["fileName"]
    assert duplicate.status_code == 409 and "Lahore" in duplicate.json()["detail"]
    assert leaky.status_code == 422


@pytest.mark.asyncio
async def test_set_default_rename_role_and_location_edits():
    rest = library_rest(SFE)
    async with client(rest) as c:
        made = (await c.post("/api/v1/resumes/sfe-lhr/default")).json()
        renamed = (await c.patch("/api/v1/resumes/sfe-khi", json={"roleLabel": "Lead Full Stack Engineer",
                                                                   "attachmentName": "Abrar_Ahmed_Resume"})).json()
        moved = (await c.patch("/api/v1/resumes/sfe-rwp", json={"location": "Faisalabad"})).json()
        clash = await c.patch("/api/v1/resumes/sfe-rwp", json={"location": "Lahore"})
        leaky = await c.patch("/api/v1/resumes/sfe-rwp", json={"attachmentName": "Abrar Faisalabad"})
    rows = {r["id"]: r for r in rest.tables["resumes"]}
    assert made["roleDefault"] is True and [i for i, r in rows.items() if r["role_default"]] == ["sfe-lhr"]
    # Label and employer-facing name change for every version of the role; location for one only.
    assert {r["role_label"] for r in rows.values()} == {"Lead Full Stack Engineer"}
    assert {r["attachment_name"] for r in rows.values()} == {"Abrar_Ahmed_Resume"}
    assert renamed["fileName"] == "Abrar_Ahmed_Resume.pdf"
    assert moved["location"] == "Faisalabad" and rows["sfe-khi"]["location"] == "Karachi"
    assert clash.status_code == 409 and leaky.status_code == 422


@pytest.mark.asyncio
async def test_deleting_the_default_hands_it_on():
    rest = library_rest(FSE + [row("fse-lhr", "Full Stack Engineer", "Lahore", updated="2026-11-05")])
    async with client(rest) as c:
        assert (await c.delete("/api/v1/resumes/fse")).status_code == 204
        defaults = [r["id"] for r in rest.tables["resumes"] if r["role_default"]]
        assert defaults == ["fse-lhr"]  # no general version left: the newest takes over
        assert (await c.delete("/api/v1/resumes/fse-khi")).status_code == 204
    assert [r["id"] for r in rest.tables["resumes"] if r["role_default"]] == ["fse-lhr"]


@pytest.mark.asyncio
async def test_replacing_a_version_keeps_its_location_default_and_name():
    rest = library_rest(SFE)
    rest.tables["resumes"][0]["attachment_name"] = "Abrar_Ahmed_CV"
    storage = FakeStorage({f"{USER_ID}/library/new.pdf": b"not a pdf"})
    async with client(rest, storage) as c:
        result = (await c.post("/api/v1/resumes/sfe-isb/replace", json={
            "name": "SFE Islamabad v2.pdf", "filePath": f"{USER_ID}/library/new.pdf", "fileType": "pdf"})).json()
    new = result["resume"]
    assert (new["location"], new["roleDefault"], new["attachmentName"]) == ("Islamabad", True, "Abrar_Ahmed_CV")
    old = next(r for r in rest.tables["resumes"] if r["id"] == "sfe-isb")
    assert old["archived_at"] and old["role_default"] is False


@pytest.mark.asyncio
async def test_match_endpoint_reports_role_location_and_file(monkeypatch):
    rest = library_rest(LIBRARY)
    async with client(rest) as c:
        lahore = (await c.post("/api/v1/resumes/match", json={
            "title": "Senior Full Stack Engineer", "roleFamily": "full_stack", "location": "Lahore, Punjab, Pakistan",
            "requirements": "We're headquartered in Karachi."})).json()
        multan = (await c.post("/api/v1/resumes/match", json={
            "title": "Senior Full Stack Engineer", "roleFamily": "full_stack", "location": "Onsite - Multan"})).json()
        hq_only = (await c.post("/api/v1/resumes/match", json={
            "title": "Senior Full Stack Engineer", "roleFamily": "full_stack",
            "requirements": "Our head office in Karachi. Remote role."})).json()
    assert (lahore["resumeId"], lahore["matchedLocation"], lahore["usedDefault"]) == ("sfe-lhr", "Lahore", False)
    assert lahore["roleLabel"] == "Senior Full Stack Engineer" and lahore["location"] == "Lahore"
    assert lahore["fileName"] == "Senior_Full_Stack_Engineer_Resume.pdf"
    assert (multan["resumeId"], multan["usedDefault"], multan["location"]) == ("sfe-isb", True, "Multan")
    assert (hq_only["resumeId"], hq_only["usedDefault"]) == ("sfe-isb", True)


@pytest.mark.asyncio
async def test_downloads_and_email_attachments_use_the_professional_name():
    from src.app.email import sending

    lahore = {**row("sfe-lhr", "Senior Full Stack Engineer", "Lahore", name="Abrar Lahore.pdf"),
              "attachment_name": "Muhammad_Abrar_Ahmed_Resume"}
    rest = library_rest([lahore])
    async with client(rest, FakeStorage({lahore["file_path"]: b"%PDF"})) as c:
        link = (await c.get("/api/v1/resumes/sfe-lhr/download")).json()["url"]
        listed = (await c.get("/api/v1/resumes?library=true")).json()["items"][0]
    assert link.endswith("download=Muhammad_Abrar_Ahmed_Resume.pdf") and "Lahore" not in link
    assert listed["fileName"] == "Muhammad_Abrar_Ahmed_Resume.pdf" and listed["name"] == "Abrar Lahore.pdf"
    assert sending.resume_file_name(lahore) == "Muhammad_Abrar_Ahmed_Resume.pdf"


def test_apply_agent_prompt_names_only_the_attachment_file():
    """Indeed and other sites: the agent is told only the employer-facing name, even if an older extension also
    sends the library name of a city version."""
    from src.app.applications.agent import build_user_message
    from src.app.schemas.application_agent import AgentStepRequest

    request = AgentStepRequest.model_validate({
        "job": {"title": "Senior Full Stack Engineer", "company": "Acme", "url": "https://pk.indeed.com/viewjob"},
        "pageUrl": "https://smartapply.indeed.com/beta/indeedapply/form/resume", "snapshot": "[1] input file Resume",
        "elementCount": 1,
        "resume": {"name": "Senior Full Stack Engineer - Lahore.pdf",
                   "fileName": "Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer.pdf"},
    })
    message = build_user_message(request, "candidate")
    assert "Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer.pdf" in message and "Lahore" not in message


def test_lead_email_flows_pick_city_versions():
    """Leads and Job Outreach call match_resume with the post text; the city it states picks the version."""
    import asyncio

    match = asyncio.run(match_resume(object(), {"title": "Full Stack Engineer", "role_family": "full_stack",
                                                "technologies": []},
                                     "Hiring a Full Stack Engineer. Location: Karachi (onsite). Email jobs@x.test",
                                     FSE))
    assert isinstance(match, MatchResult) and match.resume_id == "fse-khi" and match.auto_attach

