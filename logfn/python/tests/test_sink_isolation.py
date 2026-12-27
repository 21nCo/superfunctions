import copy
from collections.abc import Iterator
from typing import Any

import pytest

from logfn import create_logger, redact
from logfn.types import LogEvent, PipelineStage
from logfn.validation import MAX_TRAVERSAL


class ChangingSink:
    """Records what it received, then changes the batch, the event and everything nested in it."""

    def __init__(self) -> None:
        self.received: list[list[LogEvent]] = []

    def __call__(self, batch: list[LogEvent]) -> None:
        self.received.append(copy.deepcopy(batch))
        event: Any = batch[0]
        event["ctx"]["user"]["roles"][0]["name"] = "changed"
        event["ctx"]["user"]["roles"].append("changed")
        event["ctx"]["user"]["id"] = "changed"
        event["ctx"]["added"] = "changed"
        event["tags"].append("changed")
        event["msg"] = "changed"
        del event["name"]
        batch.append(event)


class KeepingSink:
    """Keeps the events it received, unchanged and not copied."""

    def __init__(self) -> None:
        self.events: list[Any] = []

    def __call__(self, batch: list[LogEvent]) -> None:
        self.events.extend(batch)


def log_through(*pipeline: PipelineStage, ctx: Any = None) -> list[Any]:
    """Logs one event and returns what each of two sinks received."""
    sinks = [KeepingSink(), KeepingSink()]
    errors: list[BaseException] = []
    logger = create_logger(
        "svc", sinks=list(sinks), level="info", pipeline=list(pipeline), on_error=lambda error, _: errors.append(error)
    )
    logger.info("hello", ctx)
    assert errors == []
    assert [len(sink.events) for sink in sinks] == [1, 1]
    return [sink.events[0] for sink in sinks]


def with_fields(fields: dict[str, Any], spent: bool) -> PipelineStage:
    """Adds fields, userId last. With ``spent``, a field before userId uses up the budget extra fields share."""
    filler = {"filler": [0] * MAX_TRAVERSAL, "late": "dropped"} if spent else {}

    def stage(event: Any) -> Any:
        return {**event, **fields, **filler, "userId": "lower"}

    return stage


def test_a_sink_that_changes_an_event_changes_it_for_no_other_sink_and_not_for_the_caller() -> None:
    first, kept, last = ChangingSink(), KeepingSink(), ChangingSink()
    context = {"user": {"id": "u1", "roles": [{"name": "admin"}, "reader"]}}
    tags = ["a"]
    logger = create_logger("svc", sinks=[first, kept, last], level="info")
    logger.info("hello", context, tags)

    user = {"id": "u1", "roles": [{"name": "admin"}, "reader"]}
    expected = {"level": "info", "msg": "hello", "name": "svc", "version": "0", "tags": ["a"], "ctx": {"user": user}}
    for received in (first.received, [kept.events], last.received):
        assert len(received) == 1
        assert len(received[0]) == 1
        event: Any = dict(received[0][0])
        assert event.pop("ts")
        assert event == expected
    assert context == {"user": user}
    assert tags == ["a"]


@pytest.mark.parametrize("spent", [False, True])
def test_names_that_differ_only_in_case_keep_their_own_values(spent: bool) -> None:
    upper = {"USERID": "upper id", "MSG": "upper msg", "Name": "upper name", "Level": "upper level"}
    for event in log_through(with_fields(upper, spent)):
        assert {name: event[name] for name in upper} == upper
        assert (event["userId"], event["msg"], event["name"], event["level"]) == ("lower", "hello", "svc", "info")
        assert "late" not in event


@pytest.mark.parametrize("spent", [False, True])
def test_a_redacted_name_does_not_change_the_allowed_one(spent: bool) -> None:
    stage = with_fields({"USERID": "upper id"}, spent)
    for event in log_through(stage, redact(keys=["userId"], allowlist=["userId"])):
        assert event["USERID"] == "[redacted]"
        assert event["userId"] == "lower"


def test_a_dictionary_that_fails_past_the_budget_does_not_lose_the_event() -> None:
    class FailsLate(dict[str, Any]):
        def items(self) -> Iterator[tuple[str, Any]]:  # type: ignore[override]
            for key, value in super().items():
                if key == "late":
                    raise RuntimeError("read past the budget")
                yield key, value

    def fail_late(event: Any) -> Any:
        return FailsLate(event)

    for event in log_through(with_fields({}, True), fail_late):
        assert (event["msg"], event["userId"]) == ("hello", "lower")
        assert "late" not in event


class Text(str):
    pass


class Count(int):
    pass


class Ratio(float):
    pass


@pytest.mark.parametrize("value", [Text("text"), Count(7), Ratio(0.5)])
def test_a_value_of_a_scalar_subclass_is_the_same_object_in_every_sink(value: Any) -> None:
    first, second = log_through(ctx={"value": value, "nested": [{"value": value}]})
    for event in (first, second):
        assert event["ctx"]["value"] is value
        assert event["ctx"]["nested"][0]["value"] is value
    assert first["ctx"]["nested"][0] is not second["ctx"]["nested"][0]


class Alias(str):
    """A key that keeps its class as text and equals another text than its own."""

    equals: str

    def __new__(cls, text: str, equals: str) -> "Alias":
        alias = super().__new__(cls, text)
        alias.equals = equals
        return alias

    def __str__(self) -> str:
        return self

    def __eq__(self, other: object) -> bool:
        return self.equals == (other.equals if isinstance(other, Alias) else other)

    def __hash__(self) -> int:
        return hash(self.equals)


class ReportsText:
    """Not a string, but reports the class of one."""

    @property  # type: ignore[misc]
    def __class__(self) -> type:
        return str

    def __len__(self) -> int:
        return 1


def test_keys_and_values_of_an_applications_own_classes_are_kept_as_they_are() -> None:
    key, wrapper = Alias("own text", "other text"), ReportsText()
    first, second = log_through(ctx={key: {"wrapper": wrapper, "object": object()}, "plain": [1]})
    for event in (first, second):
        kept, plain = event["ctx"]
        assert kept is key
        assert plain == "plain"
        assert event["ctx"][key]["wrapper"] is wrapper
        assert event["ctx"][key]["object"] == "[unserializable]"
    assert first["ctx"][key] is not second["ctx"][key]
