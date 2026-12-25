"""Database URL checks for the secret scanner, using only the standard library.

Run it directly where pydantic is not installed:

    python3.12 -I -B secfn/python/tests/stdlib_checks/sec44_check.py

`tests/test_database_urls.py` runs the same checks against the installed
package. URLs are assembled at runtime from plainly fake parts, so no committed
line looks like a connection string with credentials.
"""

import enum
import multiprocessing
import random
import re
import sys
import time
import tracemalloc
import types
from pathlib import Path
from typing import Any, Callable, Dict, List, Tuple
from urllib.parse import unquote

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
    for scheme in (*PLAIN_SCHEMES, *DRIVER_SCHEMES):
        vectors[f"{scheme} without a host"] = (url(scheme, first, ""), (first,))
    for name, quote in (("double", '"'), ("single", "'")):
        vectors[f"without a host in {name} quotes"] = (
            quote + url("postgresql", first, "") + quote,
            (first,),
        )
    vectors["list that ends without a host"] = (
        f"{url('postgres', first)},{url('postgresql+asyncpg', second, '')}",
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


def check_legacy_match_echo(scan: Callable[[str], List[Any]]) -> None:
    """A driver URL in front must not hide the full text of the match behind it."""
    legacy = url("postgres", "test-second", "private-host/a?key=test-query-value")
    line = f"{url('mysql+pymysql', 'test-first')},{legacy}"
    # The letter in front stops the pattern itself from matching the copy.
    [result] = scan(f"DATABASE_URL={line}\nbefore x{legacy} after\n")
    for part in ("private-host", "test-query-value"):
        assert part not in result.context, f"{part} is visible in a copy of the match"
    assert "before x" in result.context and " after" in result.context


def check_many_shared_passwords(scan: Callable[[str], List[Any]]) -> None:
    """Every URL start before one "@" can start the password, however many there are."""
    for count in (8, 9, 10, 40, 1000):
        for label in ("part-{}", "part%20%40-{}"):
            starts = [f"redis://{label.format(i)}:" for i in range(count)]
            for front in ("", "postgres://h/a,", url("mysql+pymysql", "test-first") + ","):
                line = front + "".join(starts) + "test-last@h/a"
                for index in {0, 1, count // 2, count - 9, count - 8, count - 1} & set(
                    range(count)
                ):
                    password = "".join(starts[index + 1 :]) + "test-last"
                    for echo in (password, unquote(password)):
                        for text in (
                            f"before {echo} after {line}\n",
                            f"{line}\nbefore {echo} after\n",
                            f"{line}\n\nbefore {echo} after\n",
                        ):
                            context = scan(text)[0].context
                            where = f"{index} of {count}"
                            assert "part" not in context, f"{where}: a password start is visible"
                            assert "test-last" not in context, f"{where}: an echo is visible"
                            assert " after" in context, f"{where}: context is lost"


def check_shared_password_past_the_search(scan: Callable[[str], List[Any]]) -> None:
    """The echo starts in searched text, and its ending is outside of it."""
    # Decoded, the ending is far below the returned lines.
    starts = [f"redis://part-{i}%0A%0A:" for i in range(40)]
    echo = unquote("".join(starts[5:]) + "test-last")
    context = scan("".join(starts) + f"test-last@h/a\nbefore {echo} after\n")[0].context
    assert "part" not in context, "a start above the window is visible"

    # The echo runs into a URL of its own, long enough to be left out of the search.
    starts = [f"redis://part%20{i}:" for i in range(40)]
    ending = "redis://u:test-last@h/a"
    echo = unquote("".join(starts[5:])) + ending + "x" * 5000
    context = scan(f"{''.join(starts)}{ending}\nbefore {echo} after\n")[0].context
    assert "part" not in context, "a start before a URL is visible"


def check_shared_ending_alone(scan: Callable[[str], List[Any]]) -> None:
    """A copy of a short password redacts nothing but itself."""
    starts = [f"redis://part-{i}:" for i in range(40)]
    line = "".join(starts) + "test-last@h/a"
    for index in range(1, 41):
        ending = "".join(starts[index:]) + "test-last"
        text = f"{line}\nkeep this line\nand this test-other:{ending} after\n"
        context = scan(text)[0].context
        assert "keep this line\nand this test-other:[redacted] after" in context, repr(context)


def _learned_values(text: str) -> set:
    """Return what the pattern matches in text and the password at every URL start."""
    learned = {match[0] for match in BASE_PATTERN.finditer(text)}
    for head in re.finditer("redis://", text):
        match = BASE_PATTERN.match(text, head.start())
        if match:
            learned |= {match["secret"], unquote(match["secret"])}
    return learned


def check_random_echoes(scan: Callable[[str], List[Any]], runs: int = 1500) -> None:
    """Exactly the text that belongs to a copy of a learned value is redacted."""
    rng = random.Random(45)
    for _ in range(runs):
        groups = []
        for _ in range(rng.randint(1, 4)):
            users = [rng.choice(("", "a", "ab")) for _ in range(rng.randint(1, 12))]
            ending = "".join(rng.choices(("a", "b", "%61", "%C3"), k=4))
            groups.append("".join(f"redis://{user}:" for user in users) + ending + "@h")
        line = rng.choice((",", "/")).join(groups)
        learned = _learned_values(line)
        words = [*rng.sample(sorted(learned), min(4, len(learned))), "a", "b", ":", "redis:/", " "]
        echo = "x" + "".join(rng.choices(words, k=8)) + "x"

        hidden = [False] * len(echo)
        for value in learned | _learned_values(echo):
            start = echo.find(value)
            while start != -1:
                hidden[start : start + len(value)] = [True] * len(value)
                start = echo.find(value, start + 1)
        kept = "".join("#" if hide else char for char, hide in zip(echo, hidden, strict=True))
        expected = re.sub("#+", "[redacted]", kept)
        context = scan(f"{line}\n{echo}")[0].context
        assert context == f"[redacted]\n{expected}", repr((line, echo, context, expected))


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
        endings: Dict[str, Any] = {}
        matches = scanner_class._find_database_urls(line, spans, values, endings)
        values |= {text[-length:] for text, lengths in endings.items() for length in lengths}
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
            assert {match[0], match["secret"], unquote(match["secret"])} <= values, repr(line)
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
        "heads sharing one password beside a copy": repeat("postgres://u:")[: PROBE_SIZE // 2]
        + "test-pw@h "
        + repeat("postgres://u:")[: PROBE_SIZE // 2],
        "many groups of heads": ",".join(
            "redis://u:" * 10 + f"test-{i:06}@h" for i in range(PROBE_SIZE // 115)
        ),
        "many groups of heads beside text": ",".join(
            "redis://u:" * 10 + f"test-{i:06}@h" for i in range(PROBE_SIZE // 230)
        )
        + " "
        + "plain words " * (PROBE_SIZE // 24),
        "separate URLs": separate_urls(PROBE_SIZE),
        **dense_echo_lines(PROBE_SIZE),
    }


def separate_urls(size: int) -> str:
    """Return a line, ended by a line break, with a finding for each of its URLs."""
    scheme = "postgresql+asyncpg"
    return " ".join(url(scheme, f"test-{i:06}") for i in range(size // 43)) + "\n"


def dense_echo_lines(size: int) -> Dict[str, str]:
    """Return lines whose learned values occur, or nearly occur, all over the text beside them."""
    lengths = range(1, int(size**0.5) - 20)
    groups = range(size // 200)
    return {
        "a password of every length beside copies": ",".join(
            url("redis", "a" * length) for length in lengths
        )
        + " "
        + "a" * (size // 2),
        "different shared endings beside near copies": ",".join(
            "redis://:" * 10 + "a" * 9 + f"-{i:05}" for i in groups
        ).replace(",", "@h,")
        + "@h "
        + "a" * (size // 2),
        "different shared endings beside their starts": ",".join(
            "redis://:" * 10 + f"{i:05}-" + "a" * 9 + "@h" for i in groups
        )
        + " "
        + ("a" * 9 + "-") * (size // 20),
    }


def check_positions_and_contexts(scan: Callable[[str], List[Any]]) -> None:
    """Every finding keeps its own line, column and window, also when several share a line."""
    secret = url("postgresql+psycopg2", "test-pw")
    text = f"one\n{secret} {secret}\nthree\nfour\nfive {secret}\nsix\nseven\neight\n{secret}"
    lines = text.replace(secret, "[redacted]").split("\n")
    results = scan(text)
    second = len(secret) + 2
    assert [(r.line, r.column) for r in results] == [(2, 1), (2, second), (5, 6), (9, 1)]
    for result in results:
        window = lines[max(0, result.line - 3) : result.line + 2]
        assert result.context == "\n".join(window), repr(result.context)


def check_long_lines(scan: Callable[[str], List[Any]]) -> None:
    # CPU time, and the best of three tries, so that other work on the machine
    # does not fail a scan that is fast enough.
    for name, line in long_lines().items():
        elapsed = PROBE_SECONDS
        for _ in range(3):
            started = time.process_time()
            scan(line)
            elapsed = min(elapsed, time.process_time() - started)
            if elapsed < PROBE_SECONDS:
                break
        assert elapsed < PROBE_SECONDS, f"{name}: no try took under {PROBE_SECONDS}s"


def _traced_peak(scan: Callable[[str], List[Any]], line: str) -> int:
    tracemalloc.start()
    try:
        before = tracemalloc.get_traced_memory()[0]
        scan(line)
        return tracemalloc.get_traced_memory()[1] - before
    finally:
        tracemalloc.stop()


def peak_memory(scan: Callable[[str], List[Any]], line: str) -> int:
    """Return the most bytes a scan holds.

    When allocations are already being traced, the scan runs in a forked copy
    of this process, so that the caller keeps its own trace and peak.
    """
    if not tracemalloc.is_tracing():
        return _traced_peak(scan, line)

    def measure() -> None:
        tracemalloc.stop()
        sender.send(_traced_peak(scan, line))

    context = multiprocessing.get_context("fork")
    receiver, sender = context.Pipe(duplex=False)
    process = context.Process(target=measure)
    process.start()
    sender.close()
    try:
        # Raises EOFError when the scan failed; the copy prints its error.
        peak: int = receiver.recv()
        return peak
    finally:
        receiver.close()
        process.join()


def check_memory(scan: Callable[[str], List[Any]], size: int = 64 * 1024) -> None:
    """Memory follows the size of the input, not the number of overlapping matches."""
    lines = dense_echo_lines(size)
    lines["separate URLs"] = separate_urls(size)
    lines["heads sharing one password"] = "redis://:" * (size // 9) + "test-pw@h"
    for name, line in lines.items():
        peak = peak_memory(scan, line)
        assert peak < 256 * len(line), f"{name}: {peak // len(line)} bytes per character"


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
        (check_legacy_match_echo, (scan,)),
        (check_many_shared_passwords, (scan,)),
        (check_shared_password_past_the_search, (scan,)),
        (check_shared_ending_alone, (scan,)),
        (check_random_echoes, (scan,)),
        (check_against_base_pattern, (scanner.SecretScanner, patterns)),
        (check_positions_and_contexts, (scan,)),
        (check_long_lines, (scan,)),
        (check_memory, (scan,)),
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
