"""Pytest entry point that checks the LogFn Python redaction corpus floor on Python 3.11+.

Runs the same `drivers/logfn_python.py` worker process that Vitest uses over the exported
`floor/logfn-python-cases.json` case file and verifies the evaluated result matches
`floor/logfn-python.json` exactly.
"""

from __future__ import annotations

import json
import math
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

CORPUS_DIR = Path(__file__).resolve().parent
REPO_ROOT = CORPUS_DIR.parents[3]
DRIVER = CORPUS_DIR / "drivers" / "logfn_python.py"
LOGFN_SRC = REPO_ROOT / "logfn" / "python" / "src"
LOGFN_TESTS = REPO_ROOT / "logfn" / "python" / "tests"
CASES_FILE = CORPUS_DIR / "floor" / "logfn-python-cases.json"
FLOOR_FILE = CORPUS_DIR / "floor" / "logfn-python.json"

SEPARATOR = "\n\u0000\n"
FRAGMENT_SPLIT = re.compile(r'[\s\ufeff,;&#"\'=:/@?]+')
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
    return [part for part in FRAGMENT_SPLIT.split(text) if len(part) >= 3 and part != text]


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


def evaluate_case(case: dict[str, Any], value: Any) -> dict[str, list[str]]:
    """Mirrors `evaluate` in `evaluate.ts` for `mode: 'redact'`."""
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
            visible = visible_in(output, text, exact)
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


def run_driver(requests: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Runs `drivers/logfn_python.py` once over `requests` and cleanly terminates it."""
    proc = subprocess.Popen(
        [sys.executable, "-I", str(DRIVER), str(LOGFN_SRC), str(LOGFN_TESTS)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
    replies: list[dict[str, Any]] = []
    try:
        for request in requests:
            proc.stdin.write(json.dumps(request) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            assert line, f"logfn_python.py exited early: {proc.stderr.read()}"
            reply = json.loads(line)
            assert "error" not in reply, f"logfn_python.py error: {reply['error']}"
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
    return replies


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
    replies = run_driver(requests)
    recorded: dict[str, dict[str, list[str]]] = {}
    for case, reply in zip(cases, replies, strict=True):
        entry = evaluate_case(case, json.loads(reply["output"]))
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
    replies = run_driver(requests)
    by_id = {case["id"]: reply["hooks"] for case, reply in zip(subclass_cases, replies, strict=True)}

    basic = by_id["logfn/subclass-serialization"]
    assert "serializer-private" in basic["str"]
    assert "serializer-private" in basic["reduce"]
    assert "kept-one" in basic["iterated"] and "serializer-private" not in basic["iterated"]

    py_case = by_id["logfn/subclass-serialization-python"]
    assert "reduce-private" in py_case["str"] and "iter-private" not in py_case["str"]
    assert "reduce-private" in py_case["reduce"] and "iter-private" not in py_case["reduce"]
    assert "iter-private" in py_case["iterated"] and "reduce-private" not in py_case["iterated"]
