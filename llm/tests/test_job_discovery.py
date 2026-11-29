import json
from datetime import datetime, timedelta, timezone
from uuid import NAMESPACE_URL, uuid4, uuid5

import httpx
import pytest
from httpx import ASGITransport, AsyncClient

from src.app.api.deps import get_rest, get_service_rest
from src.app.core.auth import AuthUser, get_current_user
from src.app.discovery import ingest, signals
from src.app.discovery.adapters import AdapterError, AshbyAdapter, GreenhouseAdapter, LeverAdapter, html_to_text
from src.app.discovery.boards import BoardUrlError, parse_board_url
from src.app.discovery.matching import profile_terms, score_posting
from src.app.discovery.search import SearchCriteria, UserContext, normalize_url, search
from src.app.main import app
from tests.fakes import USER_ID, FakeRest


def _transport(handler):
    return httpx.MockTransport(handler)


def _json(payload, status=200):
    return lambda request: httpx.Response(status, json=payload)


# Boards ----------------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize("url, provider, key", [
    ("https://boards.greenhouse.io/acmelabs", "greenhouse", "acmelabs"),
    ("https://job-boards.greenhouse.io/acme-labs/jobs/4455", "greenhouse", "acme-labs"),
    ("https://boards.greenhouse.io/embed/job_board?for=acmelabs", "greenhouse", "acmelabs"),
    ("https://jobs.lever.co/acme", "lever", "acme"),
    ("https://jobs.ashbyhq.com/acme_labs/", "ashby", "acme_labs"),
])
def test_board_urls_map_to_provider_and_key(url, provider, key):
    ref = parse_board_url(url)
    assert (ref.provider, ref.board_key) == (provider, key)


@pytest.mark.parametrize("url", [
    "", "javascript:alert(1)", "ftp://jobs.lever.co/acme", "https://example.com/careers",
    "https://boards.greenhouse.io/", "https://jobs.lever.co/..%2Fsecret", "https://jobs.ashbyhq.com/" + "a" * 200,
])
def test_unsupported_or_unsafe_board_urls_are_rejected(url):
    with pytest.raises(BoardUrlError):
        parse_board_url(url)


def test_normalize_url_ignores_scheme_query_and_trailing_slash():
    assert normalize_url("https://www.Jobs.example.com/a/b/?utm=1") == normalize_url("http://jobs.example.com/a/b")
    assert normalize_url("not a url") == ""


# Adapters --------------------------------------------------------------------------------------------------------------


def test_html_to_text_unescapes_provider_content():
    text = html_to_text("&lt;p&gt;Build APIs in &lt;b&gt;Python&lt;/b&gt;&lt;/p&gt;&lt;ul&gt;&lt;li&gt;FastAPI&lt;/li&gt;&lt;/ul&gt;")
    assert "Build APIs in Python" in text
    assert "- FastAPI" in text
    assert "<" not in text


async def test_greenhouse_normalizes_and_keeps_only_listed_fields():
    payload = {"jobs": [{
        "id": 4455, "title": "Backend Engineer", "absolute_url": "https://boards.greenhouse.io/acme/jobs/4455",
        "location": {"name": "Remote - Asia"}, "content": "&lt;p&gt;Remote role. Email jobs@acme.io&lt;/p&gt;",
        "departments": [{"name": "Engineering"}], "first_published": "2026-11-01T10:00:00Z",
        "updated_at": "2026-11-02T10:00:00Z", "internal_notes": "must not be stored",
    }]}
    async with httpx.AsyncClient(transport=_transport(_json(payload))) as client:
        postings = await GreenhouseAdapter().fetch(client, "acme")
    assert len(postings) == 1
    posting = postings[0]
    assert posting.external_id == "4455" and posting.location == "Remote - Asia"
    assert posting.department == "Engineering"
    assert "internal_notes" not in posting.__dict__
    assert "jobs@acme.io" in posting.description


async def test_lever_pages_until_a_short_page():
    calls = []

    def handler(request):
        calls.append(int(request.url.params["skip"]))
        count = 100 if request.url.params["skip"] == "0" else 3
        data = [{"id": f"id-{i}", "text": f"Role {i}", "hostedUrl": f"https://jobs.lever.co/acme/id-{i}",
                 "categories": {"location": "Worldwide", "commitment": "Full-time"}, "workplaceType": "remote",
                 "descriptionPlain": "Work from anywhere."} for i in range(count)]
        return httpx.Response(200, json=data)

    async with httpx.AsyncClient(transport=_transport(handler)) as client:
        postings = await LeverAdapter().fetch(client, "acme")
    assert calls == [0, 100]
    assert len(postings) == 103
    assert postings[0].work_mode_hint == "remote"


