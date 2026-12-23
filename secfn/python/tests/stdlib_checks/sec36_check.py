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
from typing import Any, Iterator, List, Set, Tuple

PACKAGE = Path(__file__).resolve().parents[2] / "secfn"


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


class CountingText(str):
    """Text that adds the characters read from it to a shared meter.

    Text taken from it (a slice, a split part) shares the meter, so searching
    a copied window counts like searching the original text.
    """

    meter: List[int]

    def __getitem__(self, key: Any) -> str:
        part: str = metered(str.__getitem__(self, key), self.meter)
        self.meter[0] += len(part)
        return part

    def __iter__(self) -> Iterator[str]:
        self.meter[0] += len(self)
        return str.__iter__(self)

    def __contains__(self, value: object) -> bool:
        return self.find(str(value)) != -1

    def __str__(self) -> str:
        return self

    def find(self, value: str, start: Any = None, end: Any = None) -> int:  # type: ignore[override]
        first, stop, _ = slice(start, end).indices(len(self))
        index = str.find(self, value, first, stop)
        self.meter[0] += max(0, (stop if index == -1 else index + len(value)) - first)
        return index


def metered(result: Any, meter: List[int]) -> Any:
    """Attach the meter to text, or to each text in a list or tuple."""
    if isinstance(result, str):
        text = CountingText(result)
        text.meter = meter
        return text
    if isinstance(result, (list, tuple)):
        return type(result)(metered(item, meter) for item in result)
    return result


def reads_all(name: str) -> Any:
    """Return the named str method, counted as reading the whole text."""
    native = getattr(str, name)

    def method(self: CountingText, *args: Any, **kwargs: Any) -> Any:
        self.meter[0] += len(self)
        return metered(native(self, *args, **kwargs), self.meter)

    return method


for method_name in (
    "count index rfind rindex replace split rsplit splitlines partition rpartition"
).split():
    setattr(CountingText, method_name, reads_all(method_name))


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


def scan_work(text: str, search: Any = REDACTION.occurrence_spans) -> Tuple[Any, int, int]:
    """Scan text; return its one result and the value search's work.

    The work is the characters the search reads from the content and the
    number of Python lines it runs, which includes preparing the values.
    """
    real = SCANNER.occurrence_spans
    meter = [0]
    lines = 0

    def trace(frame: Any, event: str, _arg: Any) -> Any:
        nonlocal lines
        if frame.f_code.co_filename != REDACTION.__file__:
            return None
        lines += event == "line"
        return trace

    def profile(_frame: Any, event: str, called: Any) -> None:
        # A regex reads the text without calling its methods, so each regex
        # call counts as one read of the whole text.
        if event == "c_call" and isinstance(getattr(called, "__self__", None), re.Pattern):
            meter[0] += len(text)

    def counted(content: str, *args: Any) -> Any:
        previous = sys.gettrace(), sys.getprofile()
        counting = metered(content, meter)
        sys.settrace(trace)
        sys.setprofile(profile)
        try:
            return search(counting, *args)
        finally:
            sys.setprofile(previous[1])
            sys.settrace(previous[0])

    SCANNER.occurrence_spans = counted
    try:
        [result] = scan(text)
    finally:
        SCANNER.occurrence_spans = real
    return result, meter[0], lines


def check_long_line() -> None:
    small_text, _ = long_line(150)
    text, values = long_line(600)
    assert len({len(value) for value in values}) > 50, "values should differ in length"

    _, _, small_lines = scan_work(small_text)
    result, read, lines = scan_work(text)

    assert 0 < read <= 2 * len(text), f"read {read} characters of a {len(text)}-character line"
    growth = (lines / small_lines) / (len(text) / len(small_text))
    assert growth < 1.5, f"search work grew {growth:.1f} times faster than the line"

    assert result.pattern == "Database Connection String"
    for secret in (*values, "test-password"):
        assert secret not in result.context
    assert "a" * 32 not in result.context
    assert result.context.endswith("x[redacted]y [redacted] end")


def check_meter_sees_per_value_searches() -> None:
    """The work limit must reject a search that runs once per value.

    Each one copies the window once and then searches that copy natively.
    """
    searches = {
        "find": lambda window, value: window.find(value + "#"),
        "in": lambda window, value: value + "#" in window,
        "count": lambda window, value: window.count(value),
        "split": lambda window, value: window.split(value),
        "regex": lambda window, value: re.search(re.escape(value), window),
    }
    text, values = long_line(150)
    for name, search_one in searches.items():

        def per_value(content: str, wanted: Any, ranges: Any, one: Any = search_one) -> Any:
            wanted = list(wanted)
            for start, end in ranges:
                window = str(content[start:end])
                for value in wanted:
                    one(window, value)
            return REDACTION.occurrence_spans(str.__str__(content), wanted, ranges)

        _, read, _ = scan_work(text, per_value)
        assert read >= len(values) * len(text), f"{name}: only {read} characters counted"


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
