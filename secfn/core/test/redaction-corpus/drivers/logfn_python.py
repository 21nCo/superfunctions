"""Runs corpus cases through the dev Python LogFn redactor, one JSON request per line.

Usage: python3 -I logfn_python.py <logfn/python/src> <logfn/python/tests>
Each request is {"input", "options", "layers"}; each reply is {"output": <redacted event as JSON text>} or {"error": <text>}.
"""

from __future__ import annotations

import io
import json
import sys
from typing import Any

sys.path[:0] = sys.argv[1:3]

from conformance_harness import vector_event  # noqa: E402
from logfn import redact_event  # noqa: E402


def subclass(spec: dict[str, Any]) -> list[Any]:
    """A list subclass holding ``items`` whose own text and pickle forms yield ``serialized``."""
    serialized = spec["serialized"]

    class Encoded(list):  # type: ignore[type-arg]
        def __repr__(self) -> str:
            return json.dumps(serialized)

        __str__ = __repr__

        def __reduce__(self):  # type: ignore[no-untyped-def]
            return (list, ([serialized],))

    return Encoded(spec["items"])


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


# -I ignores PYTHONIOENCODING and PYTHONUTF8, so both pipes are read and written as UTF-8 explicitly.
requests = io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8", newline="\n")
replies = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", newline="\n")

for line in requests:
    request = json.loads(line)
    try:
        event = vector_event({"input": request["input"], "layers": request.get("layers")})
        if "ctx" in event:
            event["ctx"] = with_subclasses(event["ctx"], set())
        redacted = redact_event(event, **(request.get("options") or {}))
        reply = {"output": json.dumps(redacted, ensure_ascii=False, default=str)}
    except Exception as error:  # a failed case is reported, not fatal
        reply = {"error": f"{type(error).__name__}: {error}"}
    replies.write(json.dumps(reply) + "\n")
    replies.flush()
