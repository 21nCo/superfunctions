import asyncio
import copy
import gc
import pickle
import weakref
from collections.abc import Callable, Coroutine, Iterator
from concurrent.futures import ThreadPoolExecutor
from types import MethodType, SimpleNamespace
from typing import Any, cast

import pytest

from logfn import Logger, redact
from logfn.types import LogEvent, Sink


def quiet(batch: list[LogEvent]) -> None:
    return None


@pytest.mark.parametrize("also_configured", [False, True])
def test_automatic_request_log_escapes_attached_sink_metadata_once(also_configured: bool) -> None:
    pytest.importorskip("superfunctions.http")
    from superfunctions.http import Request, Response, RouteContext

    from logfn.http import request_logger

    events: list[LogEvent] = []
    sink = events.extend
    logger = Logger("requests", [sink if also_configured else quiet])
    logger.add_sink(sink)
    request = cast(Request, SimpleNamespace(method="GET", path="/first\nsecond", headers={}))
    context = RouteContext(url="http://local/", method="GET")

    async def respond(request: Request, context: RouteContext) -> Response:
        return Response()

    asyncio.run(request_logger(logger=logger)(request, context, respond))

    assert [event["msg"] for event in events] == ["Request started", "Request completed"]
    assert [event["ctx"]["path"] for event in events] == ["/first<U+000A>second"] * 2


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


def test_custom_sink_iterator_sees_an_appended_fallback_starting_with_the_next_event() -> None:
    configured_events: list[LogEvent] = []
    fallback_events: list[LogEvent] = []
    turns = 0

    class ReverseSinks(list[Sink]):
        def __len__(self) -> int:
            raise AssertionError("delivery must not read the configured list length")

        def __iter__(self) -> Iterator[Sink]:
            nonlocal turns
            turns += 1
            return list.__reversed__(self)

    def fail(batch: list[LogEvent]) -> None:
        raise RuntimeError("storage unavailable")

    logger = Logger("app", [configured_events.extend], on_error=lambda *_: logger.sinks.append(fallback_events.extend))
    logger.sinks = ReverseSinks(logger.sinks)
    detach = logger.add_sink(fail)
    logger.info("first")
    detach()
    logger.info("second")

    assert [event["msg"] for event in configured_events] == ["first", "second"]
    assert [event["msg"] for event in fallback_events] == ["second"]
    assert turns == 2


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


def test_a_completed_detach_does_not_keep_other_sinks_alive() -> None:
    def other(batch: list[LogEvent]) -> None:
        return None

    logger = Logger("app", [quiet])
    detach = logger.add_sink(quiet)
    logger.add_sink(other)
    detach()
    sink_ref = weakref.ref(other)
    del logger, other
    gc.collect()
    assert sink_ref() is None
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


@pytest.mark.parametrize(
    ("healthy_first", "async_delivery", "use_child"),
    [
        (True, False, False),
        (False, False, False),
        (True, True, False),
        (True, False, True),
    ],
    ids=["healthy-first", "failing-first", "async-delivery", "child"],
)
def test_flush_persists_fallback_events(healthy_first: bool, async_delivery: bool, use_child: bool) -> None:
    primary_failure = RuntimeError("primary unavailable")
    fallback_failure = RuntimeError("fallback unavailable")
    buffered: list[LogEvent] = []
    written: list[LogEvent] = []

    class Primary:
        __call__ = staticmethod(quiet)

        def flush(self) -> None:
            raise primary_failure

    class Failing:
        __call__ = staticmethod(quiet)

        def flush(self) -> None:
            raise fallback_failure

    class Healthy:
        def __call__(self, batch: list[LogEvent]) -> Coroutine[Any, Any, None] | None:
            if async_delivery:
                return self.deliver_later(batch)
            buffered.extend(batch)
            return None

        async def deliver_later(self, batch: list[LogEvent]) -> None:
            await asyncio.sleep(0.001)
            buffered.extend(batch)

        def flush(self) -> None:
            written.extend(buffered)
            buffered.clear()

    healthy = Healthy()
    detach_failing: Callable[[], None]

    def on_error(error: BaseException, _: dict[str, str]) -> None:
        nonlocal detach_failing
        if error is primary_failure:
            if healthy_first:
                logger.add_sink(healthy)
            detach_failing = logger.add_sink(Failing())
            if not healthy_first:
                logger.add_sink(healthy)
        elif error is fallback_failure:
            detach_failing()
            (child if use_child else logger).error("fallback failed")

    logger = Logger("app", [Primary()], on_error=on_error)
    child = logger.child(name="child")
    asyncio.run(logger.flush())

    assert [(event["name"], event["msg"]) for event in written] == [
        ("child" if use_child else "app", "fallback failed"),
    ]
    assert buffered == []