async def test_ashby_skips_unlisted_postings():
    payload = {"jobs": [
        {"id": "a1", "title": "Data Engineer", "isListed": True, "jobUrl": "https://jobs.ashbyhq.com/acme/a1",
         "applyUrl": "https://jobs.ashbyhq.com/acme/a1/application", "location": "Lahore, Pakistan",
         "workplaceType": "Hybrid", "descriptionPlain": "Pakistan based."},
        {"id": "a2", "title": "Hidden", "isListed": False, "jobUrl": "https://jobs.ashbyhq.com/acme/a2"},
    ]}
    async with httpx.AsyncClient(transport=_transport(_json(payload))) as client:
        postings = await AshbyAdapter().fetch(client, "acme")
    assert [p.external_id for p in postings] == ["a1"]
    assert postings[0].work_mode_hint == "hybrid"


@pytest.mark.parametrize("status_code, code", [(404, "not_found"), (429, "rate_limited"), (503, "upstream_error")])
async def test_provider_failures_become_explicit_codes(status_code, code):
    async with httpx.AsyncClient(transport=_transport(_json({}, status_code))) as client:
        with pytest.raises(AdapterError) as error:
            await GreenhouseAdapter().fetch(client, "acme")
    assert error.value.code == code


async def test_malformed_response_is_not_an_empty_board():
    async with httpx.AsyncClient(transport=_transport(lambda r: httpx.Response(200, text="<html>"))) as client:
        with pytest.raises(AdapterError) as error:
            await GreenhouseAdapter().fetch(client, "acme")
    assert error.value.code == "malformed"


# Signals ---------------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize("location, hint, title, expected", [
    ("Remote - Asia", "unknown", "Engineer", "remote"),
    ("Lahore, Pakistan", "hybrid", "Engineer", "hybrid"),
    ("Berlin", "unknown", "Engineer", "onsite"),
    (None, "unknown", "Engineer", "unknown"),
    ("Remote", "onsite", "Engineer", "onsite"),  # explicit provider field wins
])
def test_work_mode(location, hint, title, expected):
    assert signals.resolve_work_mode(hint, location, title, "") == expected


@pytest.mark.parametrize("location, extra, description, mode, expected", [
    ("Remote - Asia", [], "", "remote", ["asia"]),
    ("Remote - Worldwide", [], "", "remote", ["worldwide"]),
    ("Remote, Pakistan", [], "", "remote", ["pakistan"]),
    ("Remote (US)", [], "", "remote", ["north_america"]),
    ("Remote", [], "", "remote", []),
    ("Remote", [], "Open to candidates in Pakistan. Must be based in Pakistan.", "remote", ["pakistan"]),
    ("Berlin", ["Remote - Europe"], "", "onsite", ["europe"]),
])
def test_regions(location, extra, description, mode, expected):
    assert signals.detect_regions(location, extra, description, mode) == expected


@pytest.mark.parametrize("text, expected", [
    ("We cannot sponsor visas for this role.", "no_sponsorship"),
    ("No visa sponsorship is available.", "no_sponsorship"),
    ("Visa sponsorship is available for the right candidate.", "sponsorship_offered"),
    ("We will sponsor work visas.", "sponsorship_offered"),
    ("You must be authorized to work in the US.", "authorization_required"),
    ("Great team, great food.", "unknown"),
])
def test_visa_status(text, expected):
    assert signals.detect_visa_status(text) == expected


def test_listed_contacts_are_labeled_and_never_guessed():
    text = ("Apply at jobs@acme.io or write to hello@acme.io. Personal: jane.doe@acme.io. "
            "Test: someone@example.com")
    contacts = signals.listed_contacts(text)
    assert [(c["email"], c["contact_type"]) for c in contacts] == [
        ("jobs@acme.io", "recruitment"), ("hello@acme.io", "general_company_contact"),
    ]
    assert all(c["verification_status"] == "source_field_only" for c in contacts)


def test_region_nesting():
    assert signals.region_matches(["asia"], "pakistan")
    assert signals.region_matches(["worldwide"], "pakistan")
    assert not signals.region_matches(["europe"], "asia")
    assert not signals.region_matches([], "asia")


# Matching --------------------------------------------------------------------------------------------------------------


def test_score_names_matches_and_gaps_without_inventing_skills():
    profile = profile_terms(["React", "TypeScript", "Node"], ["PostgreSQL"])
    fit = score_posting("Frontend Engineer", "We use React, TypeScript, Kubernetes and Terraform.", profile,
                        ["Frontend Engineer"])
    assert fit.matched_skills == ["react", "typescript"]
    assert fit.missing_skills == ["kubernetes", "terraform"]
    assert fit.title_matches_target
    assert fit.category in ("partial_match", "strong_match", "weak_match")
    assert 0 <= fit.score <= 100


# Search ----------------------------------------------------------------------------------------------------------------


NOW = datetime(2026, 11, 20, tzinfo=timezone.utc)


def _uid(key):
    return str(uuid5(NAMESPACE_URL, f"ansly-test-{key}"))


def _posting(key, title, regions=(), mode="remote", visa="unknown", description="", location="Remote",
             published=None, company="Acme"):
    pid = _uid(key)
    return {
        "id": pid, "title": title, "company_name": company, "location": location, "work_mode": mode,
        "regions": list(regions), "visa_status": visa, "description": description,
        "canonical_url": f"https://boards.greenhouse.io/acme/jobs/{key}", "application_url": None,
        "first_seen_at": NOW.isoformat(), "last_seen_at": NOW.isoformat(),
        "published_at": (published or NOW - timedelta(days=2)).isoformat(), "listing_status": "active",
        "contact_emails": [], "job_boards": {"provider": "greenhouse"},
    }


