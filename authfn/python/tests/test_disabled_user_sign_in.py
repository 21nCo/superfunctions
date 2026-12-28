import asyncio
import os
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest

from .support import InMemoryDatabaseAdapter, TestRequest, build_context
from .test_otp import DeliveryRecorder, FixedClock
from .test_two_factor import TEST_2FA_KEY, _generate_totp

# isort: split
# Test support makes the workspace Python packages importable from the repo root.
from authfn import (
    AuthFnConfig,
    AuthFnHooks,
    ConfigError,
    EmailOtpPluginConfig,
    EmailOtpService,
    authfn_email_otp_plugin,
    authfn_password_plugin,
    authfn_two_factor_plugin,
    create_authfn,
    create_authfn_routes,
)
from authfn.plugins.two_factor import TwoFactorPluginConfig, TwoFactorService
from authfn.schema import get_schema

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


@pytest.mark.parametrize("start", [create_authfn, create_authfn_routes], ids=["server", "routes"])
def test_password_reset_requires_conditional_writes_at_startup(database, monkeypatch, start):
    monkeypatch.setattr(database, "update_many", None)
    config = AuthFnConfig(database=database, namespace="authfn")
    start(config)

    config.plugins = [authfn_password_plugin()]
    with pytest.raises(ConfigError, match="update_many"):
        start(config)


@pytest.mark.parametrize("start", [create_authfn, create_authfn_routes], ids=["server", "routes"])
@pytest.mark.parametrize(
    ("plugin", "method"),
    [(authfn_password_plugin, "Email OTP"), (authfn_email_otp_plugin, "Email OTP"),
     (authfn_two_factor_plugin, "Two-factor")],
)
def test_only_completion_plugins_require_transactions(database, monkeypatch, start, plugin, method):
    monkeypatch.setattr(database, "transaction", None)
    config = AuthFnConfig(database=database)
    start(config)

    config.plugins = [plugin()]
    with pytest.raises(ConfigError, match=f"{method}.*transaction"):
        start(config)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("start", "plugin", "method"),
    [
        (create_authfn, authfn_password_plugin, "Email OTP"),
        (create_authfn_routes, authfn_email_otp_plugin, "Email OTP"),
        (create_authfn_routes, authfn_two_factor_plugin, "Two-factor"),
    ],
)
async def test_startup_refuses_transaction_without_conditional_writes(
    database, monkeypatch, start, plugin, method
):
    async def transaction(callback):
        return await callback(SimpleNamespace())

    monkeypatch.setattr(database, "transaction", transaction)
    with pytest.raises(ConfigError, match=f"{method}.*transaction.*update_many"):
        start(AuthFnConfig(database=database, plugins=[plugin()]))


def test_startup_tolerates_transaction_that_cannot_open(database, monkeypatch):
    attempts = []

    async def transaction(_callback):
        attempts.append("open")
        raise ConnectionError("test database is unavailable")

    monkeypatch.setattr(database, "transaction", transaction)
    config = AuthFnConfig(database=database)
    create_authfn(config)
    assert attempts == []

    config.plugins = [authfn_password_plugin(), authfn_email_otp_plugin(), authfn_two_factor_plugin()]
    create_authfn(config)
    assert attempts == ["open"]


def test_startup_tolerates_transaction_open_timeout(database, monkeypatch):
    from authfn import _completion

    attempted = []

    async def transaction(_callback):
        attempted.append("open")
        await asyncio.Event().wait()

    monkeypatch.setattr(_completion, "_STARTUP_PROBE_TIMEOUT", 0.2, raising=False)
    monkeypatch.setattr(database, "transaction", transaction)
    config = AuthFnConfig(database=database, plugins=[authfn_password_plugin()])
    create_authfn(config)
    assert attempted == ["open"]


@pytest.mark.asyncio
async def test_completion_refuses_transaction_without_conditional_writes(
    database, otp_auth, monkeypatch
):
    auth, delivery = otp_auth
    await _post(auth, "/auth/otp/send", email=EMAIL, purpose="verify-email")

    async def transaction_without_conditional_writes(callback):
        return await callback(SimpleNamespace())

    monkeypatch.setattr(database, "transaction", transaction_without_conditional_writes)
    refused = await _post(
        auth, "/auth/otp/verify", email=EMAIL, purpose="verify-email",
        code=delivery.codes[f"verify-email:{EMAIL}"],
    )
    assert refused.body["error"]["code"] == "AUTHFN_CONFIG_INVALID"
    assert database.storage["otp_challenges"][0]["consumedAt"] is None
    assert database.storage["users"][0]["emailVerifiedAt"] is None