@pytest.mark.parametrize("bound_method", [True, False], ids=["bound-method", "unhashable"])
def test_reflushes_a_sink_that_is_configured_and_attached(bound_method: bool) -> None:
    written: list[str] = []
    flushes: list[int] = []

    class Buffered(Recorder):
        __hash__ = None

        def flush(self) -> None:
            flushes.append(len(self.messages))
            written.extend(self.messages)
            self.messages.clear()

    class Failing:
        __call__ = staticmethod(quiet)

        def flush(self) -> None:
            raise RuntimeError("flush failed")

    sink = Buffered()
    configured: Sink = sink
    attached: Sink = sink
    if bound_method:
        def deliver(receiver: Buffered, batch: list[LogEvent]) -> None:
            receiver(batch)

        cast(Any, deliver).flush = sink.flush
        configured = MethodType(deliver, sink)
        attached = MethodType(deliver, sink)

    logger = Logger("app", [configured, configured, Failing()], on_error=lambda *_: logger.error("fallback event"))
    logger.add_sink(attached)
    asyncio.run(logger.flush())

    assert flushes == [0, 0, 1]
    assert written == ["fallback event"]


def test_flush_ends_after_16_rounds_if_an_attached_sink_keeps_logging() -> None:
    flushes: list[int] = []

    class Busy:
        __call__ = staticmethod(quiet)

        def flush(self) -> None:
            flushes.append(1)
            logger.info("still logging")

    logger = Logger("app", [quiet])
    logger.add_sink(Busy())
    asyncio.run(logger.flush())

    assert len(flushes) == 16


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


def before_attached_sinks(*loggers: Logger) -> Any:
    """The loggers as one pickle written before add_sink restores them."""
    for logger in loggers:
        del logger._logfn_attached
    return pickle.loads(pickle.dumps(loggers))


class OwnLookupLogger(Logger):
    def __getattr__(self, name: str) -> Any:
        if name.startswith("__"):  # pickle looks for its own hooks
            raise AttributeError(name)
        return f"no {name}"


@pytest.mark.parametrize("kind", [Logger, OwnLookupLogger])
def test_a_logger_restored_from_an_older_pickle_delivers_and_flushes(kind: type[Logger]) -> None:
    errors: list[BaseException] = []
    (restored,) = before_attached_sinks(kind("app", [Recorder()]))
    restored.on_error = lambda error, _: errors.append(error)
    restored.info("kept")
    asyncio.run(restored.flush())
    attached = Recorder()
    restored.add_sink(attached)
    restored.child().info("later")
    asyncio.run(restored.flush())
    assert errors == []
    assert restored.sinks[0].messages == ["kept", "later"]
    assert attached.messages == ["later"]


@pytest.mark.parametrize("attach_to", [0, 1])
@pytest.mark.parametrize("copies", [0, 1])
def test_a_family_restored_from_an_older_pickle_shares_attached_sinks(attach_to: int, copies: int) -> None:
    logger = Logger("app", [quiet])
    family = before_attached_sinks(logger, logger.child())
    sink = Recorder()
    detach = family[attach_to].add_sink(sink)
    for _ in range(copies):  # still one family when it is pickled again
        *family, sink = pickle.loads(pickle.dumps((*family, sink)))
    family[0].info("parent")
    family[1].info("child")
    family[1].child().info("grandchild")
    asyncio.run(family[0].flush())
    assert sink.messages == ["parent", "child", "grandchild"]
    if not copies:
        detach()
        family[0].info("detached")
        assert len(sink.messages) == 3


def test_a_sink_configured_twice_and_detached_during_flush_is_flushed_twice() -> None:
    flushes: list[str] = []

    class Buffered(Recorder):
        def flush(self) -> None:
            flushes.append("flushed")

    async def slow_then_detach(batch: list[LogEvent]) -> None:
        await asyncio.sleep(0)
        detach()

    async def scenario() -> None:
        logger.info("pending")
        await logger.flush()

    sink = Buffered()
    logger = Logger("app", [sink, slow_then_detach, sink])
    detach = logger.add_sink(sink)
    asyncio.run(scenario())
    assert flushes == ["flushed", "flushed"]
    assert sink.messages == ["pending"]


def test_threads_can_attach_and_detach_while_others_log() -> None:
    kept = Recorder()
    logger = Logger("app", [quiet])
    errors: list[BaseException] = []
    logger.on_error = lambda error, _: errors.append(error)

    def work(_: int) -> None:
        for _ in range(50):
            detach = logger.add_sink(Recorder())
            logger.add_sink(kept)
            logger.info("event")
            detach()

    with ThreadPoolExecutor(4) as pool:
        list(pool.map(work, range(4)))
    assert errors == []
    assert len(kept.messages) == 200