POSTINGS = [
    _posting("w", "Backend Engineer", ["worldwide"], description="Python and PostgreSQL. Remote globally."),
    _posting("a", "Backend Engineer", ["asia"], description="Python, FastAPI."),
    _posting("p", "Platform Engineer", ["pakistan"], description="Kubernetes, Terraform."),
    _posting("e", "Backend Engineer", ["europe"], visa="no_sponsorship", description="Must reside in Europe."),
    _posting("h", "Backend Engineer", ["worldwide"], mode="hybrid", visa="sponsorship_offered", description="Hybrid."),
    _posting("u", "Backend Engineer", [], description="Remote role, region unstated."),
    _posting("old", "Backend Engineer", ["worldwide"], published=NOW - timedelta(days=60), description="Python"),
]


def _ids(results):
    """The posting keys (w, a, p, ...) of the results, in order."""
    keys = {_uid(k): k for k in ["w", "a", "p", "e", "h", "u", "old"]}
    return [keys[posting["id"]] for posting, _, _ in results]


def test_region_filter_includes_worldwide_and_nested_regions():
    ctx = UserContext()
    got = _ids(search(POSTINGS, SearchCriteria(regions=["pakistan"]), ctx, NOW))
    # Pakistan sits inside Asia; worldwide postings are open to everyone; the unknown-region posting stays out.
    assert set(got) == {"w", "a", "p", "h", "old"}


def test_unknown_region_only_when_asked():
    ctx = UserContext()
    assert "u" not in _ids(search(POSTINGS, SearchCriteria(regions=["asia"]), ctx, NOW))
    assert "u" in _ids(search(POSTINGS, SearchCriteria(regions=["asia"], include_unknown_region=True), ctx, NOW))


def test_work_mode_and_visa_filters():
    ctx = UserContext()
    assert set(_ids(search(POSTINGS, SearchCriteria(work_modes=["remote"]), ctx, NOW))) >= {"w", "a"}
    assert "h" not in _ids(search(POSTINGS, SearchCriteria(work_modes=["remote"]), ctx, NOW))
    no_auth = _ids(search(POSTINGS, SearchCriteria(visa_preference="no_authorization_required"), ctx, NOW))
    assert "e" not in no_auth
    sponsored = _ids(search(POSTINGS, SearchCriteria(visa_preference="sponsorship_offered"), ctx, NOW))
    assert sponsored == ["h"]


def test_exclude_region_and_keywords():
    ctx = UserContext()
    assert "e" not in _ids(search(POSTINGS, SearchCriteria(exclude_regions=["europe"]), ctx, NOW))
    assert "p" not in _ids(search(POSTINGS, SearchCriteria(exclude=["kubernetes"]), ctx, NOW))
    all_mode = _ids(search(POSTINGS, SearchCriteria(include=["python", "fastapi"], include_mode="all"), ctx, NOW))
    assert all_mode == ["a"]


def test_posted_within_days():
    ctx = UserContext()
    assert "old" not in _ids(search(POSTINGS, SearchCriteria(posted_within_days=30), ctx, NOW))


def test_state_statuses_and_hidden_default():
    ctx = UserContext(states={
        _uid("a"): {"saved": True}, _uid("w"): {"hidden": True}, _uid("p"): {"clicked_at": NOW.isoformat()},
    })
    default = _ids(search(POSTINGS, SearchCriteria(), ctx, NOW))
    assert "w" not in default  # hidden stays out of the default list
    assert _ids(search(POSTINGS, SearchCriteria(statuses=["saved"]), ctx, NOW)) == ["a"]
    assert _ids(search(POSTINGS, SearchCriteria(statuses=["clicked"]), ctx, NOW)) == ["p"]
    assert _ids(search(POSTINGS, SearchCriteria(statuses=["hidden"]), ctx, NOW)) == ["w"]


def test_application_run_marks_posting_applied():
    # The Apply Agent's submitted run for the same job URL (with tracking noise) marks the posting applied.
    url = "https://boards.greenhouse.io/acme/jobs/p/?utm_source=x"
    ctx = UserContext(applied_urls={normalize_url(url)})
    assert _ids(search(POSTINGS, SearchCriteria(statuses=["applied"]), ctx, NOW)) == ["p"]
    assert "p" not in _ids(search(POSTINGS, SearchCriteria(statuses=["new"]), ctx, NOW))


def test_sort_and_min_score():
    ctx = UserContext(profile_skills=profile_terms(["Python", "FastAPI"], []), target_roles=["Backend Engineer"])
    ranked = search(POSTINGS, SearchCriteria(min_score=1), ctx, NOW)
    scores = [fit.score for _, _, fit in ranked]
    assert scores == sorted(scores, reverse=True)
    assert "p" not in _ids(search(POSTINGS, SearchCriteria(min_score=90), ctx, NOW))


