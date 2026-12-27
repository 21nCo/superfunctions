"""Regression tests for the security fixes to the ported Python package.

Every credential-shaped value here is assembled at runtime from plainly fake
parts, so no committed literal looks like a real secret.
"""

import errno
import json
import os
import re
import socket
import stat
import string
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, List

import pytest

from secfn.access_control import AccessControl, AccessControlConfig
from secfn.rate_limiting import RateLimiter, RateLimiterConfig
from secfn.scanning import SecretScanner, SecretScannerConfig
from secfn.secrets import SecretsVault, SecretsVaultConfig
from secfn.secrets.encryption import SecretEncryption
from secfn.storage import FileStorage
from secfn.types import AccessRequest, RateLimitExceededError, RateLimitRule, SecretAccess
from secfn.utils.helpers import redact_secret, sanitize_for_log

POSIX = sys.platform != "win32"

# Assembled so no committed line carries a full PEM header or a URL with
# credentials in it.
PEM_BEGIN = "-----BEGIN " + "PRIVATE KEY-----"
PEM_END = "-----END " + "PRIVATE KEY-----"
DB_URL = "postgresql" + "://test-user:" + "test-password" + "@db.example.invalid/app"


class Clock:
    """A controllable replacement for time.time()."""

    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    fake = Clock()
    monkeypatch.setattr(time, "time", fake)
    return fake


def make_access(storage: FileStorage) -> AccessControl:
    return AccessControl(AccessControlConfig(storage=storage))


# --- 1. Resource-scoped roles -------------------------------------------------


@pytest.mark.asyncio
async def test_resource_scoped_role_does_not_authorize_request_without_resource(
    file_storage: FileStorage,
) -> None:
    access = make_access(file_storage)
    role_id = await access.create_role(name="doc-reader", permissions=["doc:read"])
    await access.assign_role("user1", role_id, resource_ids=["doc-1"])

    assert await access.check(AccessRequest(userId="user1", action="doc:read", resourceId="doc-1"))
    assert not await access.check(
        AccessRequest(userId="user1", action="doc:read", resourceId="doc-2")
    )
    assert not await access.check(AccessRequest(userId="user1", action="doc:read"))


@pytest.mark.asyncio
async def test_role_scoped_to_empty_resource_list_authorizes_nothing(
    file_storage: FileStorage,
) -> None:
    access = make_access(file_storage)
    role_id = await access.create_role(name="doc-reader", permissions=["doc:read"])
    await access.assign_role("user1", role_id, resource_ids=[])

    assert not await access.check(
        AccessRequest(userId="user1", action="doc:read", resourceId="doc-1")
    )
    assert not await access.check(AccessRequest(userId="user1", action="doc:read"))


@pytest.mark.asyncio
async def test_unscoped_role_still_authorizes_any_resource(file_storage: FileStorage) -> None:
    access = make_access(file_storage)
    role_id = await access.create_role(name="doc-reader", permissions=["doc:read"])
    await access.assign_role("user1", role_id)

    assert await access.check(AccessRequest(userId="user1", action="doc:read"))
    assert await access.check(AccessRequest(userId="user1", action="doc:read", resourceId="doc-9"))


# --- 2. Cached decisions -----------------------------------------------------


@pytest.mark.asyncio
async def test_cached_allow_ends_when_the_granting_role_expires(
    file_storage: FileStorage, clock: Clock
) -> None:
    access = make_access(file_storage)
    role_id = await access.create_role(name="editor", permissions=["doc:write"])
    expires_at = int(clock.now * 1000) + 60_000  # one minute, inside the 5-minute cache TTL
    await access.assign_role("user1", role_id, expires_at=expires_at)

    request = AccessRequest(userId="user1", action="doc:write")
    assert await access.check(request)

    clock.now += 61
    assert not await access.check(request)


@pytest.mark.asyncio
async def test_cache_keys_do_not_collide_on_separator_characters(
    file_storage: FileStorage,
) -> None:
    access = make_access(file_storage)
    role_id = await access.create_role(name="reader", permissions=["doc:read"])
    await access.assign_role("u", role_id, resource_ids=["x:y"])

    # ("u", "doc:read", "x:y") and ("u:doc", "read:x", "y") join to the same
    # colon-separated string.
    assert await access.check(AccessRequest(userId="u", action="doc:read", resourceId="x:y"))
    assert not await access.check(AccessRequest(userId="u:doc", action="read:x", resourceId="y"))


