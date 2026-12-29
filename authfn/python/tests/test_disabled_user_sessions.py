from copy import deepcopy
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from .support import InMemoryDatabaseAdapter, TestRequest, build_context
from .test_sessions import _cookie_header, _csrf_value, _route
from .test_social_oauth import EventRecorder, _test_oauth_key, build_google_fetcher

# isort: split
from authfn import (
    AuthFnConfig,
    AuthFnHooks,
    SessionRevokedError,
    authfn_two_factor_plugin,
    create_authfn,
)
from authfn.http import issue_session
from authfn.plugins.social_oauth import (
    SocialOAuthPluginConfig,
    SocialOAuthService,
    SocialProviderConfig,
    authfn_social_oauth_plugin,
)

ORIGIN = "https://account.example.com"
USER_ID = "test-user"


@pytest.fixture
def database():
    db = InMemoryDatabaseAdapter()
    db.storage["users"] = [
        {
            "id": USER_ID,
            "primaryEmail": "ada@example.com",
            "emailVerifiedAt": datetime(2026, 3, 22, tzinfo=timezone.utc),
            "metadata": {},
        }
    ]
    return db


@pytest.fixture
def google_social():
    return SocialOAuthPluginConfig(
        encryption_key_resolver=_test_oauth_key,
        fetcher=build_google_fetcher(),
        providers={
            "google": SocialProviderConfig(
                client_id="test-google-client",
                client_secret="test-google-secret",
                link_by_verified_email=True,
            )
        },
    )


async def _call(auth, method, path, *, route_path=None, params=None, **request_kwargs):
    url = ORIGIN + path
    route = _route(auth, method, route_path or path)
    return await route.handler(
        TestRequest(method, url, **request_kwargs), build_context(url, method, params=params)
    )


async def _issue_cookies(config, user):
    issued = await issue_session(
        config, TestRequest("POST", ORIGIN), user=user, methods=["password"]
    )
    return SimpleNamespace(cookies=issued["cookies"])


@pytest.mark.asyncio
async def test_open_cookie_session_is_refused_without_touch_and_restored_on_enable(database):
    config = AuthFnConfig(database=database)
    auth = create_authfn(config)
    user = database.storage["users"][0]
    cookies = await _issue_cookies(config, user)
    headers = {"cookie": _cookie_header(cookies)}
    record = database.storage["sessions"][0]
    before = dict(record)

    user["metadata"]["disabled"] = True

    protected = await _call(auth, "GET", "/auth/sessions", headers=headers)
    assert protected.status == 401
    assert protected.body["error"]["code"] == "AUTHFN_SESSION_REVOKED"
    assert await auth.provider.authenticate(TestRequest("GET", ORIGIN, headers=headers)) is None

    session = await _call(auth, "GET", "/auth/session", headers=headers)
    assert session.status == 200
    assert session.body["data"] == {"session": None}
    assert {cookie.name: (cookie.value, cookie.max_age) for cookie in session.cookies} == {
        cookie.name: ("", 0) for cookie in cookies.cookies
    }
    assert database.storage["sessions"] == [before]

    user["metadata"]["disabled"] = False

    restored = await _call(auth, "GET", "/auth/session", headers=headers)
    assert restored.status == 200
    assert restored.body["data"]["session"]["id"] == record["id"]
    assert not restored.cookies


@pytest.mark.asyncio
@pytest.mark.parametrize("all_sessions", [False, True], ids=["current", "all"])
async def test_disabled_user_can_sign_out_with_csrf(database, all_sessions):
    config = AuthFnConfig(database=database)
    auth = create_authfn(config)
    user = database.storage["users"][0]
    cookies = await _issue_cookies(config, user)
    other_cookies = await _issue_cookies(config, user)
    record, other_record = database.storage["sessions"]
    before = [dict(record), dict(other_record)]
    user["metadata"]["disabled"] = True
    headers = {"cookie": _cookie_header(cookies)}
    body = {"allSessions": all_sessions}

    refused = await _call(auth, "POST", "/auth/sign-out", headers=headers, body=body)
    assert refused.status == 403
    assert refused.body["error"]["code"] == "AUTHFN_CSRF_INVALID"
    assert database.storage["sessions"] == before

    signed_out = await _call(
        auth,
        "POST",
        "/auth/sign-out",
        headers={**headers, "x-authfn-csrf": _csrf_value(cookies)},
        body=body,
    )
    assert signed_out.status == 200
    assert signed_out.body["data"] == {"revoked": True, "allSessions": all_sessions}
    assert record["revokedAt"] is not None
    assert (other_record["revokedAt"] is not None) is all_sessions

    user["metadata"]["disabled"] = False

    revoked = await _call(auth, "GET", "/auth/sessions", headers=headers)
    assert revoked.status == 401
    assert revoked.body["error"]["code"] == "AUTHFN_SESSION_REVOKED"
    other_session = await _call(
        auth, "GET", "/auth/session", headers={"cookie": _cookie_header(other_cookies)}
    )
    if all_sessions:
        assert other_session.body["data"]["session"] is None
    else:
        assert other_session.body["data"]["session"]["id"] == other_record["id"]


