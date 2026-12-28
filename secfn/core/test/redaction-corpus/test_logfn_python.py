"""Pytest entry point that checks the LogFn Python redaction corpus floor on Python 3.11+.

Runs the same `drivers/logfn_python.py` worker process that Vitest uses over the exported
`floor/logfn-python-cases.json` case file and verifies the evaluated result matches
`floor/logfn-python.json` exactly.
"""

from __future__ import annotations

import json
import math
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

CORPUS_DIR = Path(__file__).resolve().parent
REPO_ROOT = CORPUS_DIR.parents[3]
DRIVER = CORPUS_DIR / "drivers" / "logfn_python.py"
LOGFN_SRC = REPO_ROOT / "logfn" / "python" / "src"
LOGFN_TESTS = REPO_ROOT / "logfn" / "python" / "tests"
CASES_FILE = CORPUS_DIR / "floor" / "logfn-python-cases.json"
FLOOR_FILE = CORPUS_DIR / "floor" / "logfn-python.json"

SEPARATOR = "\n\u0000\n"
# Longest wait for one reply, as in `drivers/logfn.ts`: a hung redactor fails its case instead of stalling the job.
REPLY_TIMEOUT_SECONDS = 120.0
# JavaScript's `\s`, spelled out: Python's also matches U+001C-U+001F and U+0085 and omits U+FEFF.
JS_WHITESPACE = r"\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
FRAGMENT_SPLIT = re.compile(rf"[{JS_WHITESPACE},;&#\"'=:/@?]+")
_MISSING = object()


def decode_value(value: Any) -> Any:
    """Decodes `$repeat` and `$cat` encodings from the exported case file."""
    if isinstance(value, list):
        return [decode_value(item) for item in value]
    if isinstance(value, dict):
        if len(value) == 1:
            if "$repeat" in value and isinstance(value["$repeat"], list) and len(value["$repeat"]) == 2:
                unit, count = value["$repeat"]
                return str(unit) * int(count)
            if "$cat" in value and isinstance(value["$cat"], list):
                return "".join(str(decode_value(part)) for part in value["$cat"])
            if "$entries" in value and isinstance(value["$entries"], list):
                return {str(decode_value(k)): decode_value(v) for k, v in value["$entries"]}
        return {key: decode_value(item) for key, item in value.items()}
    return value


def reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def parse_event(serialized: str) -> Any:
    """Mirrors `JSON.parse`: every number is a double, and NaN and Infinity are rejected."""
    return json.loads(serialized, parse_int=float, parse_constant=reject_constant)


def format_number(value: float) -> str:
    """Mirrors JavaScript's `String(number)`, so a number reads the same as in the exported span texts."""
    number = float(value)
    if not math.isfinite(number):
        return "NaN" if math.isnan(number) else "Infinity" if number > 0 else "-Infinity"
    if number == 0:
        return "0"
    sign = "-" if number < 0 else ""
    # repr() gives the shortest digits that round-trip, as JavaScript does; only the layout differs.
    _, digit_tuple, exponent = Decimal(repr(abs(number))).as_tuple()
    assert isinstance(exponent, int)
    digits = "".join(map(str, digit_tuple))
    point = len(digits) + exponent
    digits = digits.rstrip("0")
    if len(digits) <= point <= 21:
        return sign + digits.ljust(point, "0")
    if 0 < point <= 21:
        return f"{sign}{digits[:point]}.{digits[point:]}"
    if -6 < point <= 0:
        return f"{sign}0.{'0' * -point}{digits}"
    mantissa = digits[0] + (f".{digits[1:]}" if len(digits) > 1 else "")
    return f"{sign}{mantissa}e{point - 1:+d}"


def flatten(value: Any) -> str:
    """Mirrors `flatten` in `evaluate.ts` for JSON-decoded outputs."""
    parts: list[str] = []

    def walk(current: Any) -> None:
        if isinstance(current, str):
            parts.append(current)
            return
        if isinstance(current, bool):
            parts.append("true" if current else "false")
            return
        if isinstance(current, (int, float)):
            parts.append(format_number(current))
            return
        if isinstance(current, list):
            for index, item in enumerate(current):
                parts.append(str(index))
                walk(item)
            return
        if isinstance(current, dict):
            for key, item in current.items():
                parts.append(key)
                walk(item)

    walk(value)
    return SEPARATOR.join(parts)


def path_segments(path: str) -> list[str]:
    """Mirrors `pathSegments` in `evaluate.ts`: a backslash escapes a dot or a backslash in a key."""
    segments = [""]
    for token in re.findall(r"\\[\\.]|.", path, re.DOTALL):
        if token == ".":
            segments.append("")
        else:
            segments[-1] += token[-1]
    return segments


