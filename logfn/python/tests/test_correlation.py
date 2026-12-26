import asyncio
import pickle
import re
import sys
from typing import Any, cast
from unittest.mock import Mock

import pytest

from logfn import LogCorrelation, LogCorrelationOverrides, Logger, create_logger, with_request_ids
from logfn.types import LogEvent
from logfn.validation import MAX_TRAVERSAL


class CustomRestoreLogger(Logger):
    def __getattr__(self, name: str) -> Any:
        raise AttributeError(name)

    def __getstate__(self) -> dict[str, Any]:
        state = object.__getattribute__(self, "__dict__").copy()
        # Serialize only state that existed before the correlation option.
        state.pop("correlation", None)
        state.pop("_logfn_correlation", None)
        return state

    def __setstate__(self, state: dict[str, Any]) -> None:
        object.__getattribute__(self, "__dict__").update(state)


class HiddenStateLogger(CustomRestoreLogger):
    def __getattribute__(self, name: str) -> Any:
        if name == "__dict__":
            raise AttributeError(name)
        return super().__getattribute__(name)


@pytest.mark.parametrize("logger_type", [CustomRestoreLogger, HiddenStateLogger])
def test_old_pickle_with_subclass_hooks_still_delivers(logger_type: type[CustomRestoreLogger]) -> None:
    events: list[LogEvent] = []
    logger = logger_type("app", [events.extend])
    restored = pickle.loads(pickle.dumps(logger))

    restored.info("restored")
    restored.child(correlation={"requestId": "child-request"}).info("child")
    asyncio.run(restored.flush())

    received = restored.sinks[0].__self__
    assert [event["msg"] for event in received] == ["restored", "child"]
    assert "requestId" not in received[0]
    assert received[1]["requestId"] == "child-request"


def test_logger_does_not_assign_a_subclass_correlation_property() -> None:
    class LoggerWithCorrelationProperty(Logger):
        @property
        def correlation(self) -> str:
            return "subclass-value"

    events: list[LogEvent] = []
    logger = LoggerWithCorrelationProperty("app", [events.extend])
    logger.info("kept")

    assert logger.correlation == "subclass-value"
    assert [event["msg"] for event in events] == ["kept"]


def test_top_level_correlation_inheritance_and_input_isolation() -> None:
    events: list[LogEvent] = []
    ids: LogCorrelation = {
        "traceId": "a" * 32,
        "spanId": "b" * 16,
        "requestId": "request",
        "userId": "parent",
        "tenantId": "tenant",
    }
    logger = create_logger("app", [events.extend], correlation=ids)
    ids["requestId"] = "mutated"
    override: LogCorrelation = {"userId": "child"}
    child = logger.child(correlation=override)
    override["userId"] = "mutated"
    child.child().info("child", ctx={"requestId": "context-only"})
    logger.info("parent")
    assert events[0]["userId"] == "child"
    assert events[1]["userId"] == "parent"
    for event in events:
        assert event["traceId"] == "a" * 32
        assert event["spanId"] == "b" * 16
        assert event["requestId"] == "request"
        assert event["tenantId"] == "tenant"
    assert events[0]["ctx"]["requestId"] == "context-only"


def test_direct_logger_correlation_reaches_pipeline() -> None:
    events: list[LogEvent] = []
    logger = Logger("app", [events.extend], correlation={"requestId": "supplied"}, pipeline=[with_request_ids()])
    logger.info("first")
    logger.info("second")
    assert all(event["requestId"] == "supplied" for event in events)
    assert all(re.fullmatch(r"[0-9a-f]{32}", event["traceId"]) for event in events)
    assert events[0]["traceId"] != events[1]["traceId"]


def test_request_ids_preserve_supplied_values_and_generation_controls() -> None:
    events: list[LogEvent] = []
    create_logger(
        "app", [events.extend], correlation={"traceId": "external-trace"}, pipeline=[with_request_ids()]
    ).info("partial")
    assert events[0]["traceId"] == "external-trace"
    assert events[0]["requestId"]
    create_logger("app", [events.extend], pipeline=[with_request_ids(False, False)]).info("disabled")
    assert "traceId" not in events[1] and "requestId" not in events[1]


def test_none_clears_an_inherited_field() -> None:
    events: list[LogEvent] = []
    logger = Logger("app", [events.extend], correlation={"userId": "user", "requestId": "request"})
    logger.child(correlation={"userId": None}).info("cleared")
    assert events[0]["requestId"] == "request"
    assert "userId" not in events[0]
    cleared: LogCorrelationOverrides = {"requestId": None, "userId": "other"}
    logger.child(correlation=cleared).info("replaced")
    assert events[1]["userId"] == "other"
    assert "requestId" not in events[1]


def test_other_keys_and_non_dict_values_are_ignored() -> None:
    events: list[LogEvent] = []
    extra = cast(Any, {"level": "fatal", "msg": "spoofed", "other": 1, "requestId": "request"})
    Logger("app", [events.extend], correlation=extra).info("real")
    Logger("app", [events.extend], correlation=cast(Any, "text")).info("none")
    assert events[0]["level"] == "info" and events[0]["msg"] == "real" and events[0]["requestId"] == "request"
    assert "other" not in events[0]
    assert set(events[1]) == {"ts", "level", "msg", "name", "version"}


def test_an_id_that_is_not_a_string_is_written_as_text() -> None:
    events: list[LogEvent] = []
    logger = Logger("app", [events.extend], correlation={"userId": "parent", "tenantId": "parent"})
    ids = cast(Any, {"userId": 42, "tenantId": {"id": 1}, "requestId": Mock(spec=float)})
    logger.child(correlation=ids).info("child")
    assert events[0]["userId"] == "42"
    assert events[0]["tenantId"] == events[0]["requestId"] == "[unserializable]"


@pytest.mark.parametrize("use_child", [False, True], ids=["root", "child"])
def test_an_integer_id_beyond_the_string_conversion_limit(use_child: bool) -> None:
    if not 0 < getattr(sys, "get_int_max_str_digits", lambda: 0)() <= 5000:
        pytest.skip("integer conversion limit must be enabled and at most 5000 digits")
    events: list[LogEvent] = []
    ids = cast(LogCorrelation, {"requestId": 10**5000})
    if use_child:
        logger = Logger("app", [events.extend]).child(correlation=ids)
    else:
        logger = Logger("app", [events.extend], correlation=ids)
    logger.info("kept")

    assert events[0]["requestId"] == "[unserializable]"


def test_a_long_id_reaches_the_pipeline_in_full_and_is_bounded_after_it() -> None:
    events: list[LogEvent] = []
    long_id = "x" * MAX_TRAVERSAL + "request-suffix"

    def shorten(event: LogEvent) -> LogEvent:
        return {**event, "requestId": event["requestId"][-14:]}

    logger = Logger("app", [events.extend], correlation={"requestId": long_id}, pipeline=[shorten])
    logger.info("parent")
    logger.child(correlation={"requestId": long_id}).info("child")
    Logger("app", [events.extend], correlation={"requestId": long_id}).info("not shortened")
    assert [event["requestId"] for event in events] == ["request-suffix", "request-suffix", "[max-size]"]