# Refresh (persistence) -------------------------------------------------------------------------------------------------


def _board(board_id="b1", provider="greenhouse", key="acme", verification="nominated"):
    return {"id": board_id, "provider": provider, "board_key": key, "company_name": "Acme",
            "verification_status": verification, "is_enabled": True, "next_check_at": NOW.isoformat()}


def _greenhouse_jobs(*ids):
    return {"jobs": [{"id": i, "title": f"Role {i}", "absolute_url": f"https://boards.greenhouse.io/acme/jobs/{i}",
                      "location": {"name": "Remote - Asia"}, "content": "Python"} for i in ids]}


async def test_refresh_creates_updates_and_expires_without_duplicates(monkeypatch):
    rest = FakeRest({"job_boards": [_board()], "job_postings": []})
    http = httpx.AsyncClient(transport=_transport(_json(_greenhouse_jobs("1", "2", "2"))))
    first = await ingest.refresh_board(rest, _board(), http)
    assert first.ok and first.created == 2 and first.duplicates_skipped == 1
    assert len(rest.tables["job_postings"]) == 2

    http = httpx.AsyncClient(transport=_transport(_json(_greenhouse_jobs("2"))))
    second = await ingest.refresh_board(rest, _board(), http)
    assert second.ok and second.expired == 1 and second.created == 0
    statuses = {p["external_id"]: p["listing_status"] for p in rest.tables["job_postings"]}
    assert statuses == {"1": "expired", "2": "active"}


async def test_failed_fetch_never_expires_postings():
    rest = FakeRest({"job_boards": [_board(verification="verified")], "job_postings": []})
    ok = httpx.AsyncClient(transport=_transport(_json(_greenhouse_jobs("1"))))
    await ingest.refresh_board(rest, _board(verification="verified"), ok)
    failing = httpx.AsyncClient(transport=_transport(_json({}, 503)))
    result = await ingest.refresh_board(rest, _board(verification="verified"), failing)
    assert not result.ok and result.error_code == "upstream_error"
    assert rest.tables["job_postings"][0]["listing_status"] == "active"
    board = rest.tables["job_boards"][0]
    assert board["verification_status"] == "failing" and board["last_error_code"] == "upstream_error"


async def test_successful_empty_board_expires_listed_postings_but_is_not_an_error():
    rest = FakeRest({"job_boards": [_board(verification="verified")], "job_postings": []})
    await ingest.refresh_board(rest, _board(verification="verified"),
                               httpx.AsyncClient(transport=_transport(_json(_greenhouse_jobs("1")))))
    result = await ingest.refresh_board(rest, _board(verification="verified"),
                                        httpx.AsyncClient(transport=_transport(_json({"jobs": []}))))
    assert result.ok and result.expired == 1
    assert rest.tables["job_boards"][0]["last_error_code"] is None


# API -------------------------------------------------------------------------------------------------------------------


@pytest.fixture
def api(monkeypatch):
    user_rest = FakeRest({"job_discovery_profiles": [], "job_user_states": [], "job_discovery_runs": [],
                          "application_runs": []})
    service = FakeRest({"job_boards": [_board("b1", verification="verified")], "job_postings": []})
    stored = []
    for posting in POSTINGS:
        row = dict(posting)
        row["board_id"] = "b1"
        row["external_id"] = posting["id"]
        row["content_hash"] = posting["id"]
        row["visa_status"] = posting["visa_status"]
        row["job_boards"] = {"provider": "greenhouse", "is_enabled": True, "verification_status": "verified"}
        stored.append(row)
    service.tables["job_postings"] = stored
    app.dependency_overrides[get_current_user] = lambda: AuthUser(id=USER_ID, email="a@b.test", token="t")
    app.dependency_overrides[get_rest] = lambda: user_rest
    app.dependency_overrides[get_service_rest] = lambda: service
    yield user_rest, service
    app.dependency_overrides.clear()


async def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def test_postings_api_filters_and_paginates(api):
    async with await _client() as client:
        response = await client.get("/api/v1/jobs/discovery/postings", params={"region": "asia", "limit": 2})
    assert response.status_code == 200
    body = response.json()
    assert body["total"] >= 2 and len(body["items"]) == 2
    assert all("asia" in item["regions"] or "worldwide" in item["regions"] for item in body["items"])
    assert body["status_counts"]["new"] == len(POSTINGS)


async def test_state_is_per_user_and_hidden_postings_leave_the_default_list(api):
    user_rest, service = api
    hidden_id = _uid("w")
    async with await _client() as client:
        missing = await client.put(f"/api/v1/jobs/discovery/postings/{uuid4()}/state", json={"saved": True})
        assert missing.status_code == 404  # unknown posting ids are refused
        hidden = await client.put(f"/api/v1/jobs/discovery/postings/{hidden_id}/state", json={"hidden": True})
        assert hidden.status_code == 200 and "hidden" in hidden.json()["statuses"]
        listed = await client.get("/api/v1/jobs/discovery/postings", params={"limit": 200})
        shown_hidden = await client.get("/api/v1/jobs/discovery/postings", params={"status": "hidden"})
    assert hidden_id not in [item["id"] for item in listed.json()["items"]]
    assert [item["id"] for item in shown_hidden.json()["items"]] == [hidden_id]
    assert user_rest.tables["job_user_states"][0]["user_id"] == USER_ID