# --- 3. Scanner output -------------------------------------------------------


async def scan_text(tmp_path: Path, storage: FileStorage, text: str) -> List[Any]:
    target = tmp_path / "src" / "config.txt"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text)
    scanner = SecretScanner(SecretScannerConfig(storage=storage))
    return await scanner.scan_file(str(target))


@pytest.mark.asyncio
async def test_scan_results_never_carry_the_raw_secret(
    tmp_path: Path, file_storage: FileStorage
) -> None:
    results = await scan_text(tmp_path, file_storage, f"before\nDATABASE_URL={DB_URL}\nafter\n")

    assert results, "the connection string should be detected"
    for result in results:
        dumped = json.dumps(result.model_dump(by_alias=True))
        assert "test-password" not in dumped
        assert "test-password" not in repr(result)
        assert result.match == result.redacted_match
        assert "before" in result.context and "after" in result.context


@pytest.mark.asyncio
async def test_scan_context_redacts_neighbouring_and_entropy_rejected_matches(
    tmp_path: Path, file_storage: FileStorage
) -> None:
    low_entropy_key = "a" * 40  # matches the generic API-key rule, fails its entropy floor
    text = f"DATABASE_URL={DB_URL}\napi_key={low_entropy_key}\n{PEM_BEGIN}\ntest-private-key-body\n"

    results = await scan_text(tmp_path, file_storage, text)

    assert results
    for result in results:
        assert "test-password" not in result.context
        assert low_entropy_key not in result.context
        assert "test-private-key-body" not in result.context


@pytest.mark.asyncio
async def test_scan_context_redacts_a_captured_value_seen_elsewhere(
    tmp_path: Path, file_storage: FileStorage
) -> None:
    key = string.ascii_letters[:36]
    text = f"API_KEY={key}\nprint('{key}')\n"

    results = await scan_text(tmp_path, file_storage, text)

    assert results
    for result in results:
        assert key not in result.context
        assert key not in repr(result)


@pytest.mark.asyncio
async def test_scan_context_redacts_a_connection_string_password_seen_elsewhere(
    tmp_path: Path, file_storage: FileStorage
) -> None:
    short_url = "postgresql" + "://test-user:" + "test-pw" + "@db.example.invalid/app"
    encoded_url = "postgresql" + "://test-user:" + "test%40pw" + "@db.example.invalid/app"
    text = (
        f"DATABASE_URL={DB_URL}\nDB_PASSWORD=test-password\nURL2={short_url}\nPW2=test-pw\n"
        f"URL3={encoded_url}\nPW3=test@pw\n"
    )

    results = await scan_text(tmp_path, file_storage, text)

    assert len(results) == 3
    for result in results:
        assert "test-password" not in result.context
        assert "test-pw" not in result.context
        assert "test@pw" not in result.context
        assert "test%40pw" not in result.context


@pytest.mark.asyncio
async def test_scan_context_redacts_an_occurrence_crossing_the_window_edge(
    tmp_path: Path, file_storage: FileStorage
) -> None:
    from secfn.types import SecretPattern, Severity

    pattern = SecretPattern(
        name="Two-line test token",
        pattern=r"token:\n([a-z-]+\n[a-z-]+)",
        description="test",
        severity=Severity.HIGH,
    )
    value = "first-half-of-test-token\nsecond-half-of-test-token"
    # The finding starts on line 5, so its context starts at line 3; the
    # bare value on lines 2-3 crosses that edge.
    text = f"line 1\n{value}\nline 4\ntoken:\n{value}\n"
    target = tmp_path / "config.txt"
    target.write_text(text)
    scanner = SecretScanner(SecretScannerConfig(storage=file_storage, patterns=[pattern]))

    [result] = await scanner.scan_file(str(target))

    assert "first-half-of-test-token" not in result.context
    assert "second-half-of-test-token" not in result.context


@pytest.mark.asyncio
async def test_scan_context_keeps_line_positions(tmp_path: Path, file_storage: FileStorage) -> None:
    text = "".join(f"line {n}\n" for n in range(1, 6)) + f"url={DB_URL}\n" + "line 7\nline 8\n"

    [result] = await scan_text(tmp_path, file_storage, text)

    assert result.line == 6
    assert result.context.split("\n") == ["line 4", "line 5", "url=[redacted]", "line 7", "line 8"]


