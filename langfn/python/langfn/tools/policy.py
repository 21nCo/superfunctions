from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Iterable, Mapping, Optional, Sequence, Tuple

import httpx

from ..core.errors import (
    NotConfiguredError,
    ProviderAuthError,
    ToolDisabledError,
    ToolPolicyViolationError,
)

SecretProvider = Callable[[str], Optional[str]]
OutputSanitizer = Callable[[Any], Any]
SandboxExecutor = Callable[[str], Any]
SearchBackend = Callable[[str], Any]

_HEADER_NAME = re.compile(r"[-!#$%&'*+.^_`|~0-9a-zA-Z]+")
_HEADER_VALUE = re.compile(r"(?:[!-~]+(?:[ \t]+[!-~]+)*)?")


def redact_sensitive_fields(payload: Any, sensitive_keys: Sequence[str] = ("authorization", "ssn")) -> Any:
    sensitive = {key.lower() for key in sensitive_keys}
    if isinstance(payload, dict):
        return {
            key: ("***REDACTED***" if key.lower() in sensitive else redact_sensitive_fields(value, sensitive_keys))
            for key, value in payload.items()
        }
    if isinstance(payload, list):
        return [redact_sensitive_fields(item, sensitive_keys) for item in payload]
    return payload


def sanitize_output(value: Any) -> Any:
    if isinstance(value, str):
        if re.search(r"<\s*script\b", value, flags=re.IGNORECASE):
            return "safe string"
        return value
    if isinstance(value, dict):
        return {key: sanitize_output(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize_output(item) for item in value]
    return value


def resolve_secret(secret_ref: Optional[str], provider: Optional[SecretProvider]) -> Optional[str]:
    if secret_ref is None:
        return None
    if provider is None:
        raise NotConfiguredError("Secret provider is required", metadata={"secret_ref": secret_ref})
    secret = provider(secret_ref)
    if secret is None:
        raise NotConfiguredError("Required secret is missing", metadata={"secret_ref": secret_ref})
    return secret


# The HTTP client quotes a header it cannot send in its error, so both checks come before it.
def credential_header_value(value: Optional[str], name: str, provider: str) -> str:
    """Return a credential or an account value for a header. The error names the setting, not its value."""
    value = value or ""
    if not re.fullmatch(r"[!-~]*", value):
        raise ProviderAuthError(f"The {name} is not a valid header value", provider=provider)
    return value


def are_valid_headers(headers: Iterable[Tuple[str, str]]) -> bool:
    return all(_HEADER_NAME.fullmatch(name) and _HEADER_VALUE.fullmatch(value) for name, value in headers)


def enforce_outbound_policy(
    url: str,
    allow_private_network: bool = False,
    allowed_hosts: Sequence[str] = (),
    *,
    require_allowed_host: bool = False,
) -> None:
    try:
        parsed = httpx.URL(url)
    except httpx.InvalidURL as exc:
        raise ToolPolicyViolationError("Invalid API call URL") from exc
    host = parsed.raw_host.decode("ascii")
    if not host or parsed.scheme not in {"http", "https"} or parsed.userinfo:
        raise ToolPolicyViolationError("Only HTTP(S) URLs with a host and no embedded credentials are allowed")
    if require_allowed_host and parsed.scheme != "https":
        raise ToolPolicyViolationError("A request using a secret requires HTTPS")
    if any(host == allowed.lower() for allowed in allowed_hosts):
        return
    if require_allowed_host:
        raise ToolPolicyViolationError("A secret requires an explicit allowed_hosts entry", metadata={"host": host})
    if allow_private_network:
        return

    # Match the TypeScript policy: trust names and IPv6 only by explicit configuration.
    ip: ipaddress.IPv4Address | None
    try:
        ip = ipaddress.IPv4Address(host)
    except ValueError:
        ip = None
    if ip is None or not ip.is_global or ip.is_multicast or ip.is_reserved:
        raise ToolPolicyViolationError("Outbound host requires an explicit allowed_hosts entry", metadata={"host": host})


@dataclass(frozen=True)
class ToolPolicy:
    secret_provider: Optional[SecretProvider] = None
    sanitizer: OutputSanitizer = sanitize_output
    allowed_hosts: Sequence[str] = field(default_factory=tuple)
    allow_private_network: bool = False
    sandbox_executor: Optional[SandboxExecutor] = None
    search_backend: Optional[SearchBackend] = None
    redact_keys: Sequence[str] = field(default_factory=lambda: ("authorization", "ssn"))

    def sanitize(self, value: Any) -> Any:
        return self.sanitizer(value)

    def redact(self, payload: Mapping[str, Any]) -> Dict[str, Any]:
        redacted: Dict[str, Any] = redact_sensitive_fields(dict(payload), self.redact_keys)
        return redacted

    def require_search_backend(self) -> SearchBackend:
        if self.search_backend is None:
            raise NotConfiguredError("Web search backend is not configured")
        return self.search_backend

    def require_sandbox(self) -> SandboxExecutor:
        if self.sandbox_executor is None:
            raise ToolDisabledError("Code execution sandbox is disabled")
        return self.sandbox_executor
