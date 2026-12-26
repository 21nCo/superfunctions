import asyncio
import copy
import gc
import pickle
import weakref
from datetime import date, datetime
from types import MethodType
from typing import Any
from unittest.mock import Mock

import pytest

from logfn import Logger, redact
from logfn.types import LogEvent


def quiet(batch: list[LogEvent]) -> None:
    return None


def test_children_share_attachment_and_idempotent_detach() -> None:
    events: list[LogEvent] = []
    logger = Logger("parent", [quiet])
    before = logger.child(name="before")
    detach = logger.add_sink(lambda batch: events.extend(batch))
    after = logger.child(name="after")
    before.info("one")
    after.info("two")
    logger.info("three")
    assert [event["name"] for event in events] == ["before", "after", "parent"]
    detach()
    detach()
    before.info("ignored")
    after.info("ignored")
    assert len(events) == 3


def test_async_delivery_remains_owned_after_detach_and_its_failure_is_reported() -> None:
    errors: list[str] = []

    async def scenario() -> None:
        gate = asyncio.Event()
        logger = Logger("parent", [quiet], on_error=lambda error, _: errors.append(str(error)))

        async def sink(batch: list[LogEvent]) -> None:
            await gate.wait()
            raise RuntimeError("storage unavailable")

        detach = logger.add_sink(sink)
        logger.child().info("pending")
        detach()
        flushing = asyncio.create_task(logger.flush())
        await asyncio.sleep(0.01)
        assert not flushing.done()
        gate.set()
        await flushing

    asyncio.run(scenario())
    assert errors == ["storage unavailable"]


def test_redacted_copies_buffer_flush_and_unhashable_sink() -> None:
    class Capture:
        def __init__(self) -> None:
            self.events: list[LogEvent] = []
            self.flushes = 0

        def __eq__(self, other: object) -> bool:
            return self is other

        def __call__(self, batch: list[LogEvent]) -> None:
            self.events.extend(batch)

        async def flush(self) -> None:
            self.flushes += 1

    logger = Logger("parent", [quiet], pipeline=[redact()])
    logger.add_sink(lambda batch: batch[0].update(msg="mutated"))
    sink = Capture()
    first = logger.add_sink(sink)
    second = logger.child().add_sink(sink)
    logger.info("safe", {"password": "test-password"})
    asyncio.run(logger.flush())
    assert len(sink.events) == sink.flushes == 1
    assert sink.events[0]["msg"] == "safe"
    assert "test-password" not in str(sink.events)
    first()
    first()
    logger.info("still attached")
    assert len(sink.events) == 2
    second()
    logger.info("detached")
    assert len(sink.events) == 2


def test_every_sink_is_isolated_from_nested_changes_by_the_others() -> None:
    seen: list[Any] = []
    received: list[Any] = []

    def mutating() -> Any:
        def sink(batch: list[Any]) -> None:
            event = batch[0]
            seen.append(copy.deepcopy(event))
            event["msg"] = event["requestId"] = "mutated"
            event["ctx"]["user"]["roles"].append("mutated")
            event["tags"].append("mutated")
            batch.clear()
            received.append(event)  # last: only a sink whose changes all succeeded counts

        return sink

    logger = Logger("app", [mutating(), mutating()], correlation={"requestId": "request"})
    logger.add_sink(mutating())
    logger.add_sink(mutating())
    ctx = {"user": {"roles": ["reader"]}}
    logger.info("original", ctx, ["tag"])
    assert len(seen) == 4
    assert all(event == seen[0] for event in seen)
    assert seen[0]["msg"] == "original" and seen[0]["requestId"] == "request"
    assert seen[0]["ctx"] == ctx == {"user": {"roles": ["reader"]}}
    assert seen[0]["tags"] == ["tag"]
    assert len(received) == len({id(event) for event in received}) == 4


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


def test_sync_failure_is_reported_without_interrupting_other_sinks() -> None:
    errors: list[str] = []
    events: list[LogEvent] = []
    logger = Logger("parent", [quiet], on_error=lambda error, _: errors.append(str(error)))

    def fail(batch: list[LogEvent]) -> None:
        raise RuntimeError("sync failure")

    logger.add_sink(fail)
    logger.add_sink(lambda batch: events.extend(batch))
    logger.info("accepted")
    assert len(events) == 1
    asyncio.run(logger.flush())
    assert errors == ["sync failure"]


@pytest.mark.parametrize("fails", ["configured", "attached"])
@pytest.mark.parametrize("also_attached", [False, True])
def test_fallback_appended_by_a_synchronous_failure_gets_the_same_event_once(fails: str, also_attached: bool) -> None:
    events: list[LogEvent] = []

    def failing(batch: list[LogEvent]) -> None:
        batch[0]["msg"] = "mutated"
        raise RuntimeError("storage unavailable")

    def switch(error: BaseException, context: dict[str, str]) -> None:
        logger.sinks.append(events.extend)

    logger = Logger("app", [failing if fails == "configured" else quiet], on_error=switch)
    if fails == "attached":
        logger.add_sink(failing)
    if also_attached:
        logger.add_sink(events.extend)
    logger.info("accepted")
    assert [event["msg"] for event in events] == ["accepted"]


