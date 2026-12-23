"""Check that scan-context redaction searches all values in one pass.

Standard library only: it loads the real `secfn.scanning` modules with a
minimal stand-in for the pydantic models in `secfn.types`. Run it directly;
`tests/test_scan_context_cost.py` runs it as part of the pytest suite.
"""

import importlib
import random
import re
import sys
import types
from enum import Enum
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Dict, Iterator, List, Set, Tuple

PACKAGE = Path(__file__).resolve().parents[2] / "secfn"
MAX_READS_PER_CHARACTER = 4


def load_scanning() -> Tuple[Any, Any]:
    """Import the real scanner and redaction modules without pydantic."""

    class Severity(str, Enum):
        CRITICAL = "critical"
        HIGH = "high"

    class Model(SimpleNamespace):
        entropy = None

    models = types.ModuleType("secfn.types")
    models.Severity = Severity  # type: ignore[attr-defined]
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
        setattr(models, name, type(name, (Model,), {}))
    # A bare package, so the real secfn/__init__.py (which imports
    # third-party packages) does not run.
    package = types.ModuleType("secfn")
    package.__path__ = [str(PACKAGE)]
    sys.modules["secfn"] = package
    sys.modules["secfn.types"] = models
    return (
        importlib.import_module("secfn.scanning.scanner"),
        importlib.import_module("secfn.scanning.redaction"),
    )


SCANNER, REDACTION = load_scanning()


class CountedChar:
    """One character of a CountedText; comparing or hashing it is counted."""

    def __init__(self, char: str, meter: List[int]) -> None:
        self._char = char
        self._meter = meter

    def __eq__(self, other: object) -> bool:
        self._meter[0] += 1
        return self._char == (other._char if isinstance(other, CountedChar) else other)

    def __hash__(self) -> int:
        self._meter[0] += 1
        return hash(self._char)

    def __str__(self) -> str:
        raise TypeError("the search must not copy the text into a plain string")


class CountedText:
    """Text whose every read is added to a shared meter.

    It is deliberately not a str. A native string or regex search hides how
    much text it reads, however it is called (`text.find(value)`,
    `str.find(text, value)`, `re.search`), so here each one raises instead of
    going uncounted. Slices and characters stay counted, so a copied window
    cannot be searched for free either.
    """

    def __init__(self, text: str, meter: List[int]) -> None:
        self._text = text
        self._meter = meter

    def __len__(self) -> int:
        return len(self._text)

    def __getitem__(self, key: Any) -> Any:
        part = self._text[key]
        self._meter[0] += len(part)
        kind = CountedText if isinstance(key, slice) else CountedChar
        return kind(part, self._meter)

    def __iter__(self) -> Iterator[CountedChar]:
        for char in self._text:
            self._meter[0] += 1
            yield CountedChar(char, self._meter)

    def __str__(self) -> str:
        raise TypeError("the search must not copy the text into a plain string")


def pattern(name: str, regex: str, entropy: Any = None) -> Any:
    """Return a pattern; one with an entropy is subject to the scan's minimum."""
    types_module = sys.modules["secfn.types"]
    return types_module.SecretPattern(
        name=name, pattern=regex, entropy=entropy, severity=types_module.Severity.HIGH
    )


def scan(text: str, patterns: Any = None, min_entropy: float = 3.5) -> List[Any]:
    config = SCANNER.SecretScannerConfig(storage=None, patterns=patterns, min_entropy=min_entropy)
    results: List[Any] = SCANNER.SecretScanner(config).scan_content(text, "config.txt")
    return results


def rejected_value(number: int) -> str:
    """Return a distinct low-entropy value; lengths differ between numbers."""
    return "a" * (32 + number % 97) + format(number, "b").replace("0", "b").replace("1", "c")


def long_line(count: int) -> Tuple[str, Set[str]]:
    values = {rejected_value(number) for number in range(count)}
    keys = " ".join(f"api_key={value}" for value in sorted(values))
    bare = " ".join(f"x{value}y" for value in sorted(values))
    url = "postgres" + "://test-user:" + "test-password" + "@db.example.invalid/app"
    return f"{keys} {url} {bare} test-password end", values


def scan_work(text: str) -> Tuple[Any, int, int]:
    """Scan text; return its one result and the value search's work.

    The work is the reads the search makes of the content and the number of
    Python lines it runs, which includes preparing the values.
    """
    real = SCANNER.occurrence_spans
    meter = [0]
    calls = 0
    lines = 0

    def trace(frame: Any, event: str, _arg: Any) -> Any:
        nonlocal lines
        if frame.f_code.co_filename != REDACTION.__file__:
            return None
        lines += event == "line"
        return trace

    def counted(content: str, *args: Any) -> Any:
        nonlocal calls
        calls += 1
        previous = sys.gettrace()
        sys.settrace(trace)
        try:
            return real(CountedText(content, meter), *args)
        finally:
            sys.settrace(previous)

    SCANNER.occurrence_spans = counted
    try:
        [result] = scan(text)
    finally:
        SCANNER.occurrence_spans = real
    assert calls == 1, f"the scan ran {calls} value searches"
    return result, meter[0], lines


