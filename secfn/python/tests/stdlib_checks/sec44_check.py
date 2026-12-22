"""Database URL checks for the secret scanner, using only the standard library.

Run it directly where pydantic is not installed:

    python3.12 -I -B secfn/python/tests/stdlib_checks/sec44_check.py

`tests/test_database_urls.py` runs the same checks against the installed
package. URLs are assembled at runtime from plainly fake parts, so no committed
line looks like a connection string with credentials.
"""

import enum
import random
import re
import sys
import time
import types
from pathlib import Path
from typing import Any, Callable, Dict, List, Tuple

PLAIN_SCHEMES = ("postgres", "postgresql", "mysql", "mongodb", "mongodb+srv", "redis", "rediss")
DRIVER_SCHEMES = (
    "postgresql+psycopg2",
    "postgresql+asyncpg",
    "postgres+asyncpg",
    "mysql+pymysql",
    "mysql+mysqldb",
    "redis+sentinel",
)

# The pattern before driver suffixes were supported. Whatever it covers or
# learns must stay covered and learned.
BASE_PATTERN = re.compile(
    r"(?i)\b(?:postgres|postgresql|mysql|mongodb|mongodb\+srv|redis|rediss)"
    r"://[^:\s/@]*:(?P<secret>[^@\s]+)@[^\s'\"]+"
)

PROBE_SIZE = 256 * 1024
PROBE_SECONDS = 1.0


def url(scheme: str, password: str, host: str = "h/a") -> str:
    return scheme + "://u:" + password + "@" + host


def echo_vectors() -> Dict[str, Tuple[str, Tuple[str, ...]]]:
    """Return, by name, a line with one finding and the passwords it holds."""
    first, second, inner = "test-first", "test-second", "test-inner"
    vectors: Dict[str, Tuple[str, Tuple[str, ...]]] = {
        scheme: (url(scheme, first), (first,)) for scheme in (*PLAIN_SCHEMES, *DRIVER_SCHEMES)
    }
    for left, right in (
        ("postgres", "postgres"),
        ("postgresql+psycopg2", "mysql+pymysql"),
        ("postgres", "postgres+asyncpg"),
        ("postgres+asyncpg", "postgres"),
    ):
        vectors[f"list {left},{right}"] = (
            f"{url(left, first)},{url(right, second)}",
            (first, second),
        )
    vectors["nested in a query string"] = (f"https://app/x?db={url('postgres', inner)}", (inner,))
    vectors["nested in a database URL"] = (
        url("postgres", first, f"h/a?next={url('mysql+pymysql', inner)}"),
        (first, inner),
    )
    vectors["after a URL without a password"] = (
        f"postgres://h:5432/a,{url('postgres', second)}",
        (second,),
    )
    vectors["list with an empty host"] = (
        f"{url('postgres', first, '/a')},{url('redis', second, '/b')}",
        (first, second),
    )
    vectors["password containing a scheme"] = (
        url("postgres", "test-redis://part"),
        ("test-redis://part",),
    )
    vectors["percent-encoded list"] = (
        f"{url('postgres', first)},{url('postgresql+asyncpg', 'test%40second')}",
        (first, "test%40second", "test@second"),
    )
    return vectors


def check_echoes(scan: Callable[[str], List[Any]]) -> None:
    for name, (line, passwords) in echo_vectors().items():
        for password in passwords:
            results = scan(f"DATABASE_URL={line}\nbefore {password} after\n")
            assert len(results) == 1, f"{name}: {len(results)} findings"
            context = results[0].context
            assert password not in context, f"{name}: an echo of a password is visible"
            assert "before " in context and " after" in context, f"{name}: context is lost"


def check_url_past_the_match_end(scan: Callable[[str], List[Any]]) -> None:
    """A quote ends the first match, but it is inside the second password."""
    tail = "tail-of-password"
    line = url("postgresql+psycopg2", "test-first", "h/" + url("postgres", f"head'{tail}"))
    [result] = scan(f"DATABASE_URL={line}\n")
    assert tail not in result.context, "the end of a nested URL's password is visible"


def check_separate_echo_groups(scan: Callable[[str], List[Any]]) -> None:
    """Enough equally long passwords for the one-pass lookup, in a long redacted span."""
    passwords = [f"test-{index:04}" for index in range(600)]
    line = ",".join(url("mysql+pymysql", password) for password in passwords)
    echoes = " ".join(passwords)
    [result] = scan(f"start {echoes} {line} {echoes} end\n{echoes}\n")
    assert "test-" not in result.context, "an echo of a listed password is visible"
    assert result.context.startswith("start ") and " end\n" in result.context