def test_sink_attached_by_a_synchronous_failure_gets_later_events_only() -> None:
    events: list[LogEvent] = []

    def failing(batch: list[LogEvent]) -> None:
        raise RuntimeError("storage unavailable")

    logger = Logger("app", [failing], on_error=lambda error, _: logger.add_sink(events.extend) and None)
    logger.info("first")
    logger.info("second")
    assert [event["msg"] for event in events] == ["second"]


def test_repeated_bound_method_attachment_delivers_once_and_is_reference_counted() -> None:
    class Store:
        def __init__(self) -> None:
            self.events: list[LogEvent] = []

        def write(self, batch: list[LogEvent]) -> None:
            self.events.extend(batch)

    store, other = Store(), Store()
    logger = Logger("parent", [quiet])
    first = logger.add_sink(store.write)
    second = logger.child().add_sink(store.write)  # a new bound-method object
    distinct = logger.add_sink(other.write)
    logger.info("once")
    assert len(store.events) == 1 and len(other.events) == 1
    first()
    logger.info("still attached")
    assert len(store.events) == 2
    second()
    distinct()
    logger.info("detached")
    assert len(store.events) == 2 and len(other.events) == 2


def test_comparing_sinks_never_runs_their_own_equality() -> None:
    class Unequal:
        def __eq__(self, other: object) -> bool:
            raise RuntimeError("equality called")

        def __call__(self, events: list[LogEvent], batch: list[LogEvent]) -> None:
            events.extend(batch)

    events: list[LogEvent] = []
    first, second = Unequal(), Unequal()
    logger = Logger("app", [MethodType(first, events)])
    logger.add_sink(MethodType(first, events))
    logger.add_sink(MethodType(second, events))
    logger.info("delivered")
    asyncio.run(logger.flush())
    assert [event["msg"] for event in events] == ["delivered", "delivered"]


def test_comparing_sinks_never_runs_their_metaclass_equality() -> None:
    class Meta(type):
        def __eq__(cls, other: object) -> bool:
            raise RuntimeError("compared by value")

        __hash__ = type.__hash__

    class Capture(metaclass=Meta):
        def __init__(self) -> None:
            self.events: list[LogEvent] = []

        def __call__(self, batch: list[LogEvent]) -> None:
            self.events.extend(batch)

    errors: list[BaseException] = []
    configured, attached = Capture(), Capture()
    logger = Logger("app", [configured], on_error=lambda error, _: errors.append(error))
    logger.add_sink(attached)
    logger.add_sink(attached)
    logger.info("once")
    assert errors == []
    assert len(configured.events) == len(attached.events) == 1


def test_builtin_methods_attach_once_per_object_also_when_configured() -> None:
    configured: list[LogEvent] = []
    attached: list[LogEvent] = []
    logger = Logger("app", [configured.extend])
    detach = logger.add_sink(configured.extend)
    logger.add_sink(attached.extend)
    logger.add_sink(attached.extend)
    logger.info("once")
    assert len(configured) == len(attached) == 1
    detach()
    logger.info("still configured")
    assert len(configured) == len(attached) == 2


def test_attached_sink_that_is_configured_twice_delivers_once() -> None:
    events: list[LogEvent] = []
    logger = Logger("app", [events.extend, quiet, events.extend])
    logger.add_sink(events.extend)
    logger.info("once")
    assert len(events) == 1


def test_a_kept_detach_function_does_not_keep_the_sink() -> None:
    class Capture:
        def __call__(self, batch: list[LogEvent]) -> None:
            return None

    sink = Capture()
    released = weakref.ref(sink)
    detach = Logger("app", [quiet]).add_sink(sink)
    detach()
    del sink
    gc.collect()
    assert released() is None
    detach()


def test_sink_detached_during_delivery_or_flush_finishes_it() -> None:
    events: list[LogEvent] = []
    flushes: list[str] = []

    class Buffered:
        def __call__(self, batch: list[LogEvent]) -> None:
            events.extend(batch)

        async def flush(self) -> None:
            flushes.append("flushed")

    async def slow_then_detach(batch: list[LogEvent]) -> None:
        await asyncio.sleep(0)
        detach()

    async def scenario() -> None:
        logger.info("first")
        await logger.flush()

    logger = Logger("app", [slow_then_detach])
    detach = logger.add_sink(Buffered())
    asyncio.run(scenario())
    assert flushes == ["flushed"]

    def detaching(batch: list[LogEvent]) -> None:
        detach_now()

    delivering = Logger("app", [detaching])
    detach_now = delivering.add_sink(events.extend)
    delivering.info("second")
    delivering.info("third")
    assert [event["msg"] for event in events] == ["first", "second"]