def _before_transaction(database, monkeypatch, change_user):
    transaction = database.transaction

    async def transaction_with_current_user(callback):
        await change_user()
        return await transaction(callback)

    monkeypatch.setattr(database, "transaction", transaction_with_current_user)


async def _set_disabled(database, disabled):
    return await database.update(
        model="users",
        where=[{"field": "id", "operator": "eq", "value": USER_ID}],
        data={"metadata": {"disabled": disabled}},
        namespace="authfn",
    )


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
@pytest.mark.parametrize("disable_at_write", [False, True], ids=["before-verification", "before-write"])
async def test_email_code_refuses_disabled_user_until_flag_is_cleared(
    database, otp_auth, monkeypatch, purpose, disable_at_write
):
    auth, delivery = otp_auth
    started = await _post(auth, "/auth/otp/send", email=EMAIL, purpose=purpose)
    assert started.status == 200
    user = database.storage["users"][0]
    user["metadata"]["disabled"] = not disable_at_write
    challenge = database.storage["otp_challenges"][0]
    code = delivery.codes[f"{purpose}:{EMAIL}"]

    invalid = await _post(auth, "/auth/otp/verify", email=EMAIL, purpose=purpose, code="000000")
    assert invalid.body["error"]["code"] == "AUTHFN_OTP_INVALID"
    attempts_before = challenge["attemptCount"]
    with monkeypatch.context() as patch:
        if disable_at_write:
            _before_transaction(database, patch, lambda: _set_disabled(database, True))
        refused = await _post(auth, "/auth/otp/verify", email=EMAIL, purpose=purpose, code=code)
    challenge = database.storage["otp_challenges"][0]
    user = database.storage["users"][0]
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
async def test_email_code_preserves_failed_attempt_when_completion_rolls_back(
    database, otp_auth, monkeypatch
):
    auth, delivery = otp_auth
    purpose = "sign-in"
    await _post(auth, "/auth/otp/send", email=EMAIL, purpose=purpose)
    code = delivery.codes[f"{purpose}:{EMAIL}"]
    path = "/auth/otp/verify"
    update_many = database.update_many

    async def before_write():
        invalid = await _post(auth, path, email=EMAIL, purpose=purpose, code="000000")
        assert invalid.body["error"]["code"] == "AUTHFN_OTP_INVALID"

    async def unconfirmed_claim(model, where, data, namespace):
        count = await update_many(model=model, where=where, data=data, namespace=namespace)
        if model == "otp_challenges" and data.get("consumedAt") is not None and count == 1:
            return -1
        return count

    with monkeypatch.context() as patch:
        _before_transaction(database, patch, before_write)
        patch.setattr(database, "update_many", unconfirmed_claim)
        refused = await _post(auth, path, email=EMAIL, purpose=purpose, code=code)

    assert refused.body["error"]["code"] == "AUTHFN_OTP_REPLAYED"
    challenge = database.storage["otp_challenges"][0]
    assert challenge["consumedAt"] is None
    assert challenge["attemptCount"] == 1
    assert database.storage.get("sessions", []) == []
    assert (await _post(auth, path, email=EMAIL, purpose=purpose, code=code)).status == 200


