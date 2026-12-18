"""Rate limiter rule configuration."""

from pathlib import Path

import pytest

from secfn.rate_limiting.rate_limiter import RateLimiter, RateLimiterConfig
from secfn.storage.file_storage import FileStorage
from secfn.types import RateLimitExceededError, RateLimitRule


def limiter(tmp_path: Path, rules: dict) -> RateLimiter:
    return RateLimiter(RateLimiterConfig(storage=FileStorage(str(tmp_path)), rules=rules))


async def test_plain_mapping_rules_are_enforced(tmp_path: Path) -> None:
    rate_limiter = limiter(tmp_path, {"global": {"requests": 1, "window": 60_000}})

    await rate_limiter.check(ip="127.0.0.1")
    with pytest.raises(RateLimitExceededError):
        await rate_limiter.check(ip="127.0.0.1")


async def test_endpoint_rules_accept_mappings(tmp_path: Path) -> None:
    rate_limiter = limiter(tmp_path, {"perEndpoint": {"/login": {"requests": 1, "window": 60_000}}})

    await rate_limiter.check(endpoint="/login")
    with pytest.raises(RateLimitExceededError):
        await rate_limiter.check(endpoint="/login")


async def test_misconfigured_rules_are_rejected_instead_of_skipped(tmp_path: Path) -> None:
    with pytest.raises(TypeError):
        await limiter(tmp_path, {"perIP": ["not", "a", "rule"]}).check(ip="127.0.0.1")
    with pytest.raises(TypeError):
        await limiter(tmp_path, {"perEndpoint": [RateLimitRule(requests=1, window=60_000)]}).check(endpoint="/x")


async def test_none_rules_disable_that_limit(tmp_path: Path) -> None:
    rate_limiter = limiter(tmp_path, {"perUser": None, "perEndpoint": None})

    for _ in range(3):
        await rate_limiter.check(user_id="user-1", ip="127.0.0.1", endpoint="/login")
