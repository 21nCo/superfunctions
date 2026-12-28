from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest

from .support import InMemoryDatabaseAdapter, TestRequest, build_context
from .test_otp import DeliveryRecorder, FixedClock
from .test_two_factor import TEST_2FA_KEY, _generate_totp

# isort: split
# Test support makes the workspace Python packages importable from the repo root.
from authfn import (
    AuthFnConfig,
    authfn_email_otp_plugin,
    authfn_password_plugin,
    authfn_two_factor_plugin,
    create_authfn,
)
from authfn.errors import ConfigError
from authfn.plugins.email_otp import EmailOtpPluginConfig, EmailOtpService
from authfn.plugins.two_factor import TwoFactorPluginConfig, TwoFactorService

EMAIL = "disabled-user@example.com"
USER_ID = "test-user"
NOW = datetime(2026, 3, 22, tzinfo=timezone.utc)


@pytest.fixture
def database():
    db = InMemoryDatabaseAdapter()
    db.storage["users"] = [
        {"id": USER_ID, "primaryEmail": EMAIL, "emailVerifiedAt": None, "metadata": {}}
    ]
    return db


@pytest.fixture
def otp_clock():
    return FixedClock(NOW)


@pytest.fixture
def otp_auth(database, otp_clock):
    delivery = DeliveryRecorder()
    auth = create_authfn(
        AuthFnConfig(
            database=database,
            namespace="authfn",
            plugins=[
                authfn_password_plugin(),
                authfn_email_otp_plugin(
                    EmailOtpPluginConfig(
                        delivery=delivery, code_generator=lambda: "123456", now=otp_clock.now
                    )
                ),
            ],
        )
    )
    return auth, delivery


@pytest.mark.parametrize("start", [create_authfn, EmailOtpService], ids=["server", "service"])
def test_email_otp_rejects_adapter_without_conditional_writes(database, monkeypatch, start):
    monkeypatch.setattr(database, "update_many", None)
    config = AuthFnConfig(database=database, namespace="authfn", plugins=[authfn_email_otp_plugin()])

    with pytest.raises(ConfigError, match="Email OTP.*update_many"):
        start(config)


async def _post(auth, path, **body):
    route = next(
        route for route in auth.get_routes() if route.method.value == "POST" and route.path == path
    )
    url = f"https://account.example.com{path}"
    return await route.handler(TestRequest("POST", url, body=body), build_context(url, "POST"))


def _assert_disabled(response, database, challenge):
    assert response.status == 401
    assert response.body["error"]["code"] == "AUTHFN_SESSION_REVOKED"
    assert response.body["error"]["message"] == "User is disabled"
    assert response.cookies == []
    assert database.storage.get("sessions", []) == []
    assert challenge["consumedAt"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("purpose", ["sign-in", "verify-email"])
async def test_email_code_refuses_disabled_user_until_flag_is_cleared(database, otp_auth, purpose):
    auth, delivery = otp_auth
    started = await _post(auth, "/auth/otp/send", email=EMAIL, purpose=purpose)
    assert started.status == 200
    user = database.storage["users"][0]
    user["metadata"]["disabled"] = True
    challenge = database.storage["otp_challenges"][0]
    code = delivery.codes[f"{purpose}:{EMAIL}"]

    invalid = await _post(auth, "/auth/otp/verify", email=EMAIL, purpose=purpose, code="000000")
    assert invalid.body["error"]["code"] == "AUTHFN_OTP_INVALID"
    attempts_before = challenge["attemptCount"]
    refused = await _post(auth, "/auth/otp/verify", email=EMAIL, purpose=purpose, code=code)
    _assert_disabled(refused, database, challenge)
    assert challenge["attemptCount"] == attempts_before
    assert user["emailVerifiedAt"] is None

    user["metadata"]["disabled"] = False
    completed = await _post(auth, "/auth/otp/verify", email=EMAIL, purpose=purpose, code=code)
    assert completed.status == 200
    assert challenge["consumedAt"] is not None
    if purpose == "sign-in":
        assert completed.cookies
        assert len(database.storage["sessions"]) == 1
    else:
        assert completed.body["data"] == {"verified": True}
        assert user["emailVerifiedAt"] is not None
        assert database.storage.get("sessions", []) == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("already_claimed", "error_code"),
    [(False, "AUTHFN_OTP_EXPIRED"), (True, "AUTHFN_OTP_REPLAYED")],
    ids=["expires-during-lookup", "claimed-during-lookup"],
)
async def test_email_code_must_still_be_claimable_after_user_lookup(
    database, otp_auth, otp_clock, monkeypatch, already_claimed, error_code
):
    auth, delivery = otp_auth
    started = await _post(auth, "/auth/otp/send", email=EMAIL, purpose="sign-in")
    assert started.status == 200
    challenge = database.storage["otp_challenges"][0]
    consumed_at = NOW + timedelta(seconds=1) if already_claimed else None
    find_one = database.find_one

    async def find_user_after_challenge_changes(model, **kwargs):
        if model == "users":
            challenge["consumedAt"] = consumed_at
            otp_clock.advance(timedelta(seconds=2) if already_claimed else timedelta(minutes=10))
        return await find_one(model, **kwargs)

    monkeypatch.setattr(database, "find_one", find_user_after_challenge_changes)
    refused = await _post(
        auth, "/auth/otp/verify", email=EMAIL, purpose="sign-in", code=delivery.codes[f"sign-in:{EMAIL}"]
    )

    assert refused.body["error"]["code"] == error_code
    assert refused.cookies == []
    assert database.storage.get("sessions", []) == []
    assert challenge["consumedAt"] == consumed_at