@pytest.mark.asyncio
async def test_email_sign_in_hooks_surround_the_database_transaction(database, otp_auth, monkeypatch):
    auth, delivery = otp_auth
    await _post(auth, "/auth/otp/send", email=EMAIL, purpose="sign-in")
    events = []
    transaction = database.transaction

    async def before(_context, payload):
        events.append("before")
        assert database.storage.get("sessions", []) == []
        return payload

    async def after(_context, _session):
        events.append("after")
        assert len(database.storage["sessions"]) == 1

    async def track_transaction(callback):
        events.append("begin")
        result = await transaction(callback)
        events.append("commit")
        return result

    auth.config.hooks = AuthFnHooks(before_session_issue=before, after_session_issue=after)
    monkeypatch.setattr(database, "transaction", track_transaction)
    result = await _post(
        auth, "/auth/otp/verify", email=EMAIL, purpose="sign-in",
        code=delivery.codes[f"sign-in:{EMAIL}"],
    )
    assert result.status == 200, result.body
    assert events == ["before", "begin", "commit", "after"]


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
    update_many = database.update_many
    claim_predicates = []

    async def claim(model, where, data, namespace):
        if model == "otp_challenges":
            claim_predicates.extend(where)
            return affected_rows
        return await update_many(model=model, where=where, data=data, namespace=namespace)

    monkeypatch.setattr(database, "update_many", claim)

    refused = await _post(
        auth,
        "/auth/otp/verify",
        email=EMAIL,
        purpose="verify-email",
        code=delivery.codes[f"verify-email:{EMAIL}"],
    )

    assert refused.body["error"]["code"] == "AUTHFN_OTP_REPLAYED"
    assert {"field": "expiresAt", "operator": "gt", "value": NOW} in claim_predicates
    assert database.storage["users"][0]["emailVerifiedAt"] is None
    assert database.storage["otp_challenges"][0]["consumedAt"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("verified", "disable_at"),
    [(False, "before"), (True, "before"), (False, "write"), (False, "removed")],
    ids=["unverified", "verified", "disabled-before-write", "removed-before-write"],
)
async def test_password_reset_refuses_disabled_user_only_if_unverified(
    database, otp_auth, monkeypatch, verified, disable_at
):
    auth, delivery = otp_auth
    user = database.storage["users"][0]
    user["metadata"]["disabled"] = disable_at == "before"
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
    async def change_user():
        if disable_at == "removed":
            database.storage["users"].clear()
        else:
            await _set_disabled(database, True)

    with monkeypatch.context() as patch:
        if disable_at != "before":
            _before_transaction(database, patch, change_user)
        completed = await _post(auth, "/auth/password/reset/complete", **body)
    if not verified:
        challenge = database.storage["otp_challenges"][0]
        credential = database.storage["password_credentials"][0]
        _assert_disabled(completed, database, challenge)
        assert credential["passwordHash"] == previous_hash
        assert user["emailVerifiedAt"] is None
        if disable_at == "removed":
            database.storage["users"] = [user]
        await _set_disabled(database, False)
        completed = await _post(auth, "/auth/password/reset/complete", **body)

    assert completed.status == 200
    assert completed.body["data"] == {"passwordUpdated": True}
    assert credential["passwordHash"] != previous_hash
    assert challenge["consumedAt"] is not None
    assert database.storage.get("sessions", []) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["totp", "recovery-code"])
@pytest.mark.parametrize("disable_at_write", [False, True], ids=["before-verification", "before-write"])
async def test_two_factor_refuses_user_disabled_after_challenge_started(
    database, monkeypatch, method, disable_at_write
):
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
    user["metadata"]["disabled"] = not disable_at_write
    path = "/auth/2fa/challenge"
    invalid = await _post(auth, path, challengeId=challenge["id"], code="not-a-code")
    assert invalid.body["error"]["code"] == "AUTHFN_2FA_INVALID_CODE"
    with monkeypatch.context() as patch:
        if disable_at_write:
            _before_transaction(database, patch, lambda: _set_disabled(database, True))
        refused = await _post(auth, path, challengeId=challenge["id"], code=code)
    challenge = database.storage["two_factor_challenges"][0]
    recovery_rows = database.storage["two_factor_recovery_codes"]
    _assert_disabled(refused, database, challenge)
    assert all(row["usedAt"] is None for row in recovery_rows)

    await _set_disabled(database, False)
    completed = await _post(auth, path, challengeId=challenge["id"], code=code)
    assert completed.status == 200
    assert completed.body["data"]["twoFactorSatisfied"] is True
    assert completed.cookies
    assert len(database.storage["sessions"]) == 1
    assert challenge["consumedAt"] is not None
    assert sum(row["usedAt"] is not None for row in recovery_rows) == (method == "recovery-code")


