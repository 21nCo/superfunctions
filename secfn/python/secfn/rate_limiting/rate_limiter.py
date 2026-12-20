"""Rate limiting using token bucket algorithm."""

import time
from typing import Callable, Dict, Optional, Tuple, Union

from ..storage.file_storage import FileStorage
from ..types import (
    RateLimitEntry,
    RateLimitExceededError,
    RateLimitResult,
    RateLimitRule,
    RateLimitViolation,
)
from ..utils.helpers import generate_id

# "global", "perUser" and "perIP" map to a single rule; "perEndpoint" maps
# endpoint paths to rules.
RateLimitRules = Dict[str, Union[RateLimitRule, Dict[str, RateLimitRule]]]


class RateLimiterConfig:
    """Configuration for rate limiter."""

    def __init__(
        self,
        storage: FileStorage,
        rules: RateLimitRules,
        on_limit_exceeded: Optional[Callable[[RateLimitViolation], None]] = None,
    ):
        """Initialize rate limiter config.

        Args:
            storage: Storage backend
            rules: Rate limit rules (global, perUser, perIP, perEndpoint)
            on_limit_exceeded: Callback for violations
        """
        self.storage = storage
        self.rules = rules
        self.on_limit_exceeded = on_limit_exceeded


class RateLimiter:
    """Token bucket rate limiter with multiple rule types."""

    def __init__(self, config: RateLimiterConfig):
        """Initialize rate limiter.

        Args:
            config: Rate limiter configuration
        """
        self.storage = config.storage
        self.rules = config.rules
        self.on_limit_exceeded = config.on_limit_exceeded

    @staticmethod
    def _as_rule(value: object, where: str) -> RateLimitRule:
        """Accept a rule model or a plain mapping; reject anything else.

        A misconfigured rule must not be skipped silently, since that would
        leave its limit unenforced.
        """
        if isinstance(value, RateLimitRule):
            return value
        if isinstance(value, dict):
            return RateLimitRule.model_validate(value)
        raise TypeError(f"Rate limit rule {where!r} must be a RateLimitRule or a mapping")

    def _single_rule(self, name: str) -> Optional[RateLimitRule]:
        """Return the single rule configured under name, if any."""
        value = self.rules.get(name)
        # A missing or None entry disables that limit, as before.
        if value is None:
            return None
        return self._as_rule(value, name)

    async def check(
        self,
        user_id: Optional[str] = None,
        ip: str = "",
        endpoint: str = "",
    ) -> RateLimitResult:
        """Check rate limits for a request.

        Args:
            user_id: User ID (for per-user limits)
            ip: IP address (for per-IP limits)
            endpoint: Endpoint path (for per-endpoint limits)

        Returns:
            Rate limit result

        Raises:
            RateLimitExceededError: If rate limit exceeded and blocked
        """
        now = int(time.time() * 1000)

        # Check global limit
        global_rule = self._single_rule("global")
        if global_rule is not None:
            result = await self._check_rule("global", global_rule, now)
            if not result.allowed:
                await self._handle_violation("global", ip, user_id, endpoint, result)
                raise RateLimitExceededError(
                    f"Rate limit exceeded. Retry after {result.retry_after}ms"
                )

        # Check per-user limit
        user_rule = self._single_rule("perUser")
        if user_id and user_rule is not None:
            key = f"user:{user_id}"
            result = await self._check_rule(key, user_rule, now)
            if not result.allowed:
                await self._handle_violation(key, ip, user_id, endpoint, result)
                raise RateLimitExceededError(
                    f"Rate limit exceeded. Retry after {result.retry_after}ms"
                )

        # Check per-IP limit
        ip_rule = self._single_rule("perIP")
        if ip and ip_rule is not None:
            key = f"ip:{ip}"
            result = await self._check_rule(key, ip_rule, now)
            if not result.allowed:
                await self._handle_violation(key, ip, user_id, endpoint, result)
                raise RateLimitExceededError(
                    f"Rate limit exceeded. Retry after {result.retry_after}ms"
                )

        # Check per-endpoint limit
        endpoint_rules = self.rules.get("perEndpoint")
        if endpoint_rules is not None and not isinstance(endpoint_rules, dict):
            raise TypeError("Rate limit rule 'perEndpoint' must map endpoints to rules")
        if endpoint and endpoint_rules is not None:
            if endpoint in endpoint_rules:
                key = f"endpoint:{endpoint}"
                endpoint_rule = self._as_rule(endpoint_rules[endpoint], f"perEndpoint[{endpoint}]")
                result = await self._check_rule(key, endpoint_rule, now)
                if not result.allowed:
                    await self._handle_violation(key, ip, user_id, endpoint, result)
                    raise RateLimitExceededError(
                        f"Rate limit exceeded. Retry after {result.retry_after}ms"
                    )

        # Return success result (use most restrictive limit for headers)
        return RateLimitResult(
            allowed=True,
            remaining=999,  # Simplified
            resetAt=now + 60000,
        )

    async def _check_rule(
        self, key: str, rule: RateLimitRule, now: int
    ) -> RateLimitResult:
        """Check a specific rate limit rule.

        Args:
            key: Rate limit key
            rule: Rate limit rule
            now: Current timestamp

        Returns:
            Rate limit result
        """
        return await self.storage.update_rate_limit_entry(
            key, lambda entry: self._decide(key, rule, now, entry)
        )

    @staticmethod
    def _decide(
        key: str, rule: RateLimitRule, now: int, entry: Optional[RateLimitEntry]
    ) -> Tuple[Optional[RateLimitEntry], RateLimitResult]:
        """Decide one request against a rule's stored entry.

        Returns the entry to store (None leaves it unchanged) and the result.
        The storage runs this under its lock, so concurrent checks that share
        the storage cannot both consume the same remaining request.
        """
        # An active block holds until it ends, even past a window reset.
        if entry and entry.blocked and entry.blocked_until and now < entry.blocked_until:
            return None, RateLimitResult(
                allowed=False,
                remaining=0,
                resetAt=max(entry.reset_at, entry.blocked_until),
                retryAfter=entry.blocked_until - now,
                limit=rule.requests,
            )

        # No entry exists or its window has reset, create a new one
        if not entry or now >= entry.reset_at:
            new_entry = RateLimitEntry(
                key=key,
                count=1,
                resetAt=now + rule.window,
                blocked=False,
            )
            return new_entry, RateLimitResult(
                allowed=True,
                remaining=rule.requests - 1,
                resetAt=new_entry.reset_at,
            )

        # Check if limit exceeded
        if entry.count >= rule.requests:
            # Block if configured
            if rule.block_duration:
                entry.blocked = True
                entry.blocked_until = now + rule.block_duration

                return entry, RateLimitResult(
                    allowed=False,
                    remaining=0,
                    resetAt=max(entry.reset_at, entry.blocked_until),
                    retryAfter=rule.block_duration,
                    limit=rule.requests,
                )

            return None, RateLimitResult(
                allowed=False,
                remaining=0,
                resetAt=entry.reset_at,
                retryAfter=entry.reset_at - now,
                limit=rule.requests,
            )

        # Increment count
        entry.count += 1

        return entry, RateLimitResult(
            allowed=True,
            remaining=rule.requests - entry.count,
            resetAt=entry.reset_at,
            limit=rule.requests,
        )

    async def _handle_violation(
        self,
        key: str,
        ip: str,
        user_id: Optional[str],
        endpoint: str,
        result: RateLimitResult,
    ) -> None:
        """Handle a rate limit violation.

        Args:
            key: Rate limit key
            ip: IP address
            user_id: User ID
            endpoint: Endpoint
            result: Rate limit result
        """
        violation = RateLimitViolation(
            id=generate_id("violation"),
            timestamp=int(time.time() * 1000),
            key=key,
            ip=ip,
            userId=user_id,
            endpoint=endpoint,
            requestCount=result.limit or 0,
            limit=result.limit or 0,
            window=0,  # Simplified
            blocked=True,
        )

        if self.on_limit_exceeded:
            self.on_limit_exceeded(violation)