def _random_line(rng: random.Random) -> str:
    schemes = (*PLAIN_SCHEMES, *DRIVER_SCHEMES, "mongodb+postgres", "postgres+srv", "https", "amqp")
    passwords = ("p", "test-pw", "a%40b", "q'r", 'q"r', "redis://x:y", "a:b", "")
    hosts = ("h", "h/a", "h:5432/a", "", "/a", "h/a?x=")
    parts = []
    for _ in range(rng.randint(1, 7)):
        scheme = rng.choice(schemes)
        parts.append(
            rng.choice(
                (
                    url(scheme, rng.choice(passwords) + str(rng.randint(0, 9)), rng.choice(hosts)),
                    url(scheme, rng.choice(passwords), rng.choice(hosts)),
                    f"{scheme}://{rng.choice(hosts)}",
                    f"{scheme}://u:",
                    rng.choice("@:/'\"x"),
                )
            )
        )
        parts.append(rng.choice((",", ",", "", "", ";", "'", '"', " ", "\n")))
    return "".join(parts)


def check_against_base_pattern(scanner_class: Any, patterns: Any, runs: int = 4000) -> None:
    rng = random.Random(44)
    pattern = re.compile(patterns.DATABASE_URL_PATTERN)
    base_matches = 0
    for _ in range(runs):
        line = _random_line(rng)
        spans: List[Tuple[int, int]] = []
        values: set = set()
        matches = scanner_class._find_database_urls(line, spans, values)
        assert matches == [match.span() for match in pattern.finditer(line)], repr(line)

        # Every offset the published pattern matches at, overlaps included.
        expected = [match for match in (pattern.match(line, i) for i in range(len(line))) if match]
        found = list(patterns.iter_database_urls(line))
        assert [(u.start, u.end) for u in found] == [m.span() for m in expected], repr(line)
        for match in expected:
            assert match["secret"] in values, repr(line)

        for match in BASE_PATTERN.finditer(line):
            base_matches += 1
            assert any(s <= match.start() and match.end() <= e for s, e in spans), repr(line)
            assert match["secret"] in values, repr(line)
    assert base_matches > runs // 2, "the sample has too few database URLs"


def long_lines() -> Dict[str, str]:
    def repeat(text: str) -> str:
        return text * (PROBE_SIZE // len(text))

    distinct = ",".join(url("postgresql+asyncpg", f"test-{i:06}") for i in range(PROBE_SIZE // 43))
    return {
        "credentialed": repeat(url("postgres", "test-pw") + ","),
        "credentialed with a driver": repeat(url("mysql+pymysql", "test-pw") + ","),
        "different passwords": distinct,
        "different passwords beside text": distinct[: PROBE_SIZE // 2]
        + " "
        + "plain words " * (PROBE_SIZE // 24),
        "without passwords": repeat("postgres://h:5432/db,"),
        "without passwords, with a driver": repeat("postgresql+psycopg2://h:5432/db,"),
        "heads": repeat("postgres://u:"),
        "heads sharing one password": repeat("postgres://u:") + "test-pw@h",
    }


def check_long_lines(scan: Callable[[str], List[Any]]) -> None:
    for name, line in long_lines().items():
        started = time.perf_counter()
        scan(line)
        elapsed = time.perf_counter() - started
        assert elapsed < PROBE_SECONDS, f"{name}: {elapsed:.2f}s"


def _load_scanning() -> Tuple[Any, Any]:
    """Load the real scanning modules with a stand-in for the pydantic models."""

    class Record:
        def __init__(self, **fields: Any) -> None:
            self.__dict__.update({"entropy": None, **fields})

    class Severity(str, enum.Enum):
        CRITICAL = "critical"
        HIGH = "high"

    package = types.ModuleType("secfn")
    package.__path__ = [str(Path(__file__).resolve().parents[2] / "secfn")]
    models = types.ModuleType("secfn.types")
    for name in (
        "RateLimitEntry",
        "Role",
        "Secret",
        "SecretAccess",
        "SecretPattern",
        "SecretScanResult",
        "SecurityEvent",
        "UserRole",
    ):
        setattr(models, name, Record)
    models.Severity = Severity  # type: ignore[attr-defined]
    sys.modules.update({"secfn": package, "secfn.types": models})

    from secfn.scanning import patterns, scanner

    return patterns, scanner


def main() -> None:
    patterns, scanner = _load_scanning()
    instance = scanner.SecretScanner(scanner.SecretScannerConfig(storage=None))

    def scan(content: str) -> List[Any]:
        results: List[Any] = instance.scan_content(content, "config.txt")
        return results

    checks: Tuple[Tuple[Callable[..., None], Tuple[Any, ...]], ...] = (
        (check_echoes, (scan,)),
        (check_url_past_the_match_end, (scan,)),
        (check_separate_echo_groups, (scan,)),
        (check_against_base_pattern, (scanner.SecretScanner, patterns)),
        (check_long_lines, (scan,)),
    )
    failed = False
    for check, arguments in checks:
        try:
            check(*arguments)
        except Exception as error:
            failed = True
            print(f"FAIL {check.__name__}: {type(error).__name__}: {error}")
        else:
            print(f"ok   {check.__name__}")
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