@pytest.mark.skipif(not POSIX, reason="symlinks need POSIX permissions")
@pytest.mark.asyncio
async def test_directory_scan_skips_symlinks_out_of_the_root(
    tmp_path: Path, file_storage: FileStorage
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    # A scheme every revision of the default patterns detects.
    mysql_url = "mysql" + "://test-user:" + "test-password" + "@db.example.invalid/app"
    (outside / "secret.env").write_text(f"DATABASE_URL={mysql_url}\n")
    root = tmp_path / "root"
    root.mkdir()
    (root / "linked.env").symlink_to(outside / "secret.env")
    (root / "linked-dir").symlink_to(outside, target_is_directory=True)

    scanner = SecretScanner(SecretScannerConfig(storage=file_storage))

    assert await scanner.scan_directory(str(outside)), "the target itself must be detected"
    assert await scanner.scan_directory(str(root)) == []
    assert await scanner.scan_directory(str(root), recursive=False) == []


# --- 6. Patterns -------------------------------------------------------------


@pytest.mark.parametrize(
    ("label", "text"),
    [
        ("pkcs8 private key", f"{PEM_BEGIN}\ntest-private-key-body\n{PEM_END}\n"),
        (
            "pgp private key block",
            "-----BEGIN PGP " + "PRIVATE KEY BLOCK-----\ntest-private-key-body\n",
        ),
        ("postgresql url", f"url={DB_URL}\n"),
        ("redis url", "url=" + "redis" + "://test-user:test-password@cache.example.invalid:6379\n"),
        ("uppercase scheme", "url=" + "POSTGRES" + "://test-user:test-password@db.example.invalid\n"),
        ("uppercase api key name", "API_KEY=" + string.ascii_letters[:36] + "\n"),
    ],
)
@pytest.mark.asyncio
async def test_default_patterns_detect_common_secret_kinds(
    tmp_path: Path, file_storage: FileStorage, label: str, text: str
) -> None:
    results = await scan_text(tmp_path, file_storage, text)

    assert results, f"{label} should be detected"


# --- 5. Vault audit ----------------------------------------------------------


class FailingAuditStorage(FileStorage):
    """File storage whose audit writes fail on demand."""

    fail_audit = False

    async def log_secret_access(self, access: SecretAccess) -> None:
        if self.fail_audit:
            raise OSError("audit store unavailable")
        await super().log_secret_access(access)


class FailingWriteStorage(FileStorage):
    """File storage whose secret writes and deletes fail on demand."""

    fail_writes = False

    async def save_secret(self, secret: Any) -> None:
        if self.fail_writes:
            raise OSError("secret store unavailable")
        await super().save_secret(secret)

    async def delete_secret(self, secret_id: str) -> None:
        if self.fail_writes:
            raise OSError("secret store unavailable")
        await super().delete_secret(secret_id)


def make_vault(storage: FileStorage, master_key: str) -> SecretsVault:
    return SecretsVault(SecretsVaultConfig(storage=storage, master_key=master_key))


@pytest.mark.asyncio
async def test_vault_changes_nothing_when_the_audit_write_fails(
    temp_storage_path: str, master_key: str
) -> None:
    storage = FailingAuditStorage(temp_storage_path)
    vault = make_vault(storage, master_key)
    await vault.set("existing", "test-value-one")
    storage.fail_audit = True

    with pytest.raises(OSError):
        await vault.set("new-key", "test-value-two")
    assert await storage.get_secret_by_key("new-key") is None

    with pytest.raises(OSError):
        await vault.set("existing", "test-value-three")
    with pytest.raises(OSError):
        await vault.rotate("existing", "test-value-four")
    with pytest.raises(OSError):
        await vault.delete("existing")
    with pytest.raises(OSError):
        await vault.get("existing")

    storage.fail_audit = False
    assert await vault.get("existing") == "test-value-one"
    stored = await storage.get_secret_by_key("existing")
    assert stored is not None and stored.version == 1
    assert stored.access_count == 1  # only the successful read above counted


@pytest.mark.asyncio
async def test_vault_removes_its_audit_record_when_the_change_fails(
    temp_storage_path: str, master_key: str
) -> None:
    storage = FailingWriteStorage(temp_storage_path)
    vault = make_vault(storage, master_key)
    secret_id = await vault.set("existing", "test-value-one")
    before = await storage.get_secret_access_log(secret_id)
    storage.fail_writes = True

    with pytest.raises(OSError):
        await vault.rotate("existing", "test-value-two")
    with pytest.raises(OSError):
        await vault.delete("existing")
    with pytest.raises(OSError):
        await vault.set("other", "test-value-three")

    storage.fail_writes = False
    assert await storage.get_secret_access_log(secret_id) == before
    assert await storage.find("secret_access") == [
        access.model_dump(by_alias=True) for access in before
    ]


# --- Encryption ----------------------------------------------------------------


@pytest.mark.asyncio
async def test_encryption_uses_a_random_salt_per_record(master_key: str) -> None:
    encryption = SecretEncryption()

    first = json.loads(await encryption.encrypt("test-value", master_key))
    second = json.loads(await encryption.encrypt("test-value", master_key))

    assert first["v"] == 2
    assert first["iterations"] >= 210_000
    assert first["salt"] != second["salt"]
    assert len(bytes.fromhex(first["salt"])) >= 16


@pytest.mark.asyncio
async def test_encryption_still_reads_version_one_payloads(master_key: str) -> None:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

    key = PBKDF2HMAC(
        algorithm=hashes.SHA256(), length=32, salt=b"secfn-salt-v1", iterations=100_000
    ).derive(master_key.encode("utf-8"))
    nonce = bytes(12)
    legacy = json.dumps(
        {"nonce": nonce.hex(), "ciphertext": AESGCM(key).encrypt(nonce, b"test-value", None).hex()}
    )

    assert await SecretEncryption().decrypt(legacy, master_key) == "test-value"


# --- Log helpers ---------------------------------------------------------------


@pytest.mark.parametrize("value", ["hunter2", "test-pw", "abcdefgh"])
def test_redact_secret_hides_short_values_completely(value: str) -> None:
    redacted = redact_secret(value)

    assert value[:2] not in redacted
    assert set(redacted) == {"*"}


def test_sanitize_for_log_redacts_credential_field_variants_at_any_depth() -> None:
    data = {
        "api_key": "test-api-key",
        "masterKey": "test-master-key",
        "master_key": "test-master-key",
        "Access-Token": "test-access-token",
        "client_secret": "test-client-secret",
        "user": "test-user",
        "items": [{"password": "test-password", "name": "kept"}, "plain"],
        "nested": {"refreshToken": "test-refresh-token", "deeper": [[{"apiKey": "test-key"}]]},
    }

    sanitized = sanitize_for_log(data)
    dumped = json.dumps(sanitized)

    for value in [
        "test-api-key",
        "test-master-key",
        "test-access-token",
        "test-client-secret",
        "test-password",
        "test-refresh-token",
        "test-key",
    ]:
        assert value not in dumped
    assert sanitized["user"] == "test-user"
    assert sanitized["items"][0]["name"] == "kept"
    assert sanitized["items"][1] == "plain"


# --- File storage --------------------------------------------------------------


@pytest.mark.skipif(not POSIX, reason="POSIX permission bits")
@pytest.mark.asyncio
async def test_file_storage_creates_owner_only_files(tmp_path: Path) -> None:
    base = tmp_path / "store"
    storage = FileStorage(str(base))
    await storage.save("secrets", "id-1", {"value": "test-value"})

    assert stat.S_IMODE(base.stat().st_mode) == 0o700
    for path in base.iterdir():
        assert stat.S_IMODE(path.stat().st_mode) & 0o077 == 0, path.name


@pytest.mark.asyncio
async def test_file_storage_keeps_concurrent_writers_updates(tmp_path: Path) -> None:
    import multiprocessing

    base = str(tmp_path / "store")
    FileStorage(base)
    context = multiprocessing.get_context("spawn")
    workers = [context.Process(target=_write_many, args=(base, n)) for n in range(4)]
    try:
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=60)
            assert worker.exitcode == 0
    finally:
        _reap(workers)

    items = await FileStorage(base).find("events")
    assert len(items) == 4 * 25