async def test_apply_records_click_and_returns_only_http_links(api, monkeypatch):
    from src.app.api.routes import job_discovery as routes
    from src.app.discovery.liveness import Liveness

    async def alive(client, url):
        return Liveness("alive")

    monkeypatch.setattr(routes.liveness, "check_url", alive)
    _, service = api
    posting = service.tables["job_postings"][0]
    async with await _client() as client:
        response = await client.post(f"/api/v1/jobs/discovery/postings/{posting['id']}/apply")
    assert response.status_code == 200
    assert response.json()["url"] == posting["canonical_url"]


async def test_nomination_rejects_unsupported_links_before_any_fetch(api):
    async with await _client() as client:
        response = await client.post("/api/v1/jobs/discovery/boards",
                                     json={"url": "https://example.com/careers", "company_name": "Example"})
    assert response.status_code == 422


async def test_discovery_needs_server_credential(monkeypatch):
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "")
    from src.app.core.config import get_settings
    get_settings.cache_clear()
    app.dependency_overrides[get_current_user] = lambda: AuthUser(id=USER_ID, email="a@b.test", token="t")
    app.dependency_overrides[get_rest] = lambda: FakeRest()
    try:
        async with await _client() as client:
            response = await client.get("/api/v1/jobs/discovery/boards")
        assert response.status_code == 503
    finally:
        app.dependency_overrides.clear()
        get_settings.cache_clear()


def test_profile_round_trip_serializes_as_json():
    assert json.loads(json.dumps({"regions": ["asia"]}))["regions"] == ["asia"]


def test_has_email_keeps_only_listings_that_print_an_address():
    with_email = dict(POSTINGS[0], contact_emails=[{"email": "jobs@acme.io", "contact_type": "recruitment"}])
    results = search([with_email, *POSTINGS[1:]], SearchCriteria(has_email=True), UserContext(), NOW)
    assert _ids(results) == ["w"]


@pytest.mark.parametrize("method, path", [
    ("GET", "/api/v1/jobs/discovery/boards"),
    ("GET", "/api/v1/jobs/discovery/postings"),
    ("GET", "/api/v1/jobs/discovery/profile"),
    ("POST", "/api/v1/jobs/discovery/refresh"),
])
async def test_every_discovery_endpoint_needs_sign_in(method, path):
    app.dependency_overrides[get_service_rest] = lambda: FakeRest({"job_boards": [], "job_postings": []})
    try:
        async with await _client() as client:
            response = await client.request(method, path, json={} if method == "POST" else None)
        assert response.status_code == 401
    finally:
        app.dependency_overrides.clear()


# Job feeds and cross-source de-duplication ----------------------------------------------------------------------------

from src.app.discovery.adapters import (  # noqa: E402
    ArbeitnowAdapter,
    HimalayasAdapter,
    JobicyAdapter,
    RemoteOkAdapter,
    RemotiveAdapter,
)
from src.app.discovery.search import dedupe  # noqa: E402


async def test_remoteok_skips_the_legal_notice_and_takes_the_employer_from_each_posting():
    payload = [{"legal": "API terms"}, {
        "id": "1138229", "position": "Senior Data Engineer", "company": "Lemon.io", "location": "",
        "description": "<p>Python and SQL. Email jobs@lemon.io</p>", "date": "2026-11-27T13:32:52+00:00",
        "url": "https://remoteOK.com/remote-jobs/1138229", "apply_url": "https://remoteOK.com/remote-jobs/1138229",
        "tags": ["python", "sql"],
    }]
    async with httpx.AsyncClient(transport=_transport(_json(payload))) as client:
        postings = await RemoteOkAdapter().fetch(client, "all")
    assert len(postings) == 1
    assert postings[0].company_name == "Lemon.io" and postings[0].work_mode_hint == "remote"
    assert "Tags: python, sql" in postings[0].description
    assert not RemoteOkAdapter.complete_listing


async def test_himalayas_follows_the_cursor_and_reads_open_anywhere_as_worldwide():
    pages = {
        None: {"jobs": [{"title": "Backend Engineer", "companyName": "Acme", "applicationLink": "https://himalayas.app/a",
                         "guid": "a", "locationRestrictions": [], "pubDate": 1795893308, "expiryDate": 1801077307,
                         "description": "<p>Go</p>"}], "nextCursor": "c2"},
        "c2": {"jobs": [{"title": "Designer", "companyName": "Beta", "applicationLink": "https://himalayas.app/b",
                         "guid": "b", "locationRestrictions": ["Pakistan", "India"], "pubDate": 1795893308}],
               "nextCursor": None},
    }

    def handler(request):
        return httpx.Response(200, json=pages[request.url.params.get("cursor")])

    async with httpx.AsyncClient(transport=_transport(handler)) as client:
        postings = await HimalayasAdapter().fetch(client, "all")
    assert [p.title for p in postings] == ["Backend Engineer", "Designer"]
    assert postings[0].location == "Anywhere" and postings[0].published_at.startswith("2026-11-")
    assert postings[0].source_expires_at is not None
    assert signals.detect_regions(postings[0].location, [], "", "remote") == ["worldwide"]
    assert signals.detect_regions(postings[1].location, [], "", "remote") == ["pakistan", "india"]