@pytest.mark.asyncio
@pytest.mark.parametrize("linked", [False, True], ids=["verified-email", "already-linked"])
@pytest.mark.parametrize("enrolled", [False, True], ids=["session", "two-factor"])
async def test_social_callback_checks_disabled_user_before_session_or_challenge(
    database, google_social, enrolled, linked
):
    user = database.storage["users"][0]
    if linked:
        service = SocialOAuthService(AuthFnConfig(database=database), google_social)
        started = await service.start("google")
        await service.handle_callback("google", code="test-code", state=started["stateId"])

    user["metadata"]["disabled"] = True
    if enrolled:
        database.storage["two_factor_enrollments"] = [
            {"userId": USER_ID, "confirmedAt": user["emailVerifiedAt"]}
        ]
    events = EventRecorder()
    auth = create_authfn(
        AuthFnConfig(
            database=database,
            plugins=[authfn_social_oauth_plugin(google_social), authfn_two_factor_plugin()],
            observability={"emit": events.emit},
        )
    )
    accounts_before = deepcopy(database.storage.get("oauth_accounts", []))
    tokens_before = deepcopy(database.storage.get("oauth_tokens", []))
    assert len(accounts_before) == len(tokens_before) == int(linked)

    async def callback():
        started = await _call(auth, "POST", "/auth/social/start", body={"provider": "google"})
        assert started.status == 200
        state = started.body["data"]["stateId"]
        return await _call(
            auth,
            "GET",
            f"/auth/social/callback/google?code=test-code&state={state}",
            route_path="/auth/social/callback/:provider",
            params={"provider": "google"},
        )

    refused = await callback()
    assert refused.status == 401
    assert refused.body["error"]["code"] == "AUTHFN_SESSION_REVOKED"
    assert refused.body["error"]["message"] == "User is disabled"
    assert not refused.cookies
    assert not database.storage.get("sessions")
    assert not database.storage.get("two_factor_challenges")
    assert database.storage.get("oauth_accounts", []) == accounts_before
    assert database.storage.get("oauth_tokens", []) == tokens_before
    assert "authfn.oauth.completed" not in {event["type"] for event in events.events}

    user["metadata"]["disabled"] = False

    allowed = await callback()
    assert "authfn.oauth.completed" in {event["type"] for event in events.events}
    if enrolled:
        assert allowed.status == 401
        assert allowed.body["error"]["code"] == "AUTHFN_2FA_REQUIRED"
        assert not allowed.cookies
        assert not database.storage.get("sessions")
        assert [row["userId"] for row in database.storage["two_factor_challenges"]] == [USER_ID]
    else:
        assert allowed.status == 200
        assert allowed.cookies
        assert [row["userId"] for row in database.storage["sessions"]] == [USER_ID]


@pytest.mark.asyncio
async def test_social_callback_refuses_a_user_disabled_by_the_creation_hook(google_social):
    def disable_user(_context, user):
        return {**user, "metadata": {**user["metadata"], "disabled": True}}

    db = InMemoryDatabaseAdapter()
    config = AuthFnConfig(database=db, hooks=AuthFnHooks(before_user_create=disable_user))
    service = SocialOAuthService(config, google_social)
    started = await service.start("google")

    with pytest.raises(SessionRevokedError, match="User is disabled"):
        await service.handle_callback("google", code="test-code", state=started["stateId"])

    assert not any(db.storage.get(model) for model in ("users", "oauth_accounts", "oauth_tokens"))