def _reap(workers: List[Any]) -> None:
    """Stop any worker still running so a failed test cannot hang pytest."""
    for worker in workers:
        if worker.is_alive():
            worker.terminate()
        if worker.pid is not None:
            worker.join(timeout=10)


def _write_many(base: str, worker: int) -> None:
    import asyncio

    storage = FileStorage(base)

    async def run() -> None:
        for n in range(25):
            await storage.save("events", f"w{worker}-{n}", {"n": n})

    asyncio.run(run())


@pytest.mark.asyncio
async def test_rate_limit_counts_are_not_lost_across_processes(tmp_path: Path) -> None:
    import multiprocessing

    base = str(tmp_path / "store")
    FileStorage(base)
    context = multiprocessing.get_context("spawn")
    queue = context.Queue()
    workers = [context.Process(target=_hit_limit, args=(base, queue)) for _ in range(4)]
    try:
        for worker in workers:
            worker.start()
        allowed = sum(queue.get(timeout=60) for _ in workers)
        for worker in workers:
            worker.join(timeout=60)
            assert worker.exitcode == 0
    finally:
        _reap(workers)

    assert allowed == 10


def _hit_limit(base: str, queue: Any) -> None:
    import asyncio

    limiter = RateLimiter(
        RateLimiterConfig(
            storage=FileStorage(base),
            rules={"perUser": RateLimitRule(requests=10, window=60_000)},
        )
    )

    async def run() -> int:
        allowed = 0
        for _ in range(10):
            try:
                await limiter.check(user_id="test-user")
            except RateLimitExceededError:
                continue
            allowed += 1
        return allowed

    queue.put(asyncio.run(run()))


