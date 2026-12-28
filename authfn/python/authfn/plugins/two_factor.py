"""Two-factor plugin and service for authfn Python."""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable, Dict, List, Optional
from urllib.parse import quote

from cryptography.fernet import Fernet

from .._completion import CompletionWrite, lock_completion_user, require_completion_transaction
from ..limits import (
    AUTHFN_DATABASE_KEY_MAX_LENGTH,
    AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
    assert_database_key_length,
)
from ..types import (
    AuthFnConfig,
    AuthFnPlugin,
    AuthFnSession,
    ConfigError,
    NotFoundError,
    SessionRevokedError,
    TwoFactorInvalidCodeError,
    TwoFactorRequiredError,
    ValidationError,
)
from .api_keys import is_authfn_user_disabled

BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"


def _default_now() -> datetime:
    return datetime.now(timezone.utc)


def _create_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(8)}"


def _hash_code(code: str) -> str:
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        _normalize_code(code).encode("utf-8"),
        salt.encode("utf-8"),
        200_000,
        dklen=32,
    )
    return "$".join(["pbkdf2-sha256", "200000", salt, digest.hex()])


def _verify_code_hash(stored_hash: str, code: str, enrollment_id: Optional[str] = None) -> bool:
    normalized = _normalize_code(code)
    parts = stored_hash.split("$")
    if len(parts) == 4 and parts[0] == "pbkdf2-sha256":
        iterations = int(parts[1])
        salt = parts[2]
        expected = parts[3]
        digest = hashlib.pbkdf2_hmac(
            "sha256",
            normalized.encode("utf-8"),
            salt.encode("utf-8"),
            iterations,
            dklen=32,
        ).hex()
        return hmac.compare_digest(digest, expected)
    # Recovery codes written by the TypeScript kernel: since AUTH-32 the hash
    # is salted with the enrollment id; older codes hash the code alone.
    candidates = [hashlib.sha256(normalized.encode("utf-8")).hexdigest()]
    if enrollment_id is not None:
        candidates.append(
            hashlib.sha256(f"authfn-recovery:{enrollment_id}:{normalized}".encode("utf-8")).hexdigest()
        )
    matched = False
    for candidate in candidates:
        matched = hmac.compare_digest(stored_hash, candidate) or matched
    return matched


def _normalize_code(code: str) -> str:
    return code.replace(" ", "").replace("-", "").upper()


def _generate_secret() -> str:
    raw = secrets.token_bytes(20)
    bits = 0
    buffer = 0
    encoded = []
    for byte in raw:
        buffer = (buffer << 8) | byte
        bits += 8
        while bits >= 5:
            encoded.append(BASE32_ALPHABET[(buffer >> (bits - 5)) & 31])
            bits -= 5
    if bits > 0:
        encoded.append(BASE32_ALPHABET[(buffer << (5 - bits)) & 31])
    return "".join(encoded)


def _decode_base32(secret: str) -> bytes:
    bits = 0
    buffer = 0
    decoded: List[int] = []
    for char in secret.replace("=", "").upper():
        index = BASE32_ALPHABET.find(char)
        if index < 0:
            continue
        buffer = (buffer << 5) | index
        bits += 5
        if bits >= 8:
            decoded.append((buffer >> (bits - 8)) & 0xFF)
            bits -= 8
    return bytes(decoded)


