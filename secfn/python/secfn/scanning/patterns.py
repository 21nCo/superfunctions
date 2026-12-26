"""Default secret patterns for scanning."""

import re
from typing import Iterator, NamedTuple

from ..types import SecretPattern, Severity

_DATABASE_SCHEME = r"(?i)\b(?:postgres|postgresql|mysql|mongodb|mongodb\+srv|redis|rediss)"
# An optional driver suffix ("postgresql+psycopg2"). "+srv" is only valid where
# the scheme lists it, on mongodb.
_DATABASE_DRIVER = r"(?:\+(?!srv://)[a-z0-9_]+)"
# The host may be empty: clients then use a default one, and the password is as real.
DATABASE_URL_PATTERN = (
    _DATABASE_SCHEME + _DATABASE_DRIVER + r"?://[^:\s/@]*:(?P<secret>[^@\s]+)@[^\s'\"]*"
)

# The part of DATABASE_URL_PATTERN before the password. Only the scheme is
# consumed, so a head nested in another head's driver or user part is found too.
_DATABASE_URL_HEAD = re.compile(
    _DATABASE_SCHEME + rf"(?=(?P<driver>{_DATABASE_DRIVER})?://[^:\s/@]*(?P<colon>:))"
)
_PASSWORD_END = re.compile(r"[@\s]")
_HOST_END = re.compile(r"[\s'\"]")


class DatabaseUrl(NamedTuple):
    """Offsets of a database URL with credentials."""

    start: int
    password_start: int
    password_end: int
    end: int
    has_driver: bool


def iter_database_urls(content: str) -> Iterator[DatabaseUrl]:
    """Yield what DATABASE_URL_PATTERN matches at every offset, overlaps included.

    Starts increase and ends never decrease. Both searches below only move
    forward, so the work is linear in the content however many heads share a
    password or a host.
    """
    size = len(content)
    userinfo_end = host_end = 0
    for head in _DATABASE_URL_HEAD.finditer(content):
        password_start = head.end("colon")
        if userinfo_end < password_start:
            stop = _PASSWORD_END.search(content, password_start)
            userinfo_end = stop.start() if stop else size
        if userinfo_end == size or content[userinfo_end] != "@" or userinfo_end == password_start:
            continue
        if host_end <= userinfo_end:
            stop = _HOST_END.search(content, userinfo_end + 1)
            host_end = stop.start() if stop else size
        yield DatabaseUrl(
            head.start(), password_start, userinfo_end, host_end, head["driver"] is not None
        )


DEFAULT_PATTERNS = [
    SecretPattern(
        name="AWS Access Key",
        pattern=r"AKIA[0-9A-Z]{16}",
        entropy=4.5,
        description="AWS Access Key ID",
        severity=Severity.CRITICAL,
    ),
    SecretPattern(
        name="Generic API Key",
        pattern=r"(?i)api[_-]?key[_-]?[=:]\s*['\"]?([a-zA-Z0-9]{32,})",
        entropy=4.0,
        description="Generic API key pattern",
        severity=Severity.HIGH,
    ),
    SecretPattern(
        name="Private Key",
        pattern=r"-----BEGIN (?:RSA |OPENSSH |DSA |EC |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----",
        description="Private cryptographic key",
        severity=Severity.CRITICAL,
    ),
    SecretPattern(
        name="JWT Token",
        pattern=r"eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+",
        description="JSON Web Token",
        severity=Severity.HIGH,
    ),
    SecretPattern(
        name="GitHub Token",
        pattern=r"gh[pousr]_[A-Za-z0-9_]{36,}",
        entropy=4.5,
        description="GitHub personal access token",
        severity=Severity.CRITICAL,
    ),
    SecretPattern(
        name="Slack Token",
        pattern=r"xox[baprs]-[0-9]{10,13}-[0-9]{10,13}-[a-zA-Z0-9]{24,}",
        description="Slack API token",
        severity=Severity.HIGH,
    ),
    SecretPattern(
        name="Database Connection String",
        pattern=DATABASE_URL_PATTERN,
        description="Database connection string with credentials",
        severity=Severity.CRITICAL,
    ),
]
