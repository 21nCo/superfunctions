"""Check that a very short database password repeated beside a finding stays hidden.

Needs only the standard library, so it runs without installing secfn:

    python3 -I -B secfn/python/tests/stdlib_checks/short_password_echo_check.py

It loads the real secfn.scanning modules with a stand-in for the pydantic
models in secfn.types. test_short_password_echo.py runs the same cases against
the installed package.
"""

import sys
from enum import Enum
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any, List, NamedTuple

PACKAGE_ROOT = Path(__file__).resolve().parents[2] / "secfn"


class Case(NamedTuple):
    """A URL password and the line after the URL, which repeats it."""

    name: str
    password: str
    next_line: str
    hidden_next_line: str

    @property
    def content(self) -> str:
        # Assembled so no committed line carries a URL with credentials in it.
        url = "postgresql" + "://test-user:" + self.password + "@db.example.invalid/app"
        return f"# before\nDATABASE_URL={url}\n{self.next_line}\n# after"

    @property
    def expected_context(self) -> str:
        return f"# before\nDATABASE_URL=[redacted]\n{self.hidden_next_line}\n# after"


# The text around a password never contains it, so the expected context shows
# exactly what the scanner may change.
CASES = [
    Case("one character", "1", "use 1 here", "use [redacted] here"),
    Case("two characters", "12", "use 12 here", "use [redacted] here"),
    Case("three characters", "123", "use 123 here", "use [redacted] here"),
    Case("inside a longer word", "123", "label=pre123post", "label=pre[redacted]post"),
    Case("decoded character", "%40", "use @ here", "use [redacted] here"),
]


def load_scanning() -> Any:
    """Import the real secfn.scanning without secfn's third-party packages."""

    class Severity(str, Enum):
        CRITICAL = "critical"
        HIGH = "high"

    class Model(SimpleNamespace):
        entropy = None

    # An empty package skips secfn/__init__.py, which imports every feature.
    package = ModuleType("secfn")
    package.__path__ = [str(PACKAGE_ROOT)]
    models = ModuleType("secfn.types")
    models.Severity = Severity  # type: ignore[attr-defined]
    for name in (
        "SecretPattern",
        "SecretScanResult",
        # Only imported, by secfn.storage.
        "RateLimitEntry",
        "Role",
        "Secret",
        "SecretAccess",
        "SecurityEvent",
        "UserRole",
    ):
        setattr(models, name, Model)
    sys.modules["secfn"] = package
    sys.modules["secfn.types"] = models

    import secfn.scanning

    return secfn.scanning


def main() -> int:
    scanning = load_scanning()
    scanner = scanning.SecretScanner(scanning.SecretScannerConfig(storage=None))
    failures: List[str] = []
    for case in CASES:
        contexts = [result.context for result in scanner.scan_content(case.content, "test.env")]
        if contexts != [case.expected_context]:
            failures.append(
                f"FAIL {case.name}: expected {[case.expected_context]!r}, got {contexts!r}"
            )
    print("\n".join(failures) or f"ok: {len(CASES)} cases")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