@pytest.mark.asyncio
@pytest.mark.parametrize("affected_rows", [0, -1, True, None, 2])
async def test_email_code_requires_one_confirmed_claim(database, otp_auth, monkeypatch, affected_rows):
    auth, delivery = otp_auth
    started = await _post(auth, "/auth/otp/send", email=EMAIL, purpose="verify-email")
    assert started.status == 200
    claim = AsyncMock(return_value=affected_rows)
    monkeypatch.setattr(database, "update_many", claim)

    refused = await _post(
        auth,
        "/auth/otp/verify",
        email=EMAIL,
        purpose="verify-email",
        code=delivery.codes[f"verify-email:{EMAIL}"],
    )

    assert refused.body["error"]["code"] == "AUTHFN_OTP_REPLAYED"
    assert {"field": "expiresAt", "operator": "gt", "value": NOW} in claim.await_args.kwargs["where"]
    assert database.storage["users"][0]["emailVerifiedAt"] is None
    assert database.storage["otp_challenges"][0]["consumedAt"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("verified", [False, True], ids=["unverified", "verified"])
async def test_password_reset_refuses_disabled_user_only_if_unverified(database, otp_auth, verified):
    auth, delivery = otp_auth
    user = database.storage["users"][0]
    user["metadata"]["disabled"] = True
    user["emailVerifiedAt"] = NOW if verified else None
    previous_hash = "test-previous-password-hash"
    credential = {"id": "test-credential", "userId": USER_ID, "passwordHash": previous_hash}
    database.storage["password_credentials"] = [credential]

    started = await _post(auth, "/auth/password/reset/start", email=EMAIL)
    assert started.status == 200
    challenge = database.storage["otp_challenges"][0]
    body = {
        "email": EMAIL,
        "code": delivery.codes[f"reset-password:{EMAIL}"],
        "newPassword": "test-new-password",
    }
    completed = await _post(auth, "/auth/password/reset/complete", **body)
    if not verified:
        _assert_disabled(completed, database, challenge)
        assert credential["passwordHash"] == previous_hash
        assert user["emailVerifiedAt"] is None
        user["metadata"]["disabled"] = False
        completed = await _post(auth, "/auth/password/reset/complete", **body)

    assert completed.status == 200
    assert completed.body["data"] == {"passwordUpdated": True}
    assert credential["passwordHash"] != previous_hash
    assert challenge["consumedAt"] is not None
    assert database.storage.get("sessions", []) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["totp", "recovery-code"])
async def test_two_factor_refuses_user_disabled_after_challenge_started(database, method):
    two_factor = TwoFactorPluginConfig(encryption_key_resolver=lambda _ref: TEST_2FA_KEY, now=lambda: NOW)
    config = AuthFnConfig(
        database=database, namespace="authfn", plugins=[authfn_two_factor_plugin(two_factor)]
    )
    auth = create_authfn(config)
    service = TwoFactorService(config, two_factor)
    enrollment = await service.enroll(user_id=USER_ID)
    totp = _generate_totp(enrollment["secret"], NOW)
    await service.confirm(user_id=USER_ID, code=totp)
    started = await service.begin_sign_in_challenge(user_id=USER_ID, primary_method="password")
    assert started is not None
    challenge = database.storage["two_factor_challenges"][0]
    recovery_rows = database.storage["two_factor_recovery_codes"]
    code = totp if method == "totp" else enrollment["recoveryCodes"][0]

    user = database.storage["users"][0]
    user["metadata"]["disabled"] = True
    path = "/auth/2fa/challenge"
    invalid = await _post(auth, path, challengeId=challenge["id"], code="not-a-code")
    assert invalid.body["error"]["code"] == "AUTHFN_2FA_INVALID_CODE"
    refused = await _post(auth, path, challengeId=challenge["id"], code=code)
    _assert_disabled(refused, database, challenge)
    assert all(row["usedAt"] is None for row in recovery_rows)

    user["metadata"]["disabled"] = False
    completed = await _post(auth, path, challengeId=challenge["id"], code=code)
    assert completed.status == 200
    assert completed.body["data"]["twoFactorSatisfied"] is True
    assert completed.cookies
    assert len(database.storage["sessions"]) == 1
    assert challenge["consumedAt"] is not None
    assert sum(row["usedAt"] is not None for row in recovery_rows) == (method == "recovery-code")