def read_path(value: Any, path: str) -> Any:
    """Mirrors `readPath` in `evaluate.ts`."""
    current = value
    for segment in path_segments(path):
        if isinstance(current, dict):
            if segment not in current:
                return _MISSING
            current = current[segment]
        elif isinstance(current, list):
            # Only canonical indices name an array element in JavaScript: "01" is another property.
            if not re.fullmatch(r"0|[1-9][0-9]*", segment):
                return _MISSING
            index = int(segment)
            if index >= len(current):
                return _MISSING
            current = current[index]
        else:
            return _MISSING
    return current


def fragments(text: str) -> list[str]:
    """Mirrors `fragments` in `evaluate.ts`."""
    # Lengths are UTF-16 code units, as in JavaScript.
    return [part for part in FRAGMENT_SPLIT.split(text) if len(part.encode("utf-16-le", "surrogatepass")) >= 6 and part != text]


def strict_equal(left: Any, right: Any) -> bool:
    """Mirrors `isDeepStrictEqual` for JSON values (distinguishing bool from number, and -0 from 0)."""
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return float(left) == float(right) and math.copysign(1, left) == math.copysign(1, right)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(strict_equal(a, b) for a, b in zip(left, right, strict=True))
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(strict_equal(left[k], right[k]) for k in left)
    return type(left) is type(right) and left == right


def visible_in(output: str, text: str, exact: bool = False) -> bool:
    return text in output or (not exact and any(part in output for part in fragments(text)))


def evaluate_case(case: dict[str, Any], serialized: str) -> dict[str, list[str]]:
    """Mirrors `evaluate` in `evaluate.ts` for `mode: 'redact'`; `serialized` is the event's JSON text."""
    value = parse_event(serialized)
    output = flatten(value)
    hidden: list[str] = []
    missed: list[str] = []
    kept: list[str] = []
    lost: list[str] = []

    for span in case["hidden"]:
        text = str(decode_value(span["text"]))
        exact = bool(span.get("exact"))
        if "maskedAs" in span:
            visible = not strict_equal(read_path(value, span["path"]), span["maskedAs"])
        elif span.get("scoped"):
            scoped = read_path(value, span["path"])
            if scoped is _MISSING:
                visible = True
            else:
                scoped_text = scoped if isinstance(scoped, str) else flatten(scoped)
                visible = visible_in(scoped_text, text, exact)
        else:
            # An exact text is looked for in the serialized event alone, as the conformance suites do.
            visible = visible_in(serialized if exact else output, text, exact)
        (missed if visible else hidden).append(span["label"])

    for span in case["safe"]:
        text = str(decode_value(span["text"]))
        path = span.get("path")
        if path is not None and span.get("hasValue"):
            actual = read_path(value, path)
            is_kept = actual is not _MISSING and strict_equal(actual, decode_value(span["value"]))
        elif path is not None:
            scoped = read_path(value, path)
            scoped_text = "" if scoped is _MISSING else (scoped if isinstance(scoped, str) else flatten(scoped))
            is_kept = text in scoped_text
        else:
            is_kept = text in output
        (kept if is_kept else lost).append(span["label"])

    return {"hidden": hidden, "missed": missed, "kept": kept, "lost": lost}