def test_package_gitignore_covers_the_default_storage_directory() -> None:
    ignore = (Path(__file__).resolve().parent.parent / ".gitignore").read_text().splitlines()

    assert ".secfn/" in ignore


def test_example_does_not_print_retrieved_secret_values() -> None:
    example = (Path(__file__).resolve().parent.parent / "examples" / "basic_usage.py").read_text()

    assert "db_url or ''" not in example
    assert "(db_url" not in example.replace("db_url is not None", "")


# --- Remaining release fixes ---------------------------------------------------


@pytest.mark.asyncio
async def test_rate_limit_block_outlasts_the_window_reset(tmp_path: Path, clock: Clock) -> None:
    rule = RateLimitRule(requests=1, window=1_000, blockDuration=5_000)
    limiter = RateLimiter(
        RateLimiterConfig(storage=FileStorage(str(tmp_path)), rules={"global": rule})
    )

    await limiter.check()
    with pytest.raises(RateLimitExceededError, match="5000ms"):
        await limiter.check()
    stored = await limiter.storage.get_rate_limit_entry("global")
    assert stored is not None and stored.blocked_until == stored.reset_at + 4_000

    clock.now += 1.5  # the window has reset; the block has not ended
    with pytest.raises(RateLimitExceededError, match="3500ms"):
        await limiter.check()

    clock.now += 3.6  # the block has ended
    await limiter.check()


def _make_loose(path: Path, mode: int = 0o644) -> Path:
    path.write_text("{}")
    path.chmod(mode)
    return path


def test_rate_limit_results_report_the_block_end_as_reset() -> None:
    from secfn.types import RateLimitEntry

    rule = RateLimitRule(requests=1, window=1_000, blockDuration=5_000)
    entry = RateLimitEntry(key="global", count=1, resetAt=1_000, blocked=False)

    stored, starting = RateLimiter._decide("global", rule, 0, entry)
    assert stored is not None and stored.blocked_until == 5_000
    assert (starting.allowed, starting.reset_at, starting.retry_after) == (False, 5_000, 5_000)

    _, during = RateLimiter._decide("global", rule, 1_500, stored)
    assert (during.allowed, during.reset_at, during.retry_after) == (False, 5_000, 3_500)

    fresh, after = RateLimiter._decide("global", rule, 5_000, stored)
    assert after.allowed and fresh is not None and not fresh.blocked


@pytest.mark.skipif(not POSIX, reason="POSIX permission bits")
def test_file_storage_tightens_an_existing_directory_and_its_own_files(tmp_path: Path) -> None:
    base = tmp_path / "store"
    base.mkdir()
    base.chmod(0o755)
    own = ["secrets.json", "secrets.lock", "secret_access.json", ".events.abc12345.tmp"]
    for name in own:
        _make_loose(base / name)
    unrelated = _make_loose(base / "settings.json")
    outside = _make_loose(tmp_path / "outside.json")
    (base / "events.json").symlink_to(outside)

    FileStorage(str(base))

    assert stat.S_IMODE(base.stat().st_mode) == 0o700
    for name in own:
        assert stat.S_IMODE((base / name).stat().st_mode) == 0o600, name
    assert stat.S_IMODE(unrelated.stat().st_mode) == 0o644, "other files are not touched"
    assert stat.S_IMODE(outside.stat().st_mode) == 0o644, "a symlink's target is not touched"


