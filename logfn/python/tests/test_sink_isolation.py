import asyncio
import copy
import json
from collections.abc import Callable, Iterator
from typing import Any

import pytest

from logfn import SinkConsole, SinkHttp, create_logger, redact
from logfn.redact import _Redactor
from logfn.types import LogEvent, PipelineStage
from logfn.validation import MAX_TRAVERSAL, json_bytes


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


class PlainAlias(Alias):
    """An Alias whose text conversion gives a plain string."""

    __hash__ = Alias.__hash__

    def __str__(self) -> str:
        return str.__str__(self)


class Named:
    """A key that is no string and has a text."""

    def __init__(self, text: str, _equals: str) -> None:
        self.text = text

    def __str__(self) -> str:
        return self.text


FILLER = {"filler": "x" * MAX_TRAVERSAL}


def reports(scalar: type, length: Any = None) -> Any:
    class Reports:
        @property  # type: ignore[misc]
        def __class__(self) -> type:
            return scalar

        __len__ = length

        def __str__(self) -> str:
            return "test-private-text"

    return Reports()


@pytest.mark.parametrize("scalar", [str, int, float])
@pytest.mark.parametrize("pipeline", [[], [redact()]], ids=["plain", "redacted"])
def test_a_value_that_only_reports_a_scalar_class_does_not_drop_the_event(
    scalar: type, pipeline: list[PipelineStage]
) -> None:
    for event in log_through(*pipeline, ctx={"value": reports(scalar)}):
        assert event["msg"] == "hello"
        assert b"[unserializable]" in json_bytes(event["ctx"])
        assert b"test-private-text" not in json_bytes(event)


class Unreadable:
    def __init__(self, error: BaseException) -> None:
        self.error = error

    def __str__(self) -> str:
        raise self.error


class UnreadableList(list[Any]):
    def __iter__(self) -> Iterator[Any]:
        raise RuntimeError("test-private-text")


@pytest.mark.parametrize("spent", [False, True])
@pytest.mark.parametrize("name", ["msg", "tags", "ctx", "userId"])
def test_a_field_that_cannot_be_copied_is_marked_and_the_others_are_kept(name: str, spent: bool) -> None:
    value: Any = Unreadable(RuntimeError("test-private-text")) if name == "msg" else {"items": UnreadableList([1])}
    if name == "tags":
        value = [reports(float)]

    def stage(event: Any) -> Any:
        return {**(FILLER if spent else {}), **event, "tenantId": "t1", name: value}

    for event in log_through(stage, redact()):
        marked = {"ctx": {"ctx": "[unserializable]"}, "tags": ["[unserializable]"]}
        assert event[name] == marked.get(name, "[unserializable]")
        assert (event["name"], event["level"], event["tenantId"]) == ("svc", "info", "t1")
        assert b"test-private-text" not in json_bytes(event)


def test_an_extra_field_that_cannot_be_copied_is_marked() -> None:
    def stage(event: Any) -> Any:
        return {"extra": UnreadableList([1]), **event, "after": 1}

    for event in log_through(stage):
        assert (event["extra"], event["after"], event["msg"]) == ("[unserializable]", 1, "hello")


def test_a_field_whose_name_cannot_be_read_is_marked_with_its_value() -> None:
    name = Unreadable(RuntimeError("test-private-text"))

    def stage(event: Any) -> Any:
        return {**event, name: "test-one", "note": "kept"}

    for event in log_through(stage):
        assert (event["msg"], event["note"], event["[unserializable]"]) == ("hello", "kept", "[unserializable]")
        assert "test-one" not in str(event)


def test_only_an_exception_is_replaced_by_the_marker() -> None:
    def stage(event: Any) -> Any:
        return {**event, "msg": Unreadable(KeyboardInterrupt())}

    with pytest.raises(KeyboardInterrupt):
        log_through(stage)


