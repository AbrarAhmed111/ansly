from datetime import datetime, timedelta, timezone

import httpx
import pytest
from httpx import ASGITransport, AsyncClient

from src.app.api.deps import get_rest, get_service_rest
from src.app.api.routes import job_contacts as routes
from src.app.core.auth import AuthUser, get_current_user
from src.app.discovery.contacts import evidence, research
from src.app.discovery.contacts.domain import host_matches_company, website_from
from src.app.discovery.contacts.search import BraveProvider, SearchError, SearchResult, SearxngProvider, SerperProvider
from src.app.main import app
from tests.fakes import USER_ID, FakeRest

COMPANY = "XYZ Technologies"
SITE = "https://xyztech.io"
TITLE = "Senior Full Stack Engineer"


def result(url, title, snippet, query="q"):
    return SearchResult(title=title, url=url, snippet=snippet, query=query)


# Domain -----------------------------------------------------------------------------------------------------------


def test_website_only_from_hosts_that_carry_the_company_name():
    assert website_from(COMPANY, ["https://careers.xyztech.io/jobs/1"]) == SITE
    assert website_from(COMPANY, ["https://boards.greenhouse.io/xyz/jobs/1"]) is None  # an ATS is not the employer
    assert website_from(COMPANY, [], "Apply: jobs@xyztech.io") == SITE
    assert website_from(COMPANY, [], "Apply: someone@gmail.com or https://randomsite.com") is None
    assert host_matches_company("stripe.com", "Stripe, Inc.")
    assert not host_matches_company("acme.com", "Stripe")


# Search providers -------------------------------------------------------------------------------------------------


async def test_serper_and_brave_results_normalize():
    serper = {"organic": [{"title": "XYZ careers", "link": "https://xyztech.io/careers", "snippet": "Join us"}]}
    brave = {"web": {"results": [{"title": "XYZ", "url": "https://xyztech.io", "description": "About"}]}}
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, json=serper))) as c:
        found = await SerperProvider("k").search(c, "q")
    assert found[0].url == "https://xyztech.io/careers" and found[0].query == "q"
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, json=brave))) as c:
        found = await BraveProvider("k").search(c, "q")
    assert found[0].snippet == "About"


async def test_searxng_results_normalize_and_403_means_json_disabled():
    seen = {}

    def answer(request):
        seen["url"] = str(request.url)
        return httpx.Response(200, json={"results": [{"title": "XYZ", "url": "https://xyztech.io", "content": "Hi"}]})

    async with httpx.AsyncClient(transport=httpx.MockTransport(answer)) as c:
        found = await SearxngProvider("http://searx.local/").search(c, "q")
    assert seen["url"].startswith("http://searx.local/search?") and "format=json" in seen["url"]
    assert found[0].url == "https://xyztech.io" and found[0].snippet == "Hi"
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(403))) as c:
        with pytest.raises(SearchError) as caught:
            await SearxngProvider("http://searx.local").search(c, "q")
    assert caught.value.code == "searxng_json_disabled"


@pytest.mark.parametrize("code, error", [(429, "search_rate_limited"), (401, "search_key_rejected"),
                                         (402, "search_out_of_credits"), (500, "search_failed")])
async def test_search_failures_have_codes(code, error):
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(code))) as c:
        with pytest.raises(SearchError) as caught:
            await SerperProvider("k").search(c, "q")
    assert caught.value.code == error


# Extraction -------------------------------------------------------------------------------------------------------


def test_official_page_keeps_hiring_addresses_and_drops_the_rest():
    text = ("Careers at XYZ. Send your CV to careers@xyztech.io. Press: press@xyztech.io. "
            "Questions about hiring? Ask our recruiter jane.doe@xyztech.io. General: hello@xyztech.io. "
            "Our partner agency: jobs@otheragency.com. Billing: jane.smith@xyztech.io")
    contacts = evidence.from_official_page(f"{SITE}/careers", text, ["mailto:careers@xyztech.io"], COMPANY, SITE, TITLE)
    by_email = {c.email: c for c in contacts}
    assert set(by_email) == {"careers@xyztech.io", "jane.doe@xyztech.io", "hello@xyztech.io"}
    assert by_email["careers@xyztech.io"].contact_type == "careers_email"
    assert by_email["careers@xyztech.io"].confidence == "high"
    assert by_email["careers@xyztech.io"].email_status == "official_site"
    assert by_email["jane.doe@xyztech.io"].contact_type == "talent_hr"
    assert by_email["hello@xyztech.io"].contact_type == "general_contact"


