import copy
from typing import Any, cast
from unittest.mock import Mock

import pytest

from logfn import Logger, redact_event
from logfn.types import LogEvent
from logfn.validation import MAX_TRAVERSAL


def test_every_sink_is_isolated_from_nested_changes_by_the_others() -> None:
    seen: list[LogEvent] = []
    received: list[LogEvent] = []

    def mutate(batch: list[LogEvent]) -> None:
        event = batch[0]
        seen.append(copy.deepcopy(event))
        event["msg"] = event["requestId"] = "mutated"
        event["ctx"]["user"]["roles"].append("mutated")
        event["tags"].append("mutated")
        batch.clear()
        received.append(event)

    logger = Logger("app", [mutate, mutate], correlation={"requestId": "request"})
    ctx = {"user": {"roles": ["reader"]}}
    logger.info("original", ctx, ["tag"])
    assert len(seen) == 2
    assert all(event == seen[0] for event in seen)
    assert seen[0]["msg"] == "original" and seen[0]["requestId"] == "request"
    assert seen[0]["ctx"] == ctx == {"user": {"roles": ["reader"]}}
    assert seen[0]["tags"] == ["tag"]
    assert len(received) == len({id(event) for event in received}) == 2


def test_schema_key_subclass_keeps_the_canonical_message() -> None:
    class CaseInsensitiveKey(str):
        def __hash__(self) -> int:
            return hash(self.lower())

        def __eq__(self, other: object) -> bool:
            return isinstance(other, str) and self.lower() == other.lower()

    def replace_message_key(event: LogEvent) -> LogEvent:
        key = CaseInsensitiveKey("MSG")
        return cast(LogEvent, {key if name == "msg" else name: value for name, value in event.items()})

    events: list[LogEvent] = []
    Logger("app", [events.extend, events.extend], pipeline=[replace_message_key]).info("kept")

    assert [event["msg"] for event in events] == ["kept", "kept"]
    assert all("MSG" not in event for event in events)


@pytest.mark.parametrize("past_budget", [False, True])
def test_redaction_uses_the_real_text_of_a_schema_alias(past_budget: bool) -> None:
    class SchemaAlias(str):
        def __hash__(self) -> int:
            return hash("userId")

        def __eq__(self, other: object) -> bool:
            return isinstance(other, str) and str.__str__(other) == "userId"

    extra = {"extra": "x" * MAX_TRAVERSAL} if past_budget else {}
    event = cast(LogEvent, {**extra, SchemaAlias("password"): "test-password", "requestId": "kept"})
    redacted = {str.__str__(key): value for key, value in redact_event(event).items()}

    assert "userId" not in redacted
    assert redacted["requestId"] == "kept"
    if not past_budget:
        assert redacted["password"] == "[redacted]"


def test_scalar_subclasses_reach_every_sink_as_plain_values() -> None:
    class Text(str):
        labels: list[str]

        def __str__(self) -> str:
            return self

    class Whole(int):
        pass

    class Real(float):
        pass

    def text(value: str) -> Text:
        labelled = Text(value)
        labelled.labels = ["kept"]
        return labelled

    events: list[Any] = []
    value = text("value")
    logger = Logger(text("app"), [events.extend, lambda batch: events.extend(batch)])
    ctx = {text("key"): value, "whole": Whole(7), "real": Real(-0.0), "nested": [value], "flag": True}
    logger.info(text("message"), ctx, [text("tag")])
    logger.child(correlation={"requestId": text("request")}).info("second")

    def scalars(node: Any) -> list[Any]:
        if isinstance(node, dict):
            return [scalar for pair in node.items() for item in pair for scalar in scalars(item)]
        return [scalar for item in node for scalar in scalars(item)] if isinstance(node, list) else [node]

    assert len(events) == 4
    assert {type(scalar) for scalar in scalars(events)} == {str, int, float, bool}
    assert events[0] == events[1]
    assert events[0]["ctx"] == {"key": "value", "whole": 7, "real": 0.0, "nested": ["value"], "flag": True}
    assert str(events[0]["ctx"]["real"]) == str(events[1]["ctx"]["real"]) == "-0.0"
    assert value.labels == ["kept"]


@pytest.mark.parametrize("kind", [str, int, float, bool])
def test_a_value_that_only_reports_a_scalar_class_does_not_drop_the_event(kind: type) -> None:
    errors: list[BaseException] = []
    events: list[Any] = []
    logger = Logger("app", [events.extend], on_error=lambda error, _: errors.append(error))
    logger.info("kept", {"value": Mock(spec=kind), "other": 1})
    assert errors == []
    assert [event["ctx"] for event in events] == [{"value": "[unserializable]", "other": 1}]