def test_sink_configured_while_flush_waits_for_a_failing_one_is_flushed() -> None:
    events: list[LogEvent] = []
    flushes: list[str] = []

    class Fallback:
        def __call__(self, batch: list[LogEvent]) -> None:
            events.extend(batch)

        async def flush(self) -> None:
            flushes.append("flushed")

    async def failing(batch: list[LogEvent]) -> None:
        if batch[0]["msg"] == "accepted":
            raise RuntimeError("storage unavailable")

    def switch(error: BaseException, context: dict[str, str]) -> None:
        logger.sinks.append(Fallback())
        logger.error("switched to the fallback")

    async def scenario() -> None:
        logger.info("accepted")
        await logger.flush()

    logger = Logger("app", [failing], on_error=switch)
    asyncio.run(scenario())
    assert [event["msg"] for event in events] == ["switched to the fallback"]
    assert flushes == ["flushed"]


def test_configured_sink_removed_while_flush_waits_is_not_flushed() -> None:
    flushes: list[str] = []

    class Destination:
        def __init__(self, name: str) -> None:
            self.name = name

        async def __call__(self, batch: list[LogEvent]) -> None:
            if self.name == "retired":
                raise RuntimeError("storage unavailable")

        async def flush(self) -> None:
            flushes.append(self.name)

    def replace(error: BaseException, context: dict[str, str]) -> None:
        logger.sinks[:] = [Destination("fallback")]

    async def scenario() -> None:
        logger.info("accepted")
        await logger.flush()

    logger = Logger("app", [Destination("retired")], on_error=replace)
    asyncio.run(scenario())
    assert flushes == ["fallback"]


@pytest.mark.parametrize("kind", [str, int, float, bool, date, datetime])
def test_a_value_that_only_reports_a_scalar_class_does_not_drop_the_event(kind: type) -> None:
    errors: list[BaseException] = []
    events: list[Any] = []
    logger = Logger("app", [events.extend], on_error=lambda error, _: errors.append(error))
    logger.info("kept", {"value": Mock(spec=kind), "other": 1})
    assert errors == []
    assert [event["ctx"] for event in events] == [{"value": "[unserializable]", "other": 1}]


def test_builtin_slot_method_attached_twice_delivers_once() -> None:
    first: list[LogEvent] = []
    second: list[LogEvent] = []
    logger = Logger("app", [quiet])
    logger.add_sink(first.__iadd__)
    logger.add_sink(first.__iadd__)
    logger.add_sink(second.__iadd__)  # an equal list, but another object
    logger.info("once")
    assert len(first) == len(second) == 1


def test_a_sink_must_be_callable() -> None:
    with pytest.raises(TypeError):
        Logger("app", [quiet]).add_sink(object())  # type: ignore[arg-type]


class Recorder:
    def __init__(self) -> None:
        self.messages: list[str] = []

    def __call__(self, batch: list[LogEvent]) -> None:
        self.messages.extend(event["msg"] for event in batch)


@pytest.mark.parametrize("protocol", range(pickle.HIGHEST_PROTOCOL + 1))
def test_a_default_logger_can_be_pickled(protocol: int) -> None:
    restored = pickle.loads(pickle.dumps(Logger("app"), protocol))
    events: list[LogEvent] = []
    detach = restored.add_sink(events.extend)
    restored.info("one")
    detach()
    restored.info("two")
    assert [event["msg"] for event in events] == ["one"]


@pytest.mark.parametrize("duplicate", [copy.deepcopy, lambda value: pickle.loads(pickle.dumps(value))])
def test_a_copied_family_keeps_its_attached_sinks_apart_from_the_original(duplicate: Any) -> None:
    sink = Recorder()
    logger = Logger("app", [quiet])
    detach = logger.add_sink(sink)
    parent, child, copied = duplicate((logger, logger.child(), sink))
    detach()
    child.info("copy")
    logger.info("original")
    assert (sink.messages, copied.messages) == ([], ["copy"])
    later = Recorder()
    parent.add_sink(later)  # the copies are still one family
    child.info("later")
    assert later.messages == ["later"]


class SlottedLogger(Logger):
    __slots__ = ("region",)


class CustomRestoreLogger(Logger):
    def __setstate__(self, state: dict[str, Any]) -> None:
        self.__dict__.update(state)


def test_a_logger_restored_by_its_own_state_hook_still_delivers() -> None:
    logger = CustomRestoreLogger("app", [Recorder()])
    vars(logger).pop("correlation", None)
    vars(logger).pop("_attached", None)
    restored = pickle.loads(pickle.dumps(logger))
    restored.info("kept")
    assert restored.sinks[0].messages == ["kept"]
    asyncio.run(restored.flush())


@pytest.mark.parametrize("kind", [Logger, SlottedLogger])
def test_a_logger_pickled_before_correlation_and_attached_sinks_still_delivers(kind: type[Logger]) -> None:
    logger = kind("app", [Recorder()])
    if isinstance(logger, SlottedLogger):
        logger.region = "test-region"
    del logger.correlation, logger._attached  # the state an earlier version pickled
    restored = pickle.loads(pickle.dumps(logger))
    attached = Recorder()
    restored.add_sink(attached)
    restored.child().info("kept")
    asyncio.run(restored.flush())
    assert restored.sinks[0].messages == attached.messages == ["kept"]
    assert getattr(restored, "region", None) == getattr(logger, "region", None)
