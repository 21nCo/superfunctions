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


def format_number(value: float) -> str:
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return str(int(value))
    return str(value)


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


def read_path(value: Any, path: str) -> Any:
    """Mirrors `readPath` in `evaluate.ts`."""
    current = value
    for segment in path.split("."):
        if isinstance(current, dict):
            if segment not in current:
                return _MISSING
            current = current[segment]
        elif isinstance(current, list):
            if not segment.isdigit():
                return _MISSING
            index = int(segment)
            if index < 0 or index >= len(current):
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
    """Mirrors `isDeepStrictEqual` for JSON values (distinguishing bool from int)."""
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(strict_equal(a, b) for a, b in zip(left, right, strict=True))
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(strict_equal(left[k], right[k]) for k in left)
    return type(left) is type(right) and left == right


def visible_in(output: str, text: str, exact: bool = False) -> bool:
    return text in output or (not exact and any(part in output for part in fragments(text)))


def evaluate_case(case: dict[str, Any], serialized: str) -> dict[str, list[str]]:
    """Mirrors `evaluate` in `evaluate.ts` for `mode: 'redact'`; `serialized` is the event's JSON text."""
    value = json.loads(serialized)
    output = flatten(value)
    hidden: list[str] = []
    missed: list[str] = []
    kept: list[str] = []
    lost: list[str] = []

    for span in case["hidden"]:
        text = str(decode_value(span["text"]))
        exact = bool(span.get("exact"))
        if span.get("scoped"):
            scoped = read_path(value, span["path"])
            if scoped is _MISSING:
                visible = True
            else:
                scoped_text = scoped if isinstance(scoped, str) else flatten(scoped)
                visible = visible_in(scoped_text, text, exact)
        else:
            # Flattening drops JSON escapes and punctuation, so an exact text is looked for in the serialized event as well.
            visible = visible_in(output, text, exact) or (exact and text in serialized)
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
