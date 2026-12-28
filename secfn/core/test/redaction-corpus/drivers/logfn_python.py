"""Runs corpus cases through the dev Python LogFn redactor, one JSON request per line.

Usage: python3 -I logfn_python.py <logfn/python/src> <logfn/python/tests>
Each request is {"input", "options", "layers"}; each reply is {"output": <redacted event as JSON text>} or {"error": <text>}.
"""

from __future__ import annotations

import io
import json
import pickle
import sys
from typing import Any

sys.path[:0] = sys.argv[1:3]

from conformance_harness import vector_event  # noqa: E402
from logfn import redact_event  # noqa: E402


def subclass(spec: dict[str, Any]) -> list[Any]:
    """A list subclass storing ``items``; iteration yields ``iterated`` and its text and pickle forms ``serialized``."""
    serialized = spec["serialized"]
    iterated = spec.get("iterated", spec["items"])

    class Encoded(list):  # type: ignore[type-arg]
        def __iter__(self):  # type: ignore[no-untyped-def]
            return iter(iterated)

        def __repr__(self) -> str:
            return json.dumps(serialized)

        __str__ = __repr__

        def __reduce__(self):  # type: ignore[no-untyped-def]
            return (list, ([serialized],))

    return Encoded(spec["items"])


def sink_form(value: Any) -> Any:
    """What a text sink writes: a list or dict subclass left in the event is written through its own ``str``."""
    if isinstance(value, (list, dict)) and type(value) not in (list, dict):
        return str(value)
    if type(value) is dict:
        return {key: sink_form(item) for key, item in value.items()}
    if type(value) is list:
        return [sink_form(item) for item in value]
    return value


def with_subclasses(value: Any, seen: set[int]) -> Any:
    if id(value) in seen:
        return value
    if isinstance(value, dict):
        if isinstance(value.get("$subclass"), dict) and len(value) == 1:
            return subclass(value["$subclass"])
        seen.add(id(value))
        for key in list(value):
            value[key] = with_subclasses(value[key], seen)
    elif isinstance(value, list):
        seen.add(id(value))
        for index, item in enumerate(value):
            value[index] = with_subclasses(item, seen)
    return value


def collect_subclasses(value: Any, seen: set[int], found: list[Any]) -> None:
    if id(value) in seen:
        return
    if isinstance(value, (list, dict)) and type(value) not in (list, dict):
        found.append(value)
        return
    if isinstance(value, dict):
        seen.add(id(value))
        for item in value.values():
            collect_subclasses(item, seen, found)
    elif isinstance(value, list):
        seen.add(id(value))
        for item in value:
            collect_subclasses(item, seen, found)


def subclass_hooks(event: dict[str, Any]) -> dict[str, str]:
    """Exercises each Python subclass hook separately: str(), __reduce__/pickle, and __iter__()."""
    found: list[Any] = []
    if "ctx" in event:
        collect_subclasses(event["ctx"], set(), found)
    return {
        "str": json.dumps([str(item) for item in found], ensure_ascii=False),
        "reduce": json.dumps([pickle.loads(pickle.dumps(item)) for item in found], ensure_ascii=False, default=str),
        "iterated": json.dumps([list(item) for item in found], ensure_ascii=False, default=str),
    }


# -I ignores PYTHONIOENCODING and PYTHONUTF8, so both pipes are read and written as UTF-8 explicitly.
requests = io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8", newline="\n")
replies = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", newline="\n")

for line in requests:
    request = json.loads(line)
    try:
        event = vector_event({"input": request["input"], "layers": request.get("layers")})
        if "ctx" in event:
            event["ctx"] = with_subclasses(event["ctx"], set())
        # "raw" skips redaction, so a test can show the fixture's own hooks do reach the output.
        raw = bool(request.get("raw"))
        redacted = event if raw else redact_event(event, **(request.get("options") or {}))
        reply: dict[str, Any] = {"output": json.dumps(sink_form(redacted), ensure_ascii=False, default=str)}
        if raw:
            reply["hooks"] = subclass_hooks(event)
    except Exception as error:  # a failed case is reported, not fatal
        reply = {"error": f"{type(error).__name__}: {error}"}
    replies.write(json.dumps(reply) + "\n")
    replies.flush()