@pytest.mark.skipif(not POSIX, reason="POSIX permission bits")
def test_file_storage_through_a_symlinked_path_tightens_files_not_the_directory(
    tmp_path: Path,
) -> None:
    target = tmp_path / "target"
    target.mkdir()
    target.chmod(0o755)
    secrets_file = _make_loose(target / "secrets.json")
    (tmp_path / "link").symlink_to(target, target_is_directory=True)

    with pytest.warns(UserWarning, match="accessible to other users"):
        FileStorage(str(tmp_path / "link"))

    assert stat.S_IMODE(target.stat().st_mode) == 0o755
    assert stat.S_IMODE(secrets_file.stat().st_mode) == 0o600


@pytest.mark.skipif(not POSIX, reason="POSIX permission bits")
def test_file_storage_refuses_a_hard_linked_storage_file(tmp_path: Path) -> None:
    base = tmp_path / "store"
    base.mkdir(mode=0o700)
    outside = _make_loose(tmp_path / "outside.json")
    os.link(outside, base / "secrets.json")

    with pytest.raises(PermissionError, match="hard link"):
        FileStorage(str(base))
    assert stat.S_IMODE(outside.stat().st_mode) == 0o644


@pytest.mark.skipif(not POSIX, reason="POSIX filesystem sockets")
def test_file_storage_skips_socket_during_permission_sweep(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    socket_path = tmp_path / "events.lock"
    regular = _make_loose(tmp_path / "secrets.json")
    monkeypatch.chdir(tmp_path)
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(socket_path.name)
        socket_path.chmod(0o644)

        FileStorage(str(tmp_path))

        assert stat.S_ISSOCK(socket_path.stat().st_mode)
        assert stat.S_IMODE(socket_path.stat().st_mode) == 0o644
        assert stat.S_IMODE(regular.stat().st_mode) == 0o600


@pytest.mark.skipif(not POSIX, reason="POSIX no-follow opens")
@pytest.mark.parametrize(
    ("open_errno", "failures", "expected_attempts", "error_message"),
    [
        (errno.ELOOP, 1, 2, None),
        (errno.ELOOP, 3, 3, "kept changing"),
        (errno.EACCES, 1, 1, "test entry open failure"),
    ],
    ids=["retry-succeeds", "retry-exhausted", "permission-denied"],
)
def test_file_storage_handles_permission_sweep_open_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    open_errno: int,
    failures: int,
    expected_attempts: int,
    error_message: str | None,
) -> None:
    regular = _make_loose(tmp_path / "events.json")
    real_open = os.open
    attempts = 0

    def open_entry(
        path: Any, flags: int, mode: int = 0o777, *, dir_fd: int | None = None
    ) -> int:
        nonlocal attempts
        if path == regular.name and dir_fd is not None:
            attempts += 1
            if attempts <= failures:
                raise OSError(open_errno, "test entry open failure")
        return real_open(path, flags, mode, dir_fd=dir_fd)

    monkeypatch.setattr(os, "open", open_entry)

    if error_message is None:
        FileStorage(str(tmp_path))
        assert stat.S_IMODE(regular.stat().st_mode) == 0o600
    else:
        with pytest.raises(PermissionError, match=error_message) as error:
            FileStorage(str(tmp_path))
        if open_errno == errno.EACCES:
            assert error.value.errno == errno.EACCES
        assert stat.S_IMODE(regular.stat().st_mode) == 0o644

    assert attempts == expected_attempts