@pytest.fixture(params=["sqlite", "postgres"])
def sql_database(request, tmp_path):
    url = f"sqlite:///{tmp_path / 'authfn.sqlite'}"
    if request.param == "postgres":
        url = os.environ.get("AUTHFN_TEST_POSTGRES_URL")
        if not url:
            pytest.skip("AUTHFN_TEST_POSTGRES_URL is required for the PostgreSQL acceptance cases")
    sql = pytest.importorskip("sqlalchemy")
    adapter_module = pytest.importorskip("superfunctions_sqlalchemy")
    engine = sql.create_engine(url)
    metadata = sql.MetaData()
    prefix = f"authfn_test_{uuid4().hex[:12]}"
    adapter = adapter_module.create_adapter(engine, namespace_prefix=prefix)
    column_types = {
        "string": sql.String, "date": lambda: sql.DateTime(timezone=True),
        "json": sql.JSON, "number": sql.Integer, "boolean": sql.Boolean,
    }
    config = AuthFnConfig(
        database=adapter,
        plugins=[authfn_email_otp_plugin(), authfn_password_plugin(), authfn_two_factor_plugin()],
    )
    for table in get_schema(config)["schemas"]:
        sql.Table(
            f"{prefix}_authfn_{table['modelName']}", metadata,
            *[
                sql.Column(name, column_types[field["type"]](), primary_key=name == "id")
                for name, field in table["fields"].items()
            ],
        )
    try:
        metadata.create_all(engine)
        yield adapter
    finally:
        metadata.drop_all(engine)
        engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("purpose", "method"),
    [("sign-in", None), ("verify-email", None), ("reset-password", None),
     ("two-factor", "totp"), ("two-factor", "recovery-code")],
)
async def test_database_completion_refuses_user_disabled_before_write(
    sql_database, monkeypatch, purpose, method
):
    db = sql_database
    delivery = DeliveryRecorder()
    two_factor = TwoFactorPluginConfig(encryption_key_resolver=lambda _ref: TEST_2FA_KEY, now=lambda: NOW)
    config = AuthFnConfig(
        database=db, namespace="authfn",
        plugins=[
            authfn_email_otp_plugin(
                EmailOtpPluginConfig(delivery=delivery, code_generator=lambda: "123456", now=lambda: NOW)
            ),
            authfn_password_plugin(), authfn_two_factor_plugin(two_factor),
        ],
    )
    auth = create_authfn(config)
    await db.create(
        model="users", namespace="authfn",
        data={"id": USER_ID, "primaryEmail": EMAIL, "metadata": {}, "createdAt": NOW, "updatedAt": NOW},
    )
    if purpose == "two-factor":
        service = TwoFactorService(config, two_factor)
        enrollment = await service.enroll(user_id=USER_ID)
        totp = _generate_totp(enrollment["secret"], NOW)
        await service.confirm(user_id=USER_ID, code=totp)
        started = await service.begin_sign_in_challenge(user_id=USER_ID, primary_method="password")
        path = "/auth/2fa/challenge"
        body = {
            "challengeId": started["id"],
            "code": totp if method == "totp" else enrollment["recoveryCodes"][0],
        }
        challenge_model = "two_factor_challenges"
    else:
        start_path = "/auth/password/reset/start" if purpose == "reset-password" else "/auth/otp/send"
        started = await _post(auth, start_path, email=EMAIL, purpose=purpose)
        assert started.status == 200, started.body
        path = "/auth/otp/verify"
        body = {"email": EMAIL, "purpose": purpose, "code": delivery.codes[f"{purpose}:{EMAIL}"]}
        challenge_model = "otp_challenges"
        if purpose == "reset-password":
            path = "/auth/password/reset/complete"
            body["newPassword"] = "test-new-password"

    async def rows(model):
        return await db.find_many(model=model, where=[], namespace="authfn")

    with monkeypatch.context() as patch:
        _before_transaction(db, patch, lambda: _set_disabled(db, True))
        refused = await _post(auth, path, **body)
    assert refused.status == 401, refused.body
    assert refused.body["error"]["code"] == "AUTHFN_SESSION_REVOKED"
    assert refused.cookies == []
    assert (await rows(challenge_model))[0]["consumedAt"] is None
    assert (await rows("users"))[0]["emailVerifiedAt"] is None
    assert await rows("sessions") == []
    assert await rows("password_credentials") == []
    assert all(row["usedAt"] is None for row in await rows("two_factor_recovery_codes"))

    await _set_disabled(db, False)
    completed = await _post(auth, path, **body)
    assert completed.status == 200, completed.body
    assert (await rows(challenge_model))[0]["consumedAt"] is not None
    assert bool(await rows("sessions")) == (purpose in ("sign-in", "two-factor"))
    assert bool(await rows("password_credentials")) == (purpose == "reset-password")
    assert ((await rows("users"))[0]["emailVerifiedAt"] is not None) == (purpose == "verify-email")
    assert sum(row["usedAt"] is not None for row in await rows("two_factor_recovery_codes")) == (
        method == "recovery-code"
    )