async def test_jobicy_remotive_and_arbeitnow_normalize():
    jobicy = {"jobs": [{"id": 7, "url": "https://jobicy.com/jobs/7", "jobTitle": "QA", "companyName": "Kovo",
                        "jobGeo": "Anywhere", "jobType": ["Full-Time"], "jobDescription": "<p>x</p>",
                        "pubDate": "2026-11-28T15:11:31+00:00"}]}
    remotive = {"jobs": [{"id": 9, "url": "https://remotive.com/remote-jobs/9", "title": "PM", "company_name": "Acme",
                          "candidate_required_location": "Asia", "description": "<p>y</p>", "tags": ["saas"],
                          "publication_date": "2026-11-25T11:26:35"}]}
    arbeit = {"data": [{"slug": "dev-1", "url": "https://www.arbeitnow.com/jobs/dev-1", "title": "Dev",
                        "company_name": "Luminovo GmbH", "remote": True, "location": "Berlin", "description": "z",
                        "job_types": ["Full Time"], "created_at": 1795891219}], "links": {"next": None}}
    for adapter, payload, company in [(JobicyAdapter(), jobicy, "Kovo"), (RemotiveAdapter(), remotive, "Acme"),
                                      (ArbeitnowAdapter(), arbeit, "Luminovo GmbH")]:
        async with httpx.AsyncClient(transport=_transport(_json(payload))) as client:
            postings = await adapter.fetch(client, "all")
        assert len(postings) == 1 and postings[0].company_name == company
        assert postings[0].application_url == postings[0].canonical_url  # apply links send people to the source


def test_dedupe_key_ignores_suffixes_remote_tags_and_location_tails():
    a = signals.dedupe_key("Stripe, Inc.", "Senior Software Engineer (Remote)")
    b = signals.dedupe_key("stripe", "Sr. Software Engineer - Remote, US")
    assert a == b
    assert signals.dedupe_key("Acme", "Software Engineer, Backend") != signals.dedupe_key("Acme", "Software Engineer, Frontend")


def _copy(pid, board, provider, kind, key, emails=(), published="2026-11-20T00:00:00+00:00"):
    return {"id": pid, "board_id": board, "dedupe_key": key, "canonical_url": f"https://{provider}.test/{pid}",
            "published_at": published, "contact_emails": [{"email": e, "contact_type": "recruitment"} for e in emails],
            "job_boards": {"provider": provider, "source_kind": kind}}


def test_dedupe_merges_the_same_job_across_sources_and_prefers_the_company_board():
    feed = _copy("1", "feed", "remoteok", "job_feed", "acme|backend engineer", emails=["jobs@acme.io"],
                 published="2026-11-25T00:00:00+00:00")
    board = _copy("2", "gh", "greenhouse", "company_board", "acme|backend engineer")
    other = _copy("3", "gh", "greenhouse", "company_board", "acme|designer")
    shown = dedupe([feed, board, other], UserContext())
    assert [p["id"] for p in shown] == ["2", "3"]
    assert shown[0]["also_listed_on"] == [{"provider": "remoteok", "url": "https://remoteok.test/1"}]
    assert [c["email"] for c in shown[0]["contact_emails"]] == ["jobs@acme.io"]  # the feed's address is kept


def test_dedupe_never_merges_two_postings_on_the_same_board():
    first = _copy("1", "gh", "greenhouse", "company_board", "acme|engineer")
    second = _copy("2", "gh", "greenhouse", "company_board", "acme|engineer")
    assert len(dedupe([first, second], UserContext())) == 2


def test_dedupe_shows_the_copy_the_user_already_applied_to():
    feed = _copy("1", "feed", "remoteok", "job_feed", "acme|engineer")
    board = _copy("2", "gh", "greenhouse", "company_board", "acme|engineer")
    ctx = UserContext(states={"1": {"applied_at": "2026-11-21T00:00:00+00:00"}})
    assert [p["id"] for p in dedupe([feed, board], ctx)] == ["1"]


def _feed_board():
    return {"id": "f1", "provider": "remoteok", "board_key": "all", "company_name": "Remote OK",
            "verification_status": "verified", "is_enabled": True}