def run_driver(
    case_ids: list[str],
    requests: list[dict[str, Any]],
    *,
    command: list[str] | None = None,
    timeout: float = REPLY_TIMEOUT_SECONDS,
) -> list[dict[str, Any]]:
    """Runs one worker over `requests`; a worker that stops replying is killed and its case named."""
    replies: list[dict[str, Any]] = []
    # stderr goes to a file, so a chatty worker never blocks on a full pipe.
    with tempfile.TemporaryFile() as stderr:
        proc = subprocess.Popen(
            command or [sys.executable, "-I", str(DRIVER), str(LOGFN_SRC), str(LOGFN_TESTS)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=stderr,
            text=True,
            encoding="utf-8",
        )
        assert proc.stdin is not None and proc.stdout is not None
        try:
            for case_id, request in zip(case_ids, requests, strict=True):
                expired = threading.Event()

                def expire(expired: threading.Event = expired) -> None:
                    expired.set()
                    proc.kill()

                # Killing the worker ends a blocked write or read alike.
                timer = threading.Timer(timeout, expire)
                timer.start()
                try:
                    proc.stdin.write(json.dumps(request) + "\n")
                    proc.stdin.flush()
                    line = proc.stdout.readline()
                except OSError:
                    line = ""
                finally:
                    timer.cancel()
                    timer.join()
                if expired.is_set():
                    pytest.fail(f"{case_id}: logfn_python.py did not reply within {timeout:g}s")
                if not line:
                    proc.wait(timeout=5)
                    stderr.seek(0)
                    pytest.fail(f"{case_id}: logfn_python.py exited early: {stderr.read().decode('utf-8', 'replace')}")
                reply = json.loads(line)
                assert "error" not in reply, f"{case_id}: logfn_python.py error: {reply['error']}"
                replies.append(reply)
        finally:
            try:
                proc.stdin.close()
            except OSError:
                # A worker that already exited breaks the pipe; it is still reaped below.
                pass
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
            proc.stdout.close()
    return replies


def test_worker_that_stops_replying_fails_its_case_and_is_reaped(tmp_path: Path) -> None:
    pid_file = tmp_path / "pid"
    stalled = (
        "import os, pathlib, sys, time\n"
        "pathlib.Path(sys.argv[1]).write_text(str(os.getpid()))\n"
        "sys.stdin.readline()\n"
        "print('{\"output\": \"{}\"}', flush=True)\n"
        "time.sleep(60)\n"
    )
    started = time.monotonic()
    with pytest.raises(pytest.fail.Exception, match=r"logfn/second: .* did not reply within 2s"):
        run_driver(["logfn/first", "logfn/second"], [{}, {}], command=[sys.executable, "-I", "-c", stalled, str(pid_file)], timeout=2)
    assert time.monotonic() - started < 30
    with pytest.raises(ProcessLookupError):
        os.kill(int(pid_file.read_text()), 0)


def test_worker_that_exits_early_reports_its_case_and_stderr() -> None:
    with pytest.raises(pytest.fail.Exception, match="logfn/only: .*exited early: test failure"):
        run_driver(["logfn/only"], [{}], command=[sys.executable, "-I", "-c", "import sys; sys.exit('test failure')"])


def test_exact_spans_are_checked_in_the_serialized_event() -> None:
    serialized = json.dumps({"msg": 'say "hi"'})
    case = {"hidden": [{"label": "exact", "text": '\\"hi\\"', "exact": True}, {"label": "key", "text": '"msg":', "exact": True}], "safe": []}
    assert evaluate_case(case, serialized)["missed"] == ["exact", "key"]
    # Text that only decoding produces is not in the event a sink writes; an ordinary span still counts it.
    decoded = {"hidden": [{"label": "exact", "text": 'say "hi"', "exact": True}, {"label": "plain", "text": 'say "hi"'}], "safe": []}
    assert evaluate_case(decoded, serialized) == {"hidden": ["exact"], "missed": ["plain"], "kept": [], "lost": []}


def test_masked_fields_must_hold_exactly_the_masked_value() -> None:
    case = {"hidden": [{"label": "masked", "text": "[redacted]", "path": "ctx.credentials", "scoped": True, "maskedAs": "[redacted]"}], "safe": []}
    assert evaluate_case(case, '{"ctx": {"credentials": "[redacted]"}}')["hidden"] == ["masked"]
    for survived in ('{"credentials": ["a"]}', '{"credentials": ["[redacted]"]}', '{"credentials": "[redacted] a"}', '{"credentials": null}', "{}"):
        assert evaluate_case(case, f'{{"ctx": {survived}}}')["missed"] == ["masked"], survived


def test_masked_paths_keep_literal_dots_and_backslashes_in_keys() -> None:
    fields = {"service\\.prod.password": "literal", "service.prod.password": "nested", "back\\\\slash.password": "backslash"}
    case = {"hidden": [{"label": label, "text": "[redacted]", "path": f"ctx.{path}", "scoped": True, "maskedAs": "[redacted]"} for path, label in fields.items()], "safe": []}
    for survivor in (None, *fields.values()):
        masked = {label: {"password": "kept" if label == survivor else "[redacted]"} for label in fields.values()}
        ctx = {"service.prod": masked["literal"], "service": {"prod": masked["nested"]}, "back\\slash": masked["backslash"]}
        assert evaluate_case(case, json.dumps({"ctx": ctx}))["missed"] == ([survivor] if survivor else []), survivor


@pytest.mark.parametrize("segment", ["01", "00", "+1", "-1", "1_0", "\u0661", "\u00b2", "1\n", "", "2"])
def test_only_canonical_indices_name_a_list_element(segment: str) -> None:
    case = {"hidden": [{"label": "masked", "text": "[redacted]", "path": f"ctx.{segment}", "scoped": True, "maskedAs": "[redacted]"}], "safe": []}
    assert evaluate_case(case, json.dumps({"ctx": ["[redacted]", "[redacted]"]}))["missed"] == ["masked"]
    assert evaluate_case(case, json.dumps({"ctx": {segment: "[redacted]"}}))["hidden"] == ["masked"]
    assert read_path(["first", "second"], "1") == "second"


@pytest.mark.parametrize(
    ("serialized", "text"),
    [
        ("1e-07", "1e-7"), ("1.5e-07", "1.5e-7"), ("1e-06", "0.000001"), ("0.00012", "0.00012"), ("-1.25", "-1.25"),
        ("120.0", "120"), ("-0.0", "0"), ("1e+16", "10000000000000000"), ("1.5e+16", "15000000000000000"),
        ("123456789012345678901", "123456789012345680000"), ("1e+21", "1e+21"), ("1.25e+22", "1.25e+22"), ("1e400", "Infinity"),
    ],
)
def test_surviving_numbers_read_as_in_javascript(serialized: str, text: str) -> None:
    event = f'{{"count": {serialized}}}'
    assert flatten(parse_event(event)) == f"count{SEPARATOR}{text}"
    case = {"hidden": [{"label": "number", "text": text}, {"label": "scoped", "text": text, "path": "count", "scoped": True}], "safe": []}
    assert evaluate_case(case, event)["missed"] == ["number", "scoped"]


def test_safe_numbers_compare_as_javascript_doubles() -> None:
    case = {"hidden": [], "safe": [{"label": "count", "text": "1", "path": "count", "value": 1, "hasValue": True}]}
    assert evaluate_case(case, '{"count": 1.0}')["kept"] == ["count"]
    assert evaluate_case(case, '{"count": true}')["lost"] == ["count"]
    with pytest.raises(ValueError, match="NaN is not JSON"):
        evaluate_case(case, '{"count": NaN}')


def test_fragments_match_javascript_whitespace_and_length() -> None:
    assert fragments("abc\x85def ghi\ufeffjkl") == ["abc\x85def", "ghi", "jkl"]
    assert fragments("\U0001f600\U0001f600 a") == ["\U0001f600\U0001f600"]


def test_logfn_python_exported_cases_match_recorded_floor() -> None:
    exported = json.loads(CASES_FILE.read_text(encoding="utf-8"))
    floor = json.loads(FLOOR_FILE.read_text(encoding="utf-8"))
    assert exported["schema"] == "logfn-python-cases.v1"

    cases: list[dict[str, Any]] = exported["cases"]
    assert sorted(case["id"] for case in cases) == sorted(floor["cases"].keys())

    requests = [
        {
            "input": decode_value(case["request"]["input"]),
            "options": decode_value(case["request"]["options"]),
            "layers": decode_value(case["request"]["layers"]),
        }
        for case in cases
    ]
    replies = run_driver([case["id"] for case in cases], requests)
    recorded: dict[str, dict[str, list[str]]] = {}
    for case, reply in zip(cases, replies, strict=True):
        entry = evaluate_case(case, reply["output"])
        recorded[case["id"]] = entry
        if case["status"] == "shipped":
            assert entry["missed"] == [] and entry["lost"] == [], case["id"]

    assert recorded == floor["cases"]


def test_logfn_python_subclass_hooks_reach_unredacted_output() -> None:
    exported = json.loads(CASES_FILE.read_text(encoding="utf-8"))
    subclass_cases = [case for case in exported["cases"] if case["id"].startswith("logfn/subclass-")]
    assert [case["id"] for case in subclass_cases] == [
        "logfn/subclass-serialization",
        "logfn/subclass-serialization-python",
    ]

    requests = [
        {
            "input": decode_value(case["request"]["input"]),
            "options": decode_value(case["request"]["options"]),
            "layers": decode_value(case["request"]["layers"]),
            "raw": True,
        }
        for case in subclass_cases
    ]
    replies = run_driver([case["id"] for case in subclass_cases], requests)
    by_id = {case["id"]: reply["hooks"] for case, reply in zip(subclass_cases, replies, strict=True)}

    basic = by_id["logfn/subclass-serialization"]
    assert "serializer-private" in basic["str"]
    assert "serializer-private" in basic["reduce"]
    assert "kept-one" in basic["iterated"] and "serializer-private" not in basic["iterated"]

    py_case = by_id["logfn/subclass-serialization-python"]
    assert "reduce-private" in py_case["str"] and "iter-private" not in py_case["str"]
    assert "reduce-private" in py_case["reduce"] and "iter-private" not in py_case["reduce"]
    assert "iter-private" in py_case["iterated"] and "reduce-private" not in py_case["iterated"]