@pytest.mark.parametrize("special", [Named, Alias, PlainAlias])
@pytest.mark.parametrize(
    ("options", "fields"),
    [
        ({}, lambda special: {"auth": "test-one", special("auth", "other"): "test-two"}),
        ({}, lambda special: {special("auth", "other"): "test-one", "auth": "test-two"}),
        ({}, lambda special: {special("auth", "one"): "test-one", special("auth", "two"): "test-two"}),
        ({}, lambda special: {"auth": "test-one", special("auth#7", "other"): "test-two"}),
        ({"keys": ["pin"]}, lambda special: {"pin": "test-one", special("pin", "another"): "test-two"}),
    ],
    ids=["plain-first", "plain-last", "two-special", "own-number", "keys"],
)
def test_a_second_field_with_the_text_of_a_sensitive_name_is_redacted_too(
    special: Any, options: dict[str, Any], fields: Callable[[Any], dict[str, Any]]
) -> None:
    def stage(event: Any) -> Any:
        return {**event, **fields(special)}

    for event in log_through(stage, redact(**options)):
        extra = [value for key, value in event.items() if key not in ("ts", "level", "msg", "name", "version")]
        assert extra == ["[redacted]", "[redacted]"]


def test_a_name_with_a_number_is_kept_when_it_is_allowlisted_or_not_sensitive() -> None:
    kept = {"auth#2": "kept", "note#2": "kept", "auth#x": "kept"}

    def stage(event: Any) -> Any:
        return {**event, **kept, "auth#3": "test-one"}

    for event in log_through(stage, redact(allowlist=["auth#2"])):
        assert {name: event[name] for name in kept} == kept
        assert event["auth#3"] == "[redacted]"


@pytest.mark.parametrize("deeper", [False, True], ids=["root", "deeper"])
@pytest.mark.parametrize("special", [Named, Alias, PlainAlias])
def test_a_second_key_inside_ctx_with_the_text_of_a_sensitive_name_is_redacted_too(special: Any, deeper: bool) -> None:
    entries = {
        "auth": "test-one",
        special("auth", "one"): "test-two",
        special("auth", "two"): "test-three",
        "auth#2#2": "test-four",
        "pin": "test-five",
        special("pin", "one"): "test-six",
        "note#2": "kept",
        "auth#x": "kept",
        "auth#9": "kept",
    }
    stage = redact(keys=["pin"], allowlist=["user.auth#9" if deeper else "auth#9"])
    for event in log_through(stage, ctx={"user": entries} if deeper else entries):
        written = event["ctx"]["user"] if deeper else event["ctx"]
        assert len(written) == len(entries)
        assert {name for name, value in written.items() if value == "kept"} == {"note#2", "auth#x", "auth#9"}
        assert {value for value in written.values() if value != "kept"} == {"[redacted]"}


@pytest.mark.parametrize("place", ["root", "deeper", "field"])
def test_a_name_that_only_reads_as_sensitive_once_written_is_redacted_for_its_second_key_too(place: str) -> None:
    keys = ("session a@example.test", "session b@example.test", "/cb?token=test-a", "/cb?token=test-b")
    entries = {**dict.fromkeys(keys, "test-value"), "note": "kept", "note#2": "kept"}
    stage = redact(replacement="***")

    def fields(event: Any) -> Any:
        return {**event, **entries}

    pipeline = [fields, stage] if place == "field" else [stage]
    for event in log_through(*pipeline, ctx={"user": entries} if place == "deeper" else entries):
        written = {"root": event["ctx"], "deeper": event["ctx"].get("user"), "field": event}[place]
        assert "test-value" not in str(event)
        assert (written["note"], written["note#2"], written["session ***#2"]) == ("kept", "kept", "***")
        assert stage(event) == event