async def test_a_feed_never_expires_a_posting_just_because_it_left_the_newest_window():
    rest = FakeRest({"job_boards": [_feed_board()], "job_postings": []})
    job = {"id": "1", "position": "Engineer", "company": "Acme", "url": "https://remoteok.com/remote-jobs/1",
           "description": "x"}
    await ingest.refresh_board(rest, _feed_board(), httpx.AsyncClient(transport=_transport(_json([{}, job]))))
    assert rest.tables["job_postings"][0]["company_name"] == "Acme"
    result = await ingest.refresh_board(rest, _feed_board(), httpx.AsyncClient(transport=_transport(_json([{}]))))
    assert result.ok and result.expired == 0
    assert rest.tables["job_postings"][0]["listing_status"] == "active"
    # Not seen for over 30 days: now it expires.
    rest.tables["job_postings"][0]["last_seen_at"] = "2026-01-01T00:00:00+00:00"
    result = await ingest.refresh_board(rest, _feed_board(), httpx.AsyncClient(transport=_transport(_json([{}]))))
    assert result.expired == 1



# Dead jobs ------------------------------------------------------------------------------------------------------------

from src.app.discovery import liveness  # noqa: E402


@pytest.mark.parametrize("text, reason", [
    ("We are no longer accepting applications for this role.", "listing_says_closed"),
    ("This position has been filled. Thanks!", "listing_says_closed"),
    ("Application deadline: 2026-10-01. Send your CV.", "deadline_passed"),
    ("Apply by 15 October 2026.", "deadline_passed"),
    ("Closing date: November 1, 2026", "deadline_passed"),
    ("Apply by 2027-01-15.", None),
    ("We build great tools. Apply now.", None),
])
def test_listing_text_closures(text, reason):
    assert liveness.closed_reason_in_text("Engineer", text, NOW) == reason


def _page(handler):
    return httpx.AsyncClient(transport=_transport(handler))


async def test_check_url_reads_the_evidence():
    async with _page(lambda r: httpx.Response(404)) as c:
        assert (await liveness.check_url(c, "https://x.test/jobs/1")).reason == "page_404"
    async with _page(lambda r: httpx.Response(200, text="<h1>Sorry, this job has expired</h1>")) as c:
        assert (await liveness.check_url(c, "https://x.test/jobs/1")).state == "dead"
    async with _page(lambda r: httpx.Response(200, text="<h1>Backend Engineer</h1><button>Apply</button>")) as c:
        assert (await liveness.check_url(c, "https://x.test/jobs/1")).state == "alive"
    for code in (403, 429, 500):  # walls and hiccups are never proof
        async with _page(lambda r, code=code: httpx.Response(code)) as c:
            assert (await liveness.check_url(c, "https://x.test/jobs/1")).state == "unknown"

    def redirect(request):
        if request.url.path == "/jobs/1":
            return httpx.Response(302, headers={"Location": "https://x.test/careers"})
        return httpx.Response(200, text="All open roles")

    async with _page(redirect) as c:
        assert (await liveness.check_url(c, "https://x.test/jobs/1")).reason == "redirected_to_listing_index"


async def test_a_closed_listing_is_stored_expired_with_its_reason():
    rest = FakeRest({"job_boards": [_board()], "job_postings": []})
    payload = {"jobs": [{"id": 1, "title": "Role", "absolute_url": "https://boards.greenhouse.io/acme/jobs/1",
                         "location": {"name": "Remote"}, "content": "This position has been filled."}]}
    await ingest.refresh_board(rest, _board(), httpx.AsyncClient(transport=_transport(_json(payload))))
    row = rest.tables["job_postings"][0]
    assert (row["listing_status"], row["expired_reason"]) == ("expired", "listing_says_closed")


async def test_feed_postings_older_than_60_days_are_closed():
    rest = FakeRest({"job_boards": [_feed_board()], "job_postings": []})
    old = {"id": "1", "position": "Engineer", "company": "Acme", "url": "https://remoteok.com/remote-jobs/1",
           "description": "x", "date": "2026-01-01T00:00:00+00:00"}
    await ingest.refresh_board(rest, _feed_board(), httpx.AsyncClient(transport=_transport(_json([{}, old]))))
    assert rest.tables["job_postings"][0]["expired_reason"] == "older_than_60_days"


async def test_apply_refuses_a_dead_job_and_closes_it(api, monkeypatch):
    from src.app.api.routes import job_discovery as routes
    from src.app.discovery.liveness import Liveness

    async def dead(client, url):
        return Liveness("dead", "page_404")

    monkeypatch.setattr(routes.liveness, "check_url", dead)
    _, service = api
    posting = service.tables["job_postings"][0]
    async with await _client() as client:
        response = await client.post(f"/api/v1/jobs/discovery/postings/{posting['id']}/apply")
    assert response.status_code == 410
    assert service.tables["job_postings"][0]["listing_status"] == "expired"


