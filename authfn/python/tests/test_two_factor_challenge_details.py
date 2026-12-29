"""Which refusals of POST /auth/2fa/challenge name the challenge in their details."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from .support import InMemoryDatabaseAdapter
from .test_disabled_user_sign_in import _post
from .test_otp import FixedClock
from .test_two_factor import TEST_2FA_KEY, _generate_totp

# isort: split
# Test support makes the workspace Python packages importable from the repo root.
from authfn import AuthFnConfig, authfn_two_factor_plugin, create_authfn
from authfn.plugins.two_factor import TwoFactorPluginConfig, TwoFactorService

USER_ID = "test-user"
NOW = datetime(2026, 3, 22, tzinfo=timezone.utc)
AFTER_EXPIRY = timedelta(hours=1)


@pytest.fixture
async def sign_in():
    """A server on which the enrolled test user has a live sign-in challenge."""
    database = InMemoryDatabaseAdapter()
    database.storage["users"] = [
        {"id": USER_ID, "primaryEmail": "test-user@example.com", "metadata": {}}
    ]
    clock = FixedClock(NOW)
    two_factor = TwoFactorPluginConfig(
        encryption_key_resolver=lambda _ref: TEST_2FA_KEY, now=clock.now
    )
    config = AuthFnConfig(
        database=database, namespace="authfn", plugins=[authfn_two_factor_plugin(two_factor)]
    )
    service = TwoFactorService(config, two_factor)
    enrollment = await service.enroll(user_id=USER_ID)
    await service.confirm(user_id=USER_ID, code=_generate_totp(enrollment["secret"], NOW))
    challenge = await service.begin_sign_in_challenge(user_id=USER_ID, primary_method="password")
    assert challenge is not None

    async def submit(code):
        return await _post(
            create_authfn(config), "/auth/2fa/challenge", challengeId=challenge["id"], code=code
        )

    return SimpleNamespace(
        database=database,
        clock=clock,
        challenge_id=challenge["id"],
        recovery_code=enrollment["recoveryCodes"][0],
        submit=submit,
    )


def _change_before_claim(sign_in, monkeypatch, change):
    """Runs ``change`` after the challenge and the code were checked, before the claim."""
    transaction = sign_in.database.transaction

    async def transaction_after_change(callback):
        change()
        return await transaction(callback)

    monkeypatch.setattr(sign_in.database, "transaction", transaction_after_change)


def _assert_refused(response, message, details):
    assert response.status == 400
    assert response.cookies == []
    error = response.body["error"]
    assert (error["code"], error["message"]) == ("AUTHFN_2FA_INVALID_CODE", message)
    assert error["details"] == details


@pytest.mark.asyncio
@pytest.mark.parametrize("gone", ["expired-before-read", "expired-before-claim", "used-before-claim"])
async def test_expired_or_used_challenge_is_named(sign_in, monkeypatch, gone):
    def use_challenge():
        sign_in.database.storage["two_factor_challenges"][0]["consumedAt"] = NOW

    if gone == "expired-before-read":
        sign_in.clock.advance(AFTER_EXPIRY)
    elif gone == "expired-before-claim":
        _change_before_claim(sign_in, monkeypatch, lambda: sign_in.clock.advance(AFTER_EXPIRY))
    else:
        _change_before_claim(sign_in, monkeypatch, use_challenge)

    # A recovery code stays valid at any time, so only the challenge can be refused.
    refused = await sign_in.submit(sign_in.recovery_code)

    _assert_refused(
        refused, "Two-factor challenge is invalid or expired", {"challengeId": sign_in.challenge_id}
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["wrong", "spent-before-read", "spent-before-claim"])
async def test_refused_code_on_a_live_challenge_does_not_name_it(sign_in, monkeypatch, code):
    def spend_recovery_code():
        sign_in.database.storage["two_factor_recovery_codes"][0]["usedAt"] = NOW

    if code == "spent-before-read":
        spend_recovery_code()
    elif code == "spent-before-claim":
        _change_before_claim(sign_in, monkeypatch, spend_recovery_code)

    refused = await sign_in.submit("not-a-code" if code == "wrong" else sign_in.recovery_code)

    _assert_refused(refused, "Two-factor authentication code is invalid", None)
    assert sign_in.database.storage["two_factor_challenges"][0]["consumedAt"] is None