def check_long_line() -> None:
    small_text, _ = long_line(150)
    text, values = long_line(600)
    assert len({len(value) for value in values}) > 50, "values should differ in length"

    _, _, small_lines = scan_work(small_text)
    result, read, lines = scan_work(text)

    # One slice, one pass over it and a few comparisons per character.
    limit = MAX_READS_PER_CHARACTER * len(text)
    assert 0 < read <= limit, f"{read} reads of a {len(text)}-character line"
    growth = (lines / small_lines) / (len(text) / len(small_text))
    assert growth < 1.5, f"search work grew {growth:.1f} times faster than the line"

    assert result.pattern == "Database Connection String"
    for secret in (*values, "test-password"):
        assert secret not in result.context
    assert "a" * 32 not in result.context
    assert result.context.endswith("x[redacted]y [redacted] end")


def check_meter_sees_per_value_searches() -> None:
    """No search that runs once per value over a copied window goes unnoticed."""
    text, values = long_line(150)
    meter = [0]
    window: Any = CountedText(text, meter)[:]

    # Native searches cannot run, whichever way they are called.
    native: Dict[str, Callable[[str], Any]] = {
        "find": lambda value: window.find(value),
        "str.find": lambda value: str.find(window, value),
        "str.count": lambda value: str.count(window, value),
        "str.split": lambda value: str.split(window, value),
        "str.__contains__": lambda value: str.__contains__(window, value),
        "regex": lambda value: re.search(re.escape(value), window),
        "plain copy": lambda value: value in str(window),
        "formatted copy": lambda value: value in f"{window}",
        "joined copy": lambda value: value in "".join(window),
        "joined characters": lambda value: value in "".join(map(str, window)),
    }
    for name, search_one in native.items():
        try:
            search_one("absent")
        except (AttributeError, TypeError):
            continue
        raise AssertionError(f"{name}: searched the text without being counted")

    # Searches that can run are counted for every value.
    chars = list(window)
    counted: Dict[str, Callable[[str], Any]] = {
        "in": lambda value: value in window,
        "list count": lambda value: chars.count(value),
        "slices": lambda value: [window[at : at + 1] for at in range(len(window))],
    }
    for name, search_one in counted.items():
        meter[0] = 0
        for value in values:
            search_one(value)
        assert meter[0] >= len(values) * len(text), f"{name}: only {meter[0]} reads counted"


def check_overlapping_values() -> None:
    text = "a:first-middle b:middle-last c:mid found:test-token first-middle-last amidst"
    names = {"a": "first-middle", "b": "middle-last", "c": "mid"}
    patterns = [pattern(key, f"{key}:(?P<secret>{value})", 1.0) for key, value in names.items()]
    [result] = scan(text, [*patterns, pattern("found", "found:test-token")], min_entropy=100)
    assert result.context == "[redacted] " * 5 + "a[redacted]st", result.context


def check_window_edges() -> None:
    value = "first-half\nsecond-half"
    patterns = [
        pattern("two lines", r"token:\n(first-half\nsecond-half)", 1.0),
        pattern("found", "found:test-token"),
    ]
    # The window is the finding's line and two lines on each side. The bare
    # value crosses its first edge, then its last edge.
    text = f"token:\n{value}\n1\n2\n{value}\n3\nfound:test-token\n4\n{value}\n5\n"
    [result] = scan(text, patterns, min_entropy=100)
    lines = ["[redacted]", "3", "[redacted]", "4", "[redacted]"]
    assert result.context.split("\n") == lines, result.context


def check_same_spans_as_one_by_one() -> None:
    """Compare with a plain search for each value on random small texts."""
    rng = random.Random(36)

    def word(size: int) -> str:
        return "".join(rng.choices("ab\n", k=size))

    for _ in range(3000):
        text = word(rng.randint(0, 40))
        values = {word(rng.randint(1, 7)) for _ in range(rng.randint(0, 8))}
        low, high = sorted((rng.randint(0, len(text)), rng.randint(0, len(text))))
        middle = rng.randint(low, high)
        ranges = [(low, middle), (middle + 1, high)] if middle < high else [(low, high)]
        expected = [
            (at, at + len(value))
            for start, end in ranges
            for value in values
            for at in range(start, end - len(value) + 1)
            if text.startswith(value, at)
        ]
        actual = REDACTION.occurrence_spans(text, values, ranges)
        assert actual == REDACTION.merge_spans(expected), (text, values, ranges)


def main() -> None:
    check_long_line()
    check_meter_sees_per_value_searches()
    check_overlapping_values()
    check_window_edges()
    check_same_spans_as_one_by_one()
    print("SEC-36 checks passed")


if __name__ == "__main__":
    main()