def test_obfuscated_addresses_are_read():
    assert evidence.emails_in("write to jobs [at] xyztech [dot] io")[0][0] == "jobs@xyztech.io"


def test_linkedin_profile_becomes_a_person_without_an_invented_email():
    found = evidence.from_search_result(result(
        "https://www.linkedin.com/in/john-smith-123?trk=x",
        "John Smith - Technical Recruiter - XYZ Technologies | LinkedIn",
        "Technical Recruiter at XYZ Technologies. Hiring full stack engineers in Lahore.",
    ), COMPANY, SITE, TITLE)
    assert len(found) == 1
    person = found[0]
    assert person.name == "John Smith" and person.email is None and person.email_status == "none"
    assert person.contact_type == "direct_recruiter"  # recruits for this role
    assert person.linkedin_url == "https://www.linkedin.com/in/john-smith-123"
    assert person.confidence == "medium"


def test_former_employees_are_flagged_low():
    found = evidence.from_search_result(result(
        "https://www.linkedin.com/in/ann", "Ann Lee - Recruiter - Acme | LinkedIn",
        "Recruiter at Acme. Formerly at XYZ Technologies.",
    ), COMPANY, SITE, TITLE)
    assert found and found[0].confidence == "low" and "possibly_former" in found[0].flags


def test_linkedin_hiring_post_with_email_is_a_direct_route():
    found = evidence.from_search_result(result(
        "https://www.linkedin.com/posts/sara-ahmed_hiring-activity-1",
        "Sara Ahmed on LinkedIn: We're hiring a Senior Full Stack Engineer at XYZ Technologies",
        "We're hiring a Senior Full Stack Engineer at XYZ Technologies! Send your resume to sara@xyztech.io",
    ), COMPANY, SITE, TITLE)
    assert found[0].email == "sara@xyztech.io"
    assert found[0].contact_type == "direct_recruiter" and found[0].confidence == "high"


def test_results_that_do_not_name_the_company_are_ignored():
    assert evidence.from_search_result(result("https://example.com", "Jobs", "Email jobs@example.com"),
                                       COMPANY, SITE, TITLE) == []


def test_other_company_domain_addresses_are_rejected():
    found = evidence.from_search_result(result(
        "https://blog.example.com/post", "XYZ Technologies is hiring",
        "XYZ Technologies is hiring; recruiters at agency.com handle it: jobs@agency.com",
    ), COMPANY, SITE, TITLE)
    assert found == []


def test_listing_addresses_are_high_confidence():
    found = evidence.from_listing("Apply by email to talent@xyztech.io", "https://jobs.example/1", COMPANY, SITE)
    assert found[0].confidence == "high" and found[0].email_status == "public_listing"


# Merge and rank ---------------------------------------------------------------------------------------------------


def test_same_address_from_two_sites_merges_and_gains_confidence():
    a = evidence.Contact("careers_email", "medium", email="careers@xyztech.io", email_status="public_listing",
                         sources=[evidence.Source("https://blog.one.com/a", "web", "x")])
    b = evidence.Contact("careers_email", "medium", email="Careers@xyztech.io".lower(), email_status="official_site",
                         sources=[evidence.Source(f"{SITE}/careers", "official_site", "y")])
    merged = evidence.merge([a, b])
    assert len(merged) == 1
    assert merged[0].confidence == "high" and merged[0].email_status == "official_site"
    assert len(merged[0].sources) == 2