@pytest.mark.parametrize("pipeline", [[], [redact()]], ids=["plain", "redacted"])
def test_an_event_whose_ctx_cannot_be_copied_is_printed_and_sent_with_the_others(
    pipeline: list[PipelineStage], capsys: pytest.CaptureFixture[str]
) -> None:
    sent: list[Any] = []

    async def transport(url: str, body: bytes, headers: dict[str, str], timeout: float) -> int:
        sent.extend(json.loads(body)["events"])
        return 200

    async def log() -> None:
        http = SinkHttp("https://collector.test/ingest", transport=transport)
        logger = create_logger("svc", sinks=[SinkConsole(color=False), http], level="info", pipeline=pipeline)
        logger.info("first", {"id": 1})
        logger.info("second", {Unreadable(RuntimeError("test-private-text")): 1})
        await logger.flush()

    asyncio.run(log())
    assert [event["ctx"] for event in sent] == [{"id": 1}, {"ctx": "[unserializable]"}]
    printed = capsys.readouterr().out
    assert "first id=1" in printed and "second ctx=[unserializable]" in printed


def test_a_name_with_two_numbers_is_redacted_like_the_name_without_them() -> None:
    secret = {"auth": "test-one", "auth#2": "test-two", "auth#2#2": "test-three", "pin#1#2": "test-four"}
    kept = {"auth#4#2": "kept", "note#2#2": "kept", "auth#x#2": "kept", "#2#2": "kept"}

    def stage(event: Any) -> Any:
        return {**event, **secret, **kept}

    for event in log_through(stage, redact(keys=["pin#1"], allowlist=["auth#4#2"])):
        assert {name: event[name] for name in secret} == dict.fromkeys(secret, "[redacted]")
        assert {name: event[name] for name in kept} == kept


@pytest.mark.parametrize("keys", [["pin#1"], ["pin1"], ["pin"]])
def test_a_name_is_redacted_when_any_of_its_shorter_names_is_an_own_key(keys: list[str]) -> None:
    secret = dict.fromkeys(["pin#1#2", "pin#1#2#2", "pin#1#2#2#2"], "test-value")
    kept = {"note#2": "kept", "note#1#2#2": "kept", "pin#x#2#2": "kept", "pin#1#3#2": "kept"}
    stage = redact(keys=keys, allowlist=["pin#1#3#2", "user.pin#1#3#2"])
    for event in log_through(lambda event: {**event, **secret, **kept}, stage, ctx={**secret, "user": {**secret, **kept}}):
        assert "test-value" not in str(event)
        for written in (event, event["ctx"]["user"]):
            assert {name: written[name] for name in kept} == kept
    for event in log_through(redact(), ctx=secret):
        assert event["ctx"] == secret


def test_a_name_with_very_many_numbers_is_redacted_after_a_few_steps(monkeypatch: pytest.MonkeyPatch) -> None:
    tested: list[str] = []
    is_sensitive = _Redactor.is_sensitive
    monkeypatch.setattr(_Redactor, "is_sensitive", lambda self, key: tested.append(key) or is_sensitive(self, key))
    stage, name = redact(), "note" + "#1" * 20_000
    tested.clear()
    event: Any = {"ts": 0, "level": "info", "msg": "m", "ctx": {name: "test-value"}, name: "test-value"}
    written: Any = stage(event)
    assert (written[name], written["ctx"][name]) == ("[redacted]", "[redacted]")
    assert len(tested) < 60


def test_a_late_value_whose_class_cannot_be_hashed_is_delivered() -> None:
    class Unhashable(type):
        __hash__ = None  # type: ignore[assignment]

    class Message(metaclass=Unhashable):
        def __str__(self) -> str:
            return "converted"

    def stage(event: Any) -> Any:
        return {**FILLER, **event, "msg": Message()}

    for event in log_through(stage):
        assert event["msg"] == "converted"


def test_a_list_that_reports_a_number_is_kept_as_it_is() -> None:
    class ReportsNumber(UnreadableList):
        @property  # type: ignore[misc]
        def __class__(self) -> type:
            return int

    value = ReportsNumber([1])
    for event in log_through(ctx={"value": value}):
        assert event["ctx"]["value"] is value
