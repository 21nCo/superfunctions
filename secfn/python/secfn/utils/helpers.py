"""Utility helper functions for secfn."""

import math
import secrets
import time
from typing import Any, Dict, Optional


def generate_id(prefix: str) -> str:
    """Generate unique ID with prefix.

    Args:
        prefix: Prefix for the ID (e.g., 'secret', 'role', 'event')

    Returns:
        Unique ID string in format: prefix_timestamprandom
    """
    timestamp = format(int(time.time() * 1000), "x")
    random_str = secrets.token_hex(5)[:7]
    return f"{prefix}_{timestamp}{random_str}"


def calculate_entropy(text: str) -> float:
    """Calculate Shannon entropy of a string.

    Args:
        text: String to calculate entropy for

    Returns:
        Shannon entropy value (higher = more random)
    """
    if not text:
        return 0.0

    # Count character frequencies
    frequencies: Dict[str, int] = {}
    for char in text:
        frequencies[char] = frequencies.get(char, 0) + 1

    # Calculate entropy
    length = len(text)
    entropy = 0.0
    for count in frequencies.values():
        probability = count / length
        entropy -= probability * math.log2(probability)

    return entropy


def redact_secret(secret: str, visible_chars: int = 4) -> str:
    """Redact a secret for logging, showing only first few characters.

    A value no longer than twice `visible_chars` is masked completely, so a
    short secret never shows most of itself.

    Args:
        secret: Secret string to redact
        visible_chars: Number of characters to show at start

    Returns:
        Redacted string like "sk_l***"
    """
    if len(secret) <= max(visible_chars * 2, 8):
        return "*" * len(secret)

    return secret[:visible_chars] + "***"


def is_expired(expires_at: Optional[int]) -> bool:
    """Check if a timestamp has expired.

    Args:
        expires_at: Expiration timestamp in milliseconds, or None

    Returns:
        True if expired, False otherwise
    """
    if expires_at is None:
        return False

    now = int(time.time() * 1000)
    return now >= expires_at


# Field names (lower-cased, without separators) whose values are always
# redacted, and name endings that mark a credential, such as "accesstoken",
# "clientsecret", "proxyauthorization", "setcookie" or "secretvalue".
SENSITIVE_FIELDS = {
    "value",
    "key",
    "password",
    "passwd",
    "passphrase",
    "secret",
    "token",
    "credential",
    "credentials",
    "authorization",
    "cookie",
    "privatekey",
    "connectionstring",
}
SENSITIVE_SUFFIXES = (
    "value",
    "authorization",
    "cookie",
    "connectionstring",
    "password",
    "secret",
    "token",
    "credential",
    "credentials",
    "apikey",
    "masterkey",
    "privatekey",
    "secretkey",
    "accesskey",
    "signingkey",
    "encryptionkey",
)


def is_sensitive_field(name: str) -> bool:
    """Return True when a field name marks a credential.

    Names are compared without case or separators, so `api_key`, `apiKey`,
    `API-KEY` and `masterKey` all count.
    """
    normalized = "".join(ch for ch in name.lower() if ch.isalnum())
    return normalized in SENSITIVE_FIELDS or normalized.endswith(SENSITIVE_SUFFIXES)


def _sanitize_value(value: Any) -> Any:
    if isinstance(value, dict):
        return sanitize_for_log(value)
    if isinstance(value, (list, tuple)):
        return [_sanitize_value(item) for item in value]
    return value


def sanitize_for_log(data: Dict[str, Any]) -> Dict[str, Any]:
    """Remove sensitive fields from data for logging.

    Credential-named fields are redacted at every depth, including inside
    lists.

    Args:
        data: Dictionary that may contain sensitive data

    Returns:
        Sanitized copy of the dictionary
    """
    sanitized: Dict[str, Any] = {}
    for key, value in data.items():
        if isinstance(key, str) and is_sensitive_field(key):
            sanitized[key] = "***REDACTED***"
        else:
            sanitized[key] = _sanitize_value(value)

    return sanitized