def test_profile_and_email_for_the_same_person_merge_by_name():
    profile = evidence.Contact("talent_hr", "medium", name="Jane Doe", linkedin_url="https://linkedin.com/in/jane")
    mail = evidence.Contact("talent_hr", "high", name="Jane Doe", email="jane@xyztech.io", email_status="official_site")
    merged = evidence.merge([profile, mail])
    assert len(merged) == 1 and merged[0].email == "jane@xyztech.io" and merged[0].linkedin_url


def test_rank_follows_the_priority_order():
    kinds = ["general_contact", "founder", "careers_email", "talent_hr", "hiring_manager", "direct_recruiter"]
    contacts = [evidence.Contact(k, "high", name=k, email=f"{k}@xyztech.io") for k in kinds]
    assert [c.contact_type for c in evidence.rank(contacts, small_company=False)] == list(reversed(kinds))
    small = [c.contact_type for c in evidence.rank(contacts, small_company=True)]
    assert small.index("founder") < small.index("careers_email")


def test_low_confidence_people_sink_below_solid_inboxes():
    weak = evidence.Contact("talent_hr", "low", name="Maybe Person", linkedin_url="https://linkedin.com/in/m")
    inbox = evidence.Contact("careers_email", "high", email="careers@xyztech.io", email_status="official_site")
    assert evidence.rank([weak, inbox], False)[0] is inbox


# Pipeline ---------------------------------------------------------------------------------------------------------


class FakeProvider:
    name = "fake"

    def __init__(self, results=None, fail=None):
        self.results = results or []
        self.fail = fail
        self.queries = []

    async def search(self, client, query):
        self.queries.append(query)
        if self.fail:
            raise SearchError(self.fail)
        return [r for r in self.results]


def _site(handler_pages):
    def handler(request):
        if request.url.path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /team")
        body = handler_pages.get(request.url.path)
        if body is None:
            return httpx.Response(404)
        return httpx.Response(200, text=body, headers={"content-type": "text/html"})
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def test_company_research_finds_site_and_people_and_respects_robots():
    provider = FakeProvider([
        result("https://xyztech.io/", "XYZ Technologies", "XYZ Technologies builds tools."),
        result("https://www.linkedin.com/in/jo", "Jo Park - Talent Acquisition - XYZ Technologies | LinkedIn",
               "Talent Acquisition at XYZ Technologies"),
    ])
    pages = {"/careers": "<p>Join XYZ! Email careers@xyztech.io</p>",
             "/team": "<p>Team: secret.person@xyztech.io recruiter</p>"}
    async with _site(pages) as client:
        out = await research.research_company(COMPANY, None, False, TITLE, provider, client)
    assert out.website == SITE
    emails = {c.email for c in out.contacts if c.email}
    assert "careers@xyztech.io" in emails
    assert "secret.person@xyztech.io" not in emails  # /team is disallowed by robots.txt
    assert any(c.name == "Jo Park" for c in out.contacts)
    assert len(provider.queries) == 6 and out.queries_used == 6


async def test_without_a_search_key_research_still_reads_the_company_site():
    async with _site({"/contact": "<p>Hiring? jobs@xyztech.io</p>"}) as client:
        out = await research.research_company(COMPANY, SITE, False, TITLE, None, client)
    assert [c.email for c in out.contacts] == ["jobs@xyztech.io"] and out.queries_used == 0


async def test_search_errors_are_reported_not_raised():
    async with _site({}) as client:
        out = await research.research_company(COMPANY, None, False, TITLE, FakeProvider(fail="search_rate_limited"),
                                              client)
    assert out.contacts == [] and "search_rate_limited" in out.errors


def test_combine_ranks_for_this_job():
    company = [evidence.as_dict(evidence.Contact("careers_email", "high", email="careers@xyztech.io",
                                                  email_status="official_site"))]
    role = [evidence.as_dict(evidence.Contact(
        "talent_hr", "medium", name="Jo Park", linkedin_url="https://linkedin.com/in/jo",
        sources=[evidence.Source("https://linkedin.com/in/jo", "linkedin_profile",
                                 "Hiring Senior Full Stack Engineers")]))]
    combined = research.combine(company, role, TITLE, small_company=False)
    assert combined[0]["name"] == "Jo Park" and combined[0]["contact_type"] == "direct_recruiter"
    assert combined[1]["email"] == "careers@xyztech.io"