@pytest.mark.skipif(not POSIX, reason="symlinks need POSIX permissions")
@pytest.mark.parametrize(
    ("suffix", "recursive"), [("", True), ("/", False), ("/nested", True), ("/nested", False)]
)
@pytest.mark.asyncio
async def test_directory_scan_rejects_symlinks_in_the_root_path(
    tmp_path: Path, file_storage: FileStorage, suffix: str, recursive: bool
) -> None:
    target = tmp_path / "target"
    (target / "nested").mkdir(parents=True)
    link = tmp_path / "linked-root"
    link.symlink_to(target, target_is_directory=True)
    scanner = SecretScanner(SecretScannerConfig(storage=file_storage))

    with pytest.raises(ValueError, match="symlink"):
        await scanner.scan_directory(str(link) + suffix, recursive=recursive)


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS system directory aliases")
@pytest.mark.parametrize("temp_parent", ["/tmp", "/var/tmp"])
@pytest.mark.parametrize("linked_ancestor", [False, True])
@pytest.mark.asyncio
async def test_directory_scan_checks_local_ancestors_under_macos_temp_paths(
    file_storage: FileStorage, temp_parent: str, linked_ancestor: bool
) -> None:
    scanner = SecretScanner(SecretScannerConfig(storage=file_storage))
    with tempfile.TemporaryDirectory(prefix="secfn-scan-", dir=temp_parent) as scratch:
        tree = Path(scratch) / "tree"
        root = tree / "nested"
        root.mkdir(parents=True)
        source = root / "config.txt"
        source.write_text(f"DATABASE_URL={DB_URL}\n")

        if linked_ancestor:
            alias = Path(scratch) / "alias"
            alias.symlink_to(tree, target_is_directory=True)
            expected = Path(scratch).resolve() / "alias"
            with pytest.raises(ValueError, match=f"{re.escape(str(expected))} is a symlink"):
                await scanner.scan_directory(str(alias / "nested"))
        else:
            [finding] = await scanner.scan_directory(str(root))
            assert finding.file == str(source)


@pytest.mark.parametrize(
    "name",
    [
        "Proxy-Authorization",
        "Set-Cookie",
        "databaseConnectionString",
        "secretValue",
        "new_value",
    ],
)
def test_sanitize_for_log_redacts_compound_credential_names(name: str) -> None:
    sanitized = sanitize_for_log({name: "test-credential-value", "nested": [{name: "test-nested"}]})

    assert "test-credential-value" not in json.dumps(sanitized)
    assert "test-nested" not in json.dumps(sanitized)


@pytest.mark.parametrize("concurrent", ["rotate", "delete", "set"])
@pytest.mark.asyncio
async def test_vault_read_keeps_a_concurrent_change(
    temp_storage_path: str, master_key: str, monkeypatch: pytest.MonkeyPatch, concurrent: str
) -> None:
    vault = make_vault(FileStorage(temp_storage_path), master_key)
    other = make_vault(FileStorage(temp_storage_path), master_key)
    await vault.set("shared", "test-value-one")
    decrypt = vault.encryption.decrypt

    async def decrypt_then_change(payload: str, key: str) -> str:
        plaintext = await decrypt(payload, key)
        if concurrent == "rotate":
            await other.rotate("shared", "test-value-two")
        elif concurrent == "delete":
            await other.delete("shared")
        else:
            await other.set("shared", "test-value-two")
        return plaintext

    monkeypatch.setattr(vault.encryption, "decrypt", decrypt_then_change)

    assert await vault.get("shared") == "test-value-one"

    monkeypatch.setattr(vault.encryption, "decrypt", decrypt)
    if concurrent == "delete":
        assert await vault.storage.get_secret_by_key("shared") is None
    else:
        assert await vault.get("shared") == "test-value-two"
        stored = await vault.storage.get_secret_by_key("shared")
        assert stored is not None and stored.version == 2


@pytest.mark.asyncio
async def test_vault_read_normalizes_a_stored_access_count(
    temp_storage_path: str, master_key: str
) -> None:
    storage = FileStorage(temp_storage_path)
    vault = make_vault(storage, master_key)
    secret_id = await vault.set("shared", "test-value-one")

    def coerce(items: Any) -> Any:
        record = items[secret_id]
        del record["accessCount"]
        record["access_count"] = "7"
        return True, None

    storage.modify("secrets", coerce)

    assert await vault.get("shared") == "test-value-one"
    stored = await storage.get_secret_by_key("shared")
    assert stored is not None and stored.access_count == 8