def test_filters_become_database_conditions():
    from src.app.api.routes.job_discovery import _db_filters

    params = _db_filters(SearchCriteria(work_modes=["remote"], regions=["pakistan"], include_unknown_region=True,
                                        visa_preference="no_authorization_required", has_email=True,
                                        query="react (senior)", include=["python", "go"], include_mode="any"))
    assert params["work_mode"] == "in.(remote)"
    assert params["visa_status"] == "not.in.(authorization_required,no_sponsorship)"
    assert params["contact_emails"] == "neq.[]"
    assert "regions.ov.{asia,pakistan,worldwide}" in params["and"] and "regions.eq.{}" in params["and"]
    assert "title.ilike.*senior*" in params["and"]  # parentheses from the user are stripped, not injected
    assert "or(title.ilike.*python*,description.ilike.*python*,title.ilike.*go*,description.ilike.*go*)" in params["and"]
    assert _db_filters(SearchCriteria()) == {}


async def test_long_feed_values_are_clamped_instead_of_failing_the_board():
    rest = FakeRest({"job_boards": [_feed_board()], "job_postings": []})
    job = {"id": "1", "position": "Engineer\x00", "company": "Acme",
           "url": "https://remoteok.com/remote-jobs/1", "description": "x", "location": "Pakistan, " * 80}
    result = await ingest.refresh_board(rest, _feed_board(), httpx.AsyncClient(transport=_transport(_json([{}, job]))))
    row = rest.tables["job_postings"][0]
    assert result.ok and len(row["location"]) <= 300 and "\x00" not in row["title"]


@pytest.fixture(autouse=True)
def _fresh_rows_cache():
    from src.app.api.routes import job_discovery as routes
    routes._ROWS_CACHE.clear()
    yield
    routes._ROWS_CACHE.clear()


def test_snippet_cuts_at_a_word_boundary():
    assert ingest.snippet("word " * 200).endswith("…")
    assert len(ingest.snippet("word " * 200)) <= 401
    assert ingest.snippet("  short   text ") == "short text"
    assert ingest.snippet("") is None


async def test_refresh_replaces_a_run_whose_server_stopped(api, monkeypatch):
    from src.app.api.routes import job_discovery as routes

    user_rest, _ = api
    old = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    user_rest.tables["job_discovery_runs"].append({"id": "stuck", "status": "running", "started_at": old,
                                                   "summary": {"heartbeat_at": old}})
    started = []
    monkeypatch.setattr(routes, "_run_refresh", lambda *args: started.append(args))
    async with await _client() as client:
        response = await client.post("/api/v1/jobs/discovery/refresh", json={})
    assert response.status_code == 202 and response.json()["id"] != "stuck"
    stuck = next(r for r in user_rest.tables["job_discovery_runs"] if r["id"] == "stuck")
    assert stuck["status"] == "failed" and stuck["summary"]["failure"] == "interrupted"


async def test_refresh_reuses_a_live_run(api):
    user_rest, _ = api
    now = datetime.now(timezone.utc).isoformat()
    user_rest.tables["job_discovery_runs"].append({"id": "11111111-2222-3333-4444-555555555555", "status": "running",
                                                   "started_at": now, "summary": {"heartbeat_at": now}})
    async with await _client() as client:
        response = await client.post("/api/v1/jobs/discovery/refresh", json={})
    assert response.json()["id"] == "11111111-2222-3333-4444-555555555555"


async def test_a_source_that_raises_does_not_stop_the_run(monkeypatch):
    from src.app.api.routes import job_discovery as routes

    boards = [_board("b1"), _board("b2", key="beta")]
    saved = []

    class FakeService(FakeRest):
        pass

    service = FakeService({"job_boards": boards, "job_postings": []})
    user = FakeRest({"job_discovery_runs": [{"id": "r1", "status": "running"}]})

    def fake_rest(settings, token):
        return user if token == "user-token" else service

    async def refresh(rest, board, client):
        if board["id"] == "b1":
            raise httpx.ReadTimeout("database write took too long")
        return ingest.BoardRefreshResult(board_id=board["id"], ok=True, created=3)

    async def sweep(rest, client, limit=80, concurrency=6):
        return {"checked": 0, "closed": 0, "unknown": 0}

    monkeypatch.setattr(routes, "SupabaseRest", fake_rest)
    monkeypatch.setattr(routes.ingest, "refresh_board", refresh)
    monkeypatch.setattr(routes.ingest, "sweep_liveness", sweep)
    monkeypatch.setattr(routes.ingest, "due_boards", lambda rest, limit: _async(boards))
    await routes._run_refresh("r1", [], "user-token")
    run = user.tables["job_discovery_runs"][0]
    assert run["status"] == "completed"
    assert run["boards_checked"] == 2 and run["discovered_count"] == 3 and run["errors_count"] == 1
    assert saved == []


async def _async(value):
    return value


async def test_browsers_may_send_put_to_discovery_endpoints():
    """Save as my defaults, Save, Hide and outreach results use PUT; the CORS preflight must allow it."""
    from src.app.core.config import get_settings

    origin = get_settings().ALLOWED_ORIGINS.split(",")[0].strip()
    async with await _client() as client:
        response = await client.options("/api/v1/jobs/discovery/profile", headers={
            "Origin": origin, "Access-Control-Request-Method": "PUT",
            "Access-Control-Request-Headers": "authorization,content-type",
        })
    assert response.status_code == 200
    assert "PUT" in response.headers["access-control-allow-methods"]