# API --------------------------------------------------------------------------------------------------------------

POSTING_ID = "0b0b0b0b-0000-4000-8000-000000000001"


@pytest.fixture
def api(monkeypatch):
    service = FakeRest({
        "job_postings": [{
            "id": POSTING_ID, "title": TITLE, "company_name": COMPANY, "description": "Apply: talent@xyztech.io",
            "canonical_url": "https://boards.greenhouse.io/xyz/jobs/1", "application_url": None,
            "company_website": None, "job_boards": {"source_kind": "company_board"},
        }],
        "contact_research": [],
    })
    user = FakeRest({"job_contact_actions": []})
    app.dependency_overrides[get_current_user] = lambda: AuthUser(id=USER_ID, email="a@b.test", token="t")
    app.dependency_overrides[get_rest] = lambda: user
    app.dependency_overrides[get_service_rest] = lambda: service
    ran = []

    async def fake_run(posting_id, run_company, run_role):
        ran.append((run_company, run_role))
        for row in service.tables["contact_research"]:
            row.update({"status": "completed", "completed_at": datetime.now(timezone.utc).isoformat(),
                        "contacts": [evidence.as_dict(evidence.Contact(
                            "careers_email", "high", email="careers@xyztech.io", email_status="official_site"))]})

    monkeypatch.setattr(routes, "_run", fake_run)
    yield service, user, ran
    app.dependency_overrides.clear()


async def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def test_start_runs_once_then_serves_the_cache(api):
    service, _, ran = api
    async with await _client() as client:
        first = await client.post(f"/api/v1/jobs/discovery/postings/{POSTING_ID}/contacts", json={})
        assert first.status_code == 202
        fetched = await client.get(f"/api/v1/jobs/discovery/postings/{POSTING_ID}/contacts")
        again = await client.post(f"/api/v1/jobs/discovery/postings/{POSTING_ID}/contacts", json={})
    assert ran == [(True, True)]  # the second request reused the fresh result
    body = fetched.json()
    assert body["status"] == "completed"
    assert body["contacts"][0]["email"] == "careers@xyztech.io"
    assert again.json()["status"] == "completed"
    assert {r["scope"] for r in service.tables["contact_research"]} == {"company", "role"}


async def test_refresh_is_limited_to_once_an_hour(api):
    service, _, ran = api
    async with await _client() as client:
        await client.post(f"/api/v1/jobs/discovery/postings/{POSTING_ID}/contacts", json={})
        await client.post(f"/api/v1/jobs/discovery/postings/{POSTING_ID}/contacts", json={"refresh": True})
        assert len(ran) == 1
        for row in service.tables["contact_research"]:
            row["completed_at"] = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
        await client.post(f"/api/v1/jobs/discovery/postings/{POSTING_ID}/contacts", json={"refresh": True})
    assert len(ran) == 2


async def test_a_stalled_run_is_restarted(api):
    service, _, ran = api
    old = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    for key, scope in [(research.company_key(COMPANY), "company"), (research.role_key(COMPANY, TITLE), "role")]:
        service.tables["contact_research"].append({"id": key, "research_key": key, "scope": scope,
                                                   "company_name": COMPANY, "status": "running",
                                                   "heartbeat_at": old, "contacts": [], "sources": []})
    async with await _client() as client:
        await client.post(f"/api/v1/jobs/discovery/postings/{POSTING_ID}/contacts", json={})
    assert ran == [(True, True)]


async def test_save_and_verify_are_per_user(api):
    _, user, _ = api
    async with await _client() as client:
        response = await client.put(f"/api/v1/jobs/discovery/postings/{POSTING_ID}/contacts/actions", json={
            "contact_key": "email:careers@xyztech.io", "contact": {"email": "careers@xyztech.io"},
            "saved": True, "verified": True})
    assert response.json() == {"contact_key": "email:careers@xyztech.io", "saved": True, "verified_by_user": True}
    assert user.tables["job_contact_actions"][0]["user_id"] == USER_ID