@pytest.mark.asyncio
async def test_vault_read_preserves_fields_outside_access_tracking(
    file_storage: FileStorage, master_key: str, clock: Clock
) -> None:
    vault = make_vault(file_storage, master_key)
    secret_id = await vault.set("shared", "test-value")
    original = await file_storage.get("secrets", secret_id)
    assert original is not None
    original["extension"] = {"label": "test-label"}
    original["created_at"] = original.pop("createdAt")
    await file_storage.save("secrets", secret_id, original)

    assert await vault.get("shared") == "test-value"

    assert await file_storage.get("secrets", secret_id) == {
        **original,
        "lastAccessed": int(clock.now * 1000),
        "accessCount": 1,
    }


@pytest.mark.asyncio
async def test_vault_keeps_the_latest_access_timestamp(
    file_storage: FileStorage, master_key: str, clock: Clock
) -> None:
    vault = make_vault(file_storage, master_key)
    await vault.set("shared", "test-value")
    await vault.get("shared")
    latest = int(clock.now * 1000)

    clock.now -= 1
    await vault.get("shared")

    stored = await file_storage.get_secret_by_key("shared")
    assert stored is not None
    assert stored.last_accessed == latest
    assert stored.access_count == 2


class FailingCleanupStorage(FailingWriteStorage):
    """File storage whose secret writes and audit-record deletes both fail."""

    async def delete(self, collection: str, id: str) -> None:
        if collection == "secret_access":
            raise OSError("audit cleanup unavailable")
        await super().delete(collection, id)


@pytest.mark.asyncio
async def test_vault_logs_a_failed_audit_cleanup(
    temp_storage_path: str, master_key: str, caplog: pytest.LogCaptureFixture
) -> None:
    storage = FailingCleanupStorage(temp_storage_path)
    vault = make_vault(storage, master_key)
    await vault.set("existing", "test-value-one")
    storage.fail_writes = True

    with caplog.at_level("ERROR", logger="secfn"), pytest.raises(OSError, match="secret store"):
        await vault.rotate("existing", "test-value-two")

    [record] = [r for r in caplog.records if r.levelname == "ERROR"]
    assert "audit record" in record.getMessage()
    assert record.args == ()


@pytest.mark.asyncio
async def test_file_storage_syncs_data_before_replacing_a_collection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    storage = FileStorage(str(tmp_path / "store"))
    calls: List[str] = []
    real_fsync, real_replace = os.fsync, os.replace

    def fsync(fd: int) -> None:
        calls.append("fsync")
        real_fsync(fd)

    def replace(src: str, dst: str) -> None:
        calls.append("replace")
        real_replace(src, dst)

    monkeypatch.setattr(os, "fsync", fsync)
    monkeypatch.setattr(os, "replace", replace)

    await storage.save("events", "id-1", {"n": 1})

    assert "replace" in calls
    assert "fsync" in calls[: calls.index("replace")]


@pytest.mark.skipif(not POSIX, reason="POSIX directory sync")
@pytest.mark.parametrize("operation", ["fsync", "close"])
@pytest.mark.asyncio
async def test_file_storage_keeps_committed_write_after_directory_sync_error(
    file_storage: FileStorage, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    original = getattr(os, operation)
    failed = False

    def fail_on_directory(fd: int) -> None:
        nonlocal failed
        if not stat.S_ISDIR(os.fstat(fd).st_mode):
            original(fd)
            return
        if operation == "close":
            original(fd)
        failed = True
        raise OSError("test directory descriptor failure")

    with monkeypatch.context() as patch:
        patch.setattr(os, operation, fail_on_directory)
        await file_storage.save("events", "id-1", {"n": 1})

    assert failed
    assert await file_storage.get("events", "id-1") == {"n": 1}


@pytest.mark.asyncio
async def test_scan_context_redacts_a_long_url_password_inside_other_words(
    tmp_path: Path, file_storage: FileStorage
) -> None:
    text = f"DATABASE_URL={DB_URL}\nlabel=prefixtest-passwordsuffix\n"

    [result] = await scan_text(tmp_path, file_storage, text)

    assert "test-password" not in result.context


def test_redaction_marks_only_segments_with_secret_text() -> None:
    from secfn.scanning.redaction import redact_spans

    content = "key=test-value\nnext line\n"
    start = content.index("test-value")
    ending_at_break = redact_spans(content, [(start, content.index("\n") + 1)])
    starting_at_break = redact_spans("first\nsecond\n", [(5, 12)])

    assert ending_at_break == "key=[redacted]\nnext line\n"
    assert starting_at_break == "first\n[redacted]\n"
    assert ending_at_break.count("\n") == content.count("\n")