def _generate_totp(secret: str, now: datetime, digits: int, period_seconds: int) -> str:
    counter = int(now.timestamp() // period_seconds)
    payload = counter.to_bytes(8, "big")
    digest = hmac.new(_decode_base32(secret), payload, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    binary = (
        ((digest[offset] & 0x7F) << 24)
        | ((digest[offset + 1] & 0xFF) << 16)
        | ((digest[offset + 2] & 0xFF) << 8)
        | (digest[offset + 3] & 0xFF)
    )
    return str(binary % (10**digits)).zfill(digits)


def _normalize_fernet_key(value: bytes | str) -> bytes:
    if isinstance(value, str):
        value = value.encode("utf-8")
    if len(value) == 44:
        try:
            decoded = base64.urlsafe_b64decode(value)
            if len(decoded) == 32:
                return value
        except Exception:
            pass
    digest = hashlib.sha256(value).digest()
    return base64.urlsafe_b64encode(digest)


@dataclass
class TwoFactorPluginConfig:
    issuer: str = "authfn"
    now: Any = _default_now
    challenge_ttl_seconds: int = 300
    recovery_code_count: int = 10
    digits: int = 6
    period_seconds: int = 30
    window: int = 1
    encryption_key_ref: str = "authfn-2fa"
    encryption_key_resolver: Optional[Callable[[str], bytes | str]] = None


class TwoFactorService:
    def __init__(self, config: AuthFnConfig, plugin_config: Optional[TwoFactorPluginConfig] = None):
        self.config = config
        self.plugin_config = plugin_config or TwoFactorPluginConfig()

    async def enroll(self, *, user_id: str, primary_email: Optional[str] = None) -> Dict[str, Any]:
        # Checked before anything is stored: without conditional writes a
        # confirmed enrollment could never finish a sign-in.
        self._require_conditional_writes()
        assert_database_key_length(
            user_id, "userId", AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
        )
        legacy_user = None
        if len(user_id) > AUTHFN_DATABASE_KEY_MAX_LENGTH:
            legacy_user = await self.config.database.find_one(
                model="users",
                where=[{"field": "id", "operator": "eq", "value": user_id}],
                namespace=self.config.namespace,
            )
        user_id = (
            assert_database_key_length(
                user_id, "userId", AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
            )
            if legacy_user is not None
            else assert_database_key_length(user_id, "userId")
        )
        existing = await self.config.database.find_one(
            model="two_factor_enrollments",
            where=[{"field": "userId", "operator": "eq", "value": user_id}],
            namespace=self.config.namespace,
        )
        if existing is not None and existing.get("confirmedAt") is not None:
            raise ValidationError("Two-factor authentication is already enabled")

        now = self.plugin_config.now()
        secret = _generate_secret()
        encrypted = self._cipher().encrypt(secret.encode("utf-8")).decode("utf-8")
        enrollment = {
            "id": existing["id"] if existing else _create_id("tfa"),
            "userId": user_id,
            "secretEncrypted": encrypted,
            "confirmedAt": None,
            "createdAt": existing["createdAt"] if existing else now,
            "updatedAt": now,
        }
        if existing is None:
            await self.config.database.create(
                model="two_factor_enrollments",
                data=enrollment,
                namespace=self.config.namespace,
            )
        else:
            await self.config.database.update(
                model="two_factor_enrollments",
                where=[{"field": "id", "operator": "eq", "value": existing["id"]}],
                data={
                    "secretEncrypted": encrypted,
                    "confirmedAt": None,
                    "updatedAt": now,
                },
                namespace=self.config.namespace,
            )
            await self.config.database.delete_many(
                model="two_factor_recovery_codes",
                where=[{"field": "enrollmentId", "operator": "eq", "value": existing["id"]}],
                namespace=self.config.namespace,
            )

        recovery_codes = []
        for _ in range(self.plugin_config.recovery_code_count):
            raw = secrets.token_hex(5).upper()
            recovery = f"{raw[:5]}-{raw[5:10]}"
            recovery_codes.append(recovery)
            await self.config.database.create(
                model="two_factor_recovery_codes",
                data={
                    "id": _create_id("recovery"),
                    "enrollmentId": enrollment["id"],
                    "codeHash": _hash_code(recovery),
                    "usedAt": None,
                    "createdAt": now,
                },
                namespace=self.config.namespace,
            )

        label = quote(primary_email or user_id)
        issuer = quote(self.plugin_config.issuer)
        return {
            "enrollmentId": enrollment["id"],
            "secret": secret,
            "otpauthUri": f"otpauth://totp/{issuer}:{label}?secret={secret}&issuer={issuer}&digits={self.plugin_config.digits}&period={self.plugin_config.period_seconds}",
            "recoveryCodes": recovery_codes,
        }

    async def confirm(self, *, user_id: str, code: str) -> Dict[str, Any]:
        self._require_conditional_writes()
        enrollment = await self._require_enrollment(user_id, require_confirmed=False)
        secret = self._cipher().decrypt(enrollment["secretEncrypted"].encode("utf-8")).decode("utf-8")
        if not self._verify_totp(secret, code):
            raise TwoFactorInvalidCodeError("Two-factor authentication code is invalid")
        now = self.plugin_config.now()
        await self.config.database.update(
            model="two_factor_enrollments",
            where=[{"field": "id", "operator": "eq", "value": enrollment["id"]}],
            data={"confirmedAt": now, "updatedAt": now},
            namespace=self.config.namespace,
        )
        return {"enabled": True}

    async def begin_sign_in_challenge(self, *, user_id: str, primary_method: str) -> Optional[Dict[str, Any]]:
        assert_database_key_length(
            user_id, "userId", AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
        )
        legacy_user = None
        if len(user_id) > AUTHFN_DATABASE_KEY_MAX_LENGTH:
            legacy_user = await self.config.database.find_one(
                model="users",
                where=[{"field": "id", "operator": "eq", "value": user_id}],
                namespace=self.config.namespace,
            )
        user_id = (
            assert_database_key_length(
                user_id, "userId", AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
            )
            if legacy_user is not None
            else assert_database_key_length(user_id, "userId")
        )
        if await self._find_confirmed_enrollment(user_id) is None:
            return None
        now = self.plugin_config.now()
        challenge = {
            "id": _create_id("signin_2fa"),
            "userId": user_id,
            "primaryMethod": primary_method,
            "expiresAt": now + timedelta(seconds=self.plugin_config.challenge_ttl_seconds),
            "consumedAt": None,
            "createdAt": now,
            "updatedAt": now,
        }
        await self.config.database.create(
            model="two_factor_challenges",
            data=challenge,
            namespace=self.config.namespace,
        )
        return challenge

    async def _find_confirmed_enrollment(self, user_id: str) -> Optional[Dict[str, Any]]:
        enrollment = await self.config.database.find_one(
            model="two_factor_enrollments",
            where=[{"field": "userId", "operator": "eq", "value": user_id}],
            namespace=self.config.namespace,
        )
        if enrollment is not None and enrollment.get("confirmedAt") is not None:
            return enrollment
        return None

    async def complete_sign_in_challenge(
        self,
        *,
        challenge_id: str,
        code: str,
        primary_email: Optional[str] = None,
    ) -> Dict[str, Any]:
        result, _ = await self._complete_sign_in_challenge(
            challenge_id=challenge_id, code=code, primary_email=primary_email
        )
        return result

    async def _complete_sign_in_challenge(
        self,
        *,
        challenge_id: str,
        code: str,
        primary_email: Optional[str] = None,
        prepare: Optional[Callable[[Dict[str, Any], List[str]], Awaitable[CompletionWrite]]] = None,
    ) -> tuple[Dict[str, Any], Any]:
        require_completion_transaction(self.config, "Two-factor")
        challenge = await self.config.database.find_one(
            model="two_factor_challenges",
            where=[{"field": "id", "operator": "eq", "value": challenge_id}],
            namespace=self.config.namespace,
        )
        if challenge is None:
            raise NotFoundError("Two-factor challenge not found")
        now = self.plugin_config.now()
        expires_at = challenge["expiresAt"]
        if expires_at.tzinfo is None and now.tzinfo is not None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if challenge.get("consumedAt") is not None or expires_at <= now:
            raise TwoFactorInvalidCodeError("Two-factor challenge is invalid or expired")

        enrollment = await self._require_enrollment(challenge["userId"])
        recovery_row = await self._find_unused_recovery_code(enrollment["id"], code)
        if recovery_row is None:
            secret = self._cipher().decrypt(enrollment["secretEncrypted"].encode("utf-8")).decode("utf-8")
            if not self._verify_totp(secret, code):
                raise TwoFactorInvalidCodeError("Two-factor authentication code is invalid")

        user = await self._find_sign_in_user(challenge["userId"])
        if user is None or is_authfn_user_disabled(user):
            raise SessionRevokedError("User is disabled")
        methods = [challenge["primaryMethod"], "two-factor"]
        write = await prepare(user, methods) if prepare is not None else None

        async def complete(database: Any) -> tuple[Dict[str, Any], Any]:
            current_user = await lock_completion_user(
                database, self.config.namespace, user["id"], "Two-factor"
            )
            if is_authfn_user_disabled(current_user):
                raise SessionRevokedError("User is disabled")

            claimed_at = self.plugin_config.now()
            claimed = await self._update_outcome(
                "two_factor_challenges",
                challenge_id,
                [
                    {"field": "consumedAt", "operator": "eq", "value": None},
                    {"field": "expiresAt", "operator": "gt", "value": claimed_at},
                ],
                {"consumedAt": claimed_at, "updatedAt": claimed_at},
                database=database,
            )
            if claimed != "applied":
                raise TwoFactorInvalidCodeError("Two-factor challenge is invalid or expired")
            if recovery_row is not None:
                spent = await self._spend_recovery_code(recovery_row["id"], database=database)
                if spent != "applied":
                    raise TwoFactorInvalidCodeError("Two-factor authentication code is invalid")
            session = AuthFnSession.model_validate(
                {
                    "id": _create_id("sess"),
                    "type": "session",
                    "actorType": "user",
                    "actorId": challenge["userId"],
                    "methods": methods,
                    "primaryEmail": primary_email,
                }
            )
            completed = await write(database, current_user) if write is not None else None
            return {
                "twoFactorSatisfied": True,
                "session": session,
                "usedRecoveryCode": recovery_row is not None,
            }, completed

        return await self.config.database.transaction(complete)

    async def _find_sign_in_user(self, user_id: str) -> Optional[Dict[str, Any]]:
        return await self.config.database.find_one(
            model="users",
            where=[{"field": "id", "operator": "eq", "value": user_id}],
            namespace=self.config.namespace,
        )

    async def disable(self, *, user_id: str, code: str) -> Dict[str, Any]:
        enrollment = await self._require_enrollment(user_id)
        used_recovery = await self._consume_recovery_code(enrollment["id"], code)
        if not used_recovery:
            secret = self._cipher().decrypt(enrollment["secretEncrypted"].encode("utf-8")).decode("utf-8")
            if not self._verify_totp(secret, code):
                raise TwoFactorInvalidCodeError("Two-factor authentication code is invalid")
        await self.config.database.delete_many(
            model="two_factor_recovery_codes",
            where=[{"field": "enrollmentId", "operator": "eq", "value": enrollment["id"]}],
            namespace=self.config.namespace,
        )
        await self.config.database.delete_many(
            model="two_factor_challenges",
            where=[{"field": "userId", "operator": "eq", "value": user_id}],
            namespace=self.config.namespace,
        )
        await self.config.database.delete_many(
            model="two_factor_enrollments",
            where=[{"field": "id", "operator": "eq", "value": enrollment["id"]}],
            namespace=self.config.namespace,
        )
        return {"disabled": True}

    def pending_error(self, challenge: Dict[str, Any]) -> TwoFactorRequiredError:
        return TwoFactorRequiredError(
            "Two-factor authentication required",
            {
                "challengeId": challenge["id"],
                "primaryMethod": challenge["primaryMethod"],
                "expiresAt": challenge["expiresAt"].isoformat(),
                "availableMethods": ["totp", "recovery-code"],
            },
        )

    async def _require_enrollment(
        self,
        user_id: str,
        *,
        require_confirmed: bool = True,
    ) -> Dict[str, Any]:
        enrollment = await self.config.database.find_one(
            model="two_factor_enrollments",
            where=[{"field": "userId", "operator": "eq", "value": user_id}],
            namespace=self.config.namespace,
        )
        if enrollment is None:
            raise NotFoundError("Two-factor enrollment not found")
        if require_confirmed and enrollment.get("confirmedAt") is None:
            raise NotFoundError("Two-factor enrollment not found")
        return enrollment

    async def _consume_recovery_code(self, enrollment_id: str, code: str) -> bool:
        row = await self._find_unused_recovery_code(enrollment_id, code)
        return row is not None and await self._spend_recovery_code(row["id"]) == "applied"

    async def _find_unused_recovery_code(self, enrollment_id: str, code: str) -> Optional[Dict[str, Any]]:
        rows = await self.config.database.find_many(
            model="two_factor_recovery_codes",
            where=[{"field": "enrollmentId", "operator": "eq", "value": enrollment_id}],
            order_by=[],
            namespace=self.config.namespace,
        )
        for row in rows:
            if row.get("usedAt") is None and _verify_code_hash(row["codeHash"], code, enrollment_id):
                return row
        return None

    async def _spend_recovery_code(self, row_id: str, *, database: Any = None) -> str:
        """Marks a recovery code used only while it is still unused, so two
        requests (in this kernel or the TypeScript one) cannot both spend it.
        Returns "applied", "not-applied" (confirmed no-op) or "unknown"."""
        return await self._update_outcome(
            "two_factor_recovery_codes",
            row_id,
            [{"field": "usedAt", "operator": "eq", "value": None}],
            {"usedAt": self.plugin_config.now()},
            database=database,
        )

    def _require_conditional_writes(self) -> None:
        _require_conditional_writes(self.config)

    async def _update_if_matches(
        self,
        model: str,
        row_id: str,
        guards: List[Dict[str, Any]],
        data: Dict[str, Any],
    ) -> bool:
        """Updates one row by id while ``guards`` still match, and reports
        whether this call wrote it."""
        return await self._update_outcome(model, row_id, guards, data) == "applied"

    async def _update_outcome(
        self,
        model: str,
        row_id: str,
        guards: List[Dict[str, Any]],
        data: Dict[str, Any],
        *,
        database: Any = None,
    ) -> str:
        """Conditional update through ``update_many``: "applied" for a count of
        1, "not-applied" for 0 (no row matched), "unknown" for anything else
        (a count the driver could not report), which may have applied."""
        if database is None:
            self._require_conditional_writes()
            database = self.config.database
        count = await database.update_many(
            model=model,
            where=[{"field": "id", "operator": "eq", "value": row_id}, *guards],
            data=data,
            namespace=self.config.namespace,
        )
        if isinstance(count, bool) or not isinstance(count, int):
            return "unknown"
        if count == 0:
            return "not-applied"
        return "applied" if count == 1 else "unknown"

    def _verify_totp(self, secret: str, code: str) -> bool:
        now = self.plugin_config.now()
        normalized = _normalize_code(code)
        for offset in range(-self.plugin_config.window, self.plugin_config.window + 1):
            candidate = _generate_totp(
                secret,
                now + timedelta(seconds=offset * self.plugin_config.period_seconds),
                self.plugin_config.digits,
                self.plugin_config.period_seconds,
            )
            if hmac.compare_digest(candidate, normalized):
                return True
        return False

    def _cipher(self) -> Fernet:
        resolver = self.plugin_config.encryption_key_resolver
        if resolver is None:
            raise ValidationError("Two-factor encryption_key_resolver must be configured")
        return Fernet(_normalize_fernet_key(resolver(self.plugin_config.encryption_key_ref)))


def authfn_two_factor_plugin(config: Optional[TwoFactorPluginConfig] = None) -> AuthFnPlugin:
    resolved = config or TwoFactorPluginConfig()
    plugin = AuthFnPlugin(
        name="twoFactor",
        schema_factory=lambda _cfg: [
            {
                "modelName": "two_factor_enrollments",
                "fields": {
                    "id": {
                        "type": "string",
                        "required": True,
                        "fieldName": "id",
                        "maxLength": 255,
                    },
                    "userId": {
                        "type": "string",
                        "required": True,
                        "fieldName": "user_id",
                        "maxLength": AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
                    },
                    "secretEncrypted": {
                        "type": "string",
                        "required": True,
                        "fieldName": "secret_encrypted",
                    },
                    # Same columns as the TypeScript kernel, so either kernel's
                    # schema serves both on a shared database.
                    "lastUsedCounter": {"type": "number", "required": False, "fieldName": "last_used_counter"},
                    "failedAttemptCount": {"type": "number", "required": False, "fieldName": "failed_attempt_count"},
                    "lockedUntil": {"type": "date", "required": False, "fieldName": "locked_until"},
                    "confirmedAt": {"type": "date", "required": False, "fieldName": "confirmed_at"},
                    "createdAt": {"type": "date", "required": True, "fieldName": "created_at"},
                    "updatedAt": {"type": "date", "required": True, "fieldName": "updated_at"},
                },
                "indexes": [{"name": "idx_authfn_two_factor_enrollments_user_id", "fields": ["userId"]}],
            },
            {
                "modelName": "two_factor_recovery_codes",
                "fields": {
                    "id": {
                        "type": "string",
                        "required": True,
                        "fieldName": "id",
                        "maxLength": 255,
                    },
                    "enrollmentId": {
                        "type": "string",
                        "required": True,
                        "fieldName": "enrollment_id",
                        "maxLength": 255,
                    },
                    "codeHash": {
                        "type": "string",
                        "required": True,
                        "fieldName": "code_hash",
                        "maxLength": 255,
                    },
                    "usedAt": {"type": "date", "required": False, "fieldName": "used_at"},
                    "createdAt": {"type": "date", "required": True, "fieldName": "created_at"},
                },
                "indexes": [
                    {"name": "idx_authfn_two_factor_recovery_codes_code_hash", "fields": ["codeHash"]},
                    {"name": "idx_authfn_two_factor_recovery_codes_enrollment_id", "fields": ["enrollmentId"]},
                ],
            },
            {
                "modelName": "two_factor_challenges",
                "fields": {
                    "id": {
                        "type": "string",
                        "required": True,
                        "fieldName": "id",
                        "maxLength": 255,
                    },
                    "userId": {
                        "type": "string",
                        "required": True,
                        "fieldName": "user_id",
                        "maxLength": AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
                    },
                    "primaryMethod": {"type": "string", "required": True, "fieldName": "primary_method"},
                    "expiresAt": {"type": "date", "required": True, "fieldName": "expires_at"},
                    "consumedAt": {"type": "date", "required": False, "fieldName": "consumed_at"},
                    "createdAt": {"type": "date", "required": True, "fieldName": "created_at"},
                    "updatedAt": {"type": "date", "required": True, "fieldName": "updated_at"},
                },
                "indexes": [
                    {"name": "idx_authfn_two_factor_challenges_expires_at", "fields": ["expiresAt"]},
                    {"name": "idx_authfn_two_factor_challenges_user_id", "fields": ["userId"]},
                ],
            },
        ],
        routes_factory=lambda _ctx: [
            {"method": "POST", "path": "/2fa/enroll"},
            {"method": "POST", "path": "/2fa/confirm"},
            {"method": "POST", "path": "/2fa/challenge"},
            {"method": "POST", "path": "/2fa/disable"},
        ],
    )
    plugin.validate_config = _validate_two_factor_config
    plugin._authfn_config = resolved
    return plugin


def _validate_two_factor_config(config: AuthFnConfig) -> None:
    require_completion_transaction(config, "Two-factor")


def _require_conditional_writes(config: AuthFnConfig) -> None:
    """Two-factor sign-in needs conditional writes (``update_many`` with an
    affected-row count); without them, confirmed users could not sign in."""
    if not callable(getattr(config.database, "update_many", None)):
        raise ConfigError("Two-factor needs a database adapter with update_many for conditional writes")


__all__ = [
    "TwoFactorPluginConfig",
    "TwoFactorService",
    "authfn_two_factor_plugin",
]
