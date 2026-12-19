"""Default secret patterns for scanning."""

from ..types import SecretPattern, Severity

# A database URL scheme, with an optional driver suffix such as
# postgresql+psycopg2.
_DB_SCHEME = (
    r"\b(?:postgres|postgresql|mysql|mongodb|mongodb\+srv|redis|rediss)(?:\+[a-z0-9_]+)?://"
)
# The start of another database URL with credentials.
_NEXT_DB_URL = _DB_SCHEME + r"[^:\s/@]*:(?:(?!" + _DB_SCHEME + r")[^@\s])+@"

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
        pattern=(
            r"(?i)" + _DB_SCHEME + r"[^:\s/@]*:"
            # The password and the host part end where another credentialed
            # database URL starts, so each URL in a list is matched (and its
            # password learned) separately. Anything else, including other
            # URLs, stays inside the span up to whitespace or a quote.
            r"(?P<secret>(?:(?!" + _DB_SCHEME + r")[^@\s])+)@"
            r"(?:(?!" + _NEXT_DB_URL + r")[^\s'\"])+"
        ),
        description="Database connection string with credentials",
        severity=Severity.CRITICAL,
    ),
]
