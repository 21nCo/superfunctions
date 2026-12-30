import asyncio
import pickle
from collections.abc import Iterator
from copy import deepcopy
from threading import Event
from typing import Any, cast

import pytest

from logfn import LogEvent, Logger, redact

pytestmark = pytest.mark.asyncio


class Buffer:
    def __init__(self) -> None:
        self.pending: list[LogEvent] = []
        self.events: list[LogEvent] = []
        self.flushes = 0

    def __call__(self, batch: list[LogEvent]) -> None:
        self.pending.extend(batch)

    def flush(self) -> None:
        self.events.extend(self.pending)
        self.pending.clear()
        self.flushes += 1


class AsyncBuffer(Buffer):
    def __call__(self, batch: list[LogEvent]) -> Any:
        async def deliver() -> None:
            await asyncio.sleep(0)
            super(AsyncBuffer, self).__call__(batch)

        return deliver()


def ignore(batch: list[LogEvent]) -> None:
    pass


async def test_children_share_attachment_and_idempotent_detach() -> None:
    events: list[LogEvent] = []
    logger = Logger("parent", [ignore])
    before = logger.child(name="before")
    detach = before.add_sink(events.extend)
    after = logger.child(name="after")
    for emitter in (before, after, logger):
        emitter.info("record")
    assert [event["name"] for event in events] == ["before", "after", "parent"]
    detach()
    detach()
    before.info("ignored")
    after.info("ignored")
    assert len(events) == 3


async def test_async_failure_remains_owned_after_detach() -> None:
    gate = asyncio.Event()
    errors: list[str] = []
    logger = Logger("parent", [ignore], on_error=lambda error, _: errors.append(str(error)))

    async def fail(batch: list[LogEvent]) -> None:
        await gate.wait()
        raise RuntimeError("storage unavailable")

    detach = logger.add_sink(fail)
    logger.child().info("pending")
    detach()
    flushing = asyncio.create_task(logger.flush())
    await asyncio.sleep(0)
    assert not flushing.done()
    gate.set()
    await flushing
    await logger.flush()
    assert errors == ["storage unavailable"]


async def test_isolated_redacted_copies_buffer_flush_and_unhashable_sink() -> None:
    class Capture(Buffer):
        def __eq__(self, other: object) -> bool:
            raise AssertionError("sink equality should not run")

    sink = Capture()
    logger = Logger("parent", [sink], pipeline=[redact()])
    # Child configuration is still copied, so change only the child's configured list.
    child = logger.child()
    child.sinks = [lambda batch: batch[0].update(msg="mutated", ctx={})]
    first = logger.add_sink(sink)
    second = child.add_sink(sink)
    child.info("safe", {"password": "test-password"})
    logger.info("configured and attached")
    await logger.flush()
    assert sink.flushes == 1
    assert [event["msg"] for event in sink.events] == ["safe", "configured and attached"]
    assert "test-password" not in str(sink.events)
    assert sink.events[0]["ctx"]["password"] == "[redacted]"
    first()
    child.info("still attached")
    second()
    child.info("detached")
    logger.info("still configured")
    assert [event["msg"] for event in sink.pending] == ["still attached", "still configured"]


def fail(batch: list[LogEvent]) -> None:
    raise RuntimeError("sync failure")


@pytest.mark.parametrize("failing_first", [True, False])
async def test_sync_failure_does_not_interrupt_other_sinks(failing_first: bool) -> None:
    errors: list[str] = []
    logger = Logger("parent", [ignore], on_error=lambda error, _: errors.append(str(error)))
    buffer = Buffer()
    for sink in (fail, buffer) if failing_first else (buffer, fail):
        logger.add_sink(sink)
    logger.child().info("accepted")
    await logger.flush()
    assert errors == ["sync failure"]
    assert [event["msg"] for event in buffer.events] == ["accepted"]
    assert not buffer.pending


@pytest.mark.parametrize("failing_first", [True, False])
async def test_configured_flush_failure_installs_fallbacks(failing_first: bool) -> None:
    healthy = AsyncBuffer()
    errors: list[str] = []

    class Initial(Buffer):
        def flush(self) -> None:
            raise RuntimeError("initial flush failed")

    class Fallback(Buffer):
        def flush(self) -> None:
            super().flush()
            if self.flushes == 1:
                child.info("from fallback flush")
                raise RuntimeError("fallback flush failed")

    failing = Fallback()

    def on_error(error: BaseException, _: dict[str, str]) -> None:
        errors.append(str(error))
        if str(error) == "initial flush failed":
            for sink in (failing, healthy) if failing_first else (healthy, failing):
                logger.add_sink(sink)

    logger = Logger("parent", [Initial()], on_error=on_error)
    child = logger.child(name="child")
    await asyncio.wait_for(logger.flush(), 5)
    assert errors == ["initial flush failed", "fallback flush failed"]
    for sink in (healthy, failing):
        assert [(event["name"], event["msg"]) for event in sink.events] == [("child", "from fallback flush")]
        assert not sink.pending


async def test_repeated_bound_method_attachment_is_reference_counted() -> None:
    first_store, second_store = Buffer(), Buffer()
    logger = Logger("parent", [ignore])
    first = logger.add_sink(first_store.__call__)
    second = logger.add_sink(first_store.__call__)
    distinct = logger.add_sink(second_store.__call__)
    logger.info("once")
    assert len(first_store.pending) == len(second_store.pending) == 1
    first()
    logger.info("still attached")
    assert len(first_store.pending) == 2
    second()
    distinct()
    logger.info("detached")
    assert len(first_store.pending) == len(second_store.pending) == 2


class LegacyLogger(Logger):
    def __getattr__(self, name: str) -> Any:
        if name == "_attached_sinks":
            raise AssertionError("legacy subclass lookup was called")
        raise AttributeError(name)


class CustomRestoreLogger(LegacyLogger):
    def __setstate__(self, state: dict[str, Any]) -> None:
        vars(self).update(state)


@pytest.mark.parametrize("attach_to_child", [False, True])
@pytest.mark.parametrize("logger_type", [LegacyLogger, CustomRestoreLogger])
async def test_legacy_pickle_preserves_the_logger_family(
    attach_to_child: bool, logger_type: type[LegacyLogger]
) -> None:
    parent = logger_type("parent", [Buffer()])
    child = parent.child(name="child")
    # Legacy pickles used a plain pending set shared by the family.
    legacy_pending: set[Any] = set()
    vars(parent)["_pending"] = vars(child)["_pending"] = legacy_pending
    parent, child = pickle.loads(pickle.dumps((parent, child)))

    parent.info("before attachment")
    await parent.flush()
    configured = cast(Buffer, parent.sinks[0])
    assert [event["msg"] for event in configured.events] == ["before attachment"]
    buffer = Buffer()
    (child if attach_to_child else parent).add_sink(buffer)
    child.info("child event")
    parent.info("parent event")
    await parent.flush()
    assert [event["msg"] for event in buffer.events] == ["child event", "parent event"]


async def test_legacy_sibling_keeps_attachment_after_upgraded_logger_is_gone() -> None:
    parent = CustomRestoreLogger("parent", [ignore])
    child = parent.child(name="child")
    vars(parent)["_pending"] = vars(child)["_pending"] = set()
    parent, child = pickle.loads(pickle.dumps((parent, child)))
    events: list[LogEvent] = []
    parent.add_sink(events.extend)
    del parent
    child.info("still attached")
    assert [event["msg"] for event in events] == ["still attached"]


@pytest.mark.parametrize("copy_family", [False, True])
@pytest.mark.parametrize("attach", [False, True])
async def test_legacy_family_stays_shared_after_partial_upgrade(copy_family: bool, attach: bool) -> None:
    parent = CustomRestoreLogger("parent", [AsyncBuffer()])
    child = parent.child(name="child")
    vars(parent)["_pending"] = vars(child)["_pending"] = set()
    parent, child = pickle.loads(pickle.dumps((parent, child)))
    await parent.flush()
    if attach:
        parent.add_sink(parent.sinks[0])
        child.sinks = [ignore]

    parent, child = deepcopy((parent, child)) if copy_family else pickle.loads(pickle.dumps((parent, child)))
    child.info("still shared")
    await parent.flush()
    assert [event["msg"] for event in cast(Buffer, parent.sinks[0]).events] == ["still shared"]


class LoggingRestoreBuffer(Buffer):
    def __setstate__(self, state: dict[str, Any]) -> None:
        vars(self).update(state)
        self.sibling.info("during restoration")


@pytest.mark.parametrize("copy_family", [False, True])
async def test_legacy_family_stays_shared_when_a_sink_logs_during_restoration(copy_family: bool) -> None:
    configured = Buffer()
    parent = CustomRestoreLogger("parent", [ignore])
    child = parent.child(name="child")
    child.sinks = [configured]
    vars(parent)["_pending"] = vars(child)["_pending"] = set()
    buffer = LoggingRestoreBuffer()
    buffer.sibling = child
    parent.add_sink(buffer)

    parent, child, configured = (
        deepcopy((parent, child, configured)) if copy_family else pickle.loads(pickle.dumps((parent, child, configured)))
    )
    assert [event["msg"] for event in configured.pending] == ["during restoration"]
    attached: list[LogEvent] = []
    parent.add_sink(attached.extend)
    child.info("after restoration")
    assert [event["msg"] for event in attached] == ["after restoration"]


async def test_detach_during_flush_preserves_configured_multiplicity() -> None:
    class DetachingBuffer(Buffer):
        def flush(self) -> None:
            super().flush()
            if self.flushes == 1:
                detach()
                logger.info("after detach")

    buffer = DetachingBuffer()
    logger = Logger("parent", [buffer, buffer])
    detach = logger.add_sink(buffer)
    logger.info("attached")
    await logger.flush()
    assert buffer.flushes == 2
    assert [event["msg"] for event in buffer.events] == ["attached", "after detach", "after detach"]
    logger.info("configured")
    await logger.flush()
    assert buffer.flushes == 4
    assert [event["msg"] for event in buffer.events][-2:] == ["configured", "configured"]


async def test_builtin_method_attachments_deduplicate_by_receiver() -> None:
    events: list[LogEvent] = []
    other: list[LogEvent] = []
    logger = Logger("parent", [events.extend])
    first = logger.add_sink(events.extend)
    second = logger.add_sink(events.extend)
    logger.add_sink(other.extend)
    logger.info("both attached")
    first()
    logger.info("still attached")
    second()
    logger.info("still configured")
    assert [event["msg"] for event in events] == ["both attached", "still attached", "still configured"]
    assert other == events


@pytest.mark.parametrize("also_configured", [False, True])
async def test_request_metadata_stays_on_one_line(also_configured: bool) -> None:
    from superfunctions.http import Request, Response, RouteContext

    from logfn.http import request_logger

    events: list[LogEvent] = []
    logger = Logger("http", [events.extend if also_configured else ignore])
    logger.add_sink(events.extend)

    class BrokenPath:
        method = "GET"
        path = "/first\nsecond"
        headers: dict[str, str] = {}

    async def respond(request: Request, context: RouteContext) -> Response:
        return Response()

    middleware = request_logger(logger=logger)
    response = await middleware(
        cast(Request, BrokenPath()), RouteContext(url="http://local/", method="GET"), respond
    )
    assert response.status == 200
    assert [event["msg"] for event in events] == ["Request started", "Request completed"]
    assert [event["ctx"]["path"] for event in events] == ["/first<U+000A>second"] * 2


@pytest.mark.parametrize("replace", [False, True])
async def test_configured_changes_take_effect_on_the_next_flush(replace: bool) -> None:
    new, old, attached = Buffer(), Buffer(), Buffer()

    class ChangeConfig(Buffer):
        def flush(self) -> None:
            if replace:
                logger.sinks = [new]
            else:
                logger.sinks.append(new)

    logger = Logger("parent", [ChangeConfig(), old])
    logger.add_sink(attached)
    await logger.flush()
    assert (new.flushes, old.flushes, attached.flushes) == (0, 1, 1)
    await logger.flush()
    assert new.flushes == 1


@pytest.mark.parametrize("producer_first", [True, False])
async def test_configured_flush_can_log_to_a_configured_and_attached_async_sink(producer_first: bool) -> None:
    buffer = AsyncBuffer()

    class Producer(Buffer):
        def flush(self) -> None:
            child.info("from a flush")

    producer = Producer()
    logger = Logger("parent", [producer, buffer] if producer_first else [buffer, producer])
    logger.add_sink(buffer)
    child = logger.child()
    await logger.flush()
    assert [event["msg"] for event in buffer.events] == ["from a flush"]
    assert buffer.flushes == 2
    assert not buffer.pending


@pytest.mark.parametrize("pause", ["none", "after_buffering", "during_retry"])
async def test_child_delivers_from_another_thread_during_configured_flush(pause: str) -> None:
    first_flush = asyncio.Event()
    started = asyncio.Event()
    buffered = asyncio.Event()
    allow_buffering = Event()
    release = Event()
    loop = asyncio.get_running_loop()
    emitter: asyncio.Task[None] | None = None

    class ObservedBuffer(Buffer):
        def __call__(self, batch: list[LogEvent]) -> None:
            loop.call_soon_threadsafe(started.set)
            if pause == "during_retry":
                allow_buffering.wait(10)
            super().__call__(batch)
            loop.call_soon_threadsafe(buffered.set)
            if pause != "none":
                release.wait(10)

        async def flush(self) -> None:
            super().flush()
            first_flush.set()
            if pause == "during_retry" and self.flushes == 2:
                allow_buffering.set()
                await buffered.wait()

    class Producer(Buffer):
        async def flush(self) -> None:
            nonlocal emitter
            await first_flush.wait()
            emitter = asyncio.create_task(asyncio.to_thread(child.info, "from another thread"))
            await (started if pause == "during_retry" else buffered).wait()
            if pause == "none":
                await emitter

    buffer = ObservedBuffer()
    logger = Logger("parent", [Producer(), buffer])
    logger.add_sink(buffer)
    child = logger.child()
    # Nothing called the buffer before its first flush. The delivery must be
    # counted even though it first appears on the other thread.
    try:
        await asyncio.wait_for(logger.flush(), 5)
        assert [event["msg"] for event in buffer.events] == ["from another thread"]
        if pause == "none":
            assert buffer.flushes == 2
        else:
            assert (3 if pause == "during_retry" else 2) <= buffer.flushes <= 17
        assert not buffer.pending
    finally:
        allow_buffering.set()
        release.set()
        if emitter is not None:
            await emitter


async def test_flush_returns_when_a_sink_keeps_logging() -> None:
    class LoggingBuffer(Buffer):
        def flush(self) -> None:
            super().flush()
            logger.info("next round")

    buffer = LoggingBuffer()
    logger = Logger("parent", [ignore])
    logger.add_sink(buffer)
    logger.info("first")
    await asyncio.wait_for(logger.flush(), 5)
    assert buffer.flushes == 16
    assert len(buffer.events) == 16
    assert [event["msg"] for event in buffer.pending] == ["next round"]


async def test_flush_tracks_a_foreign_async_call_until_its_task_is_registered() -> None:
    first_flush = asyncio.Event()
    scheduling = asyncio.Event()
    allow_schedule = Event()
    parent_loop = asyncio.get_running_loop()
    emitter: asyncio.Task[None] | None = None

    def emit() -> None:
        async def deliver() -> None:
            delivery: asyncio.Task[None] | None = None

            def task_factory(loop: asyncio.AbstractEventLoop, coro: Any, **kwargs: Any) -> asyncio.Task[None]:
                nonlocal delivery
                loop.set_task_factory(None)
                parent_loop.call_soon_threadsafe(scheduling.set)
                allow_schedule.wait(5)
                delivery = asyncio.Task(coro, loop=loop, **kwargs)
                return delivery

            asyncio.get_running_loop().set_task_factory(task_factory)
            child.info("from another loop")
            assert delivery is not None
            await delivery

        asyncio.run(deliver())

    class ObservedBuffer(AsyncBuffer):
        async def flush(self) -> None:
            super().flush()
            first_flush.set()
            if self.flushes == 3:
                allow_schedule.set()
                assert emitter is not None
                await emitter

    class Producer(Buffer):
        async def flush(self) -> None:
            nonlocal emitter
            await first_flush.wait()
            emitter = asyncio.create_task(asyncio.to_thread(emit))
            await scheduling.wait()

    buffer = ObservedBuffer()
    logger = Logger("parent", [Producer(), buffer])
    logger.add_sink(buffer)
    child = logger.child()

    try:
        await asyncio.wait_for(logger.flush(), 5)
        assert [event["msg"] for event in buffer.events] == ["from another loop"]
        assert not buffer.pending
        assert buffer.flushes <= 17
    finally:
        allow_schedule.set()
        if emitter is not None:
            await emitter


class NoLength(list):
    def __len__(self) -> int:
        raise AssertionError("the configured list length must not be read")


async def test_flush_iterates_configured_list_without_reading_length() -> None:
    order: list[str] = []

    class Ordered(Buffer):
        def __init__(self, name: str) -> None:
            super().__init__()
            self.name = name

        def flush(self) -> None:
            order.append(self.name)

    logger = Logger("parent", [ignore])
    logger.sinks = NoLength([Ordered("first"), Ordered("second")])
    logger.add_sink(Ordered("attached"))
    await logger.flush()
    assert order == ["first", "second", "attached"]


@pytest.mark.parametrize("mode", ["remove_and_append", "insert", "reorder", "replace"])
@pytest.mark.parametrize("also_configured", [False, True])
@pytest.mark.parametrize("async_failure", [False, True])
async def test_attached_failure_delivers_to_newly_configured_sinks(
    mode: str, also_configured: bool, async_failure: bool
) -> None:
    first, second, fallback, attached = Buffer(), Buffer(), Buffer(), Buffer()

    async def fail_later(batch: list[LogEvent]) -> None:
        await asyncio.sleep(0)
        fail(batch)

    failing = fail_later if async_failure else fail

    def on_error(error: BaseException, context: dict[str, str]) -> None:
        if mode == "remove_and_append":
            logger.sinks.pop(0)
            logger.sinks.append(fallback)
        elif mode == "insert":
            logger.sinks.insert(0, fallback)
        elif mode == "reorder":
            logger.sinks.reverse()
            logger.sinks.append(fallback)
        else:
            logger.sinks = [fallback, second, fallback, first, attached]

    logger = Logger("parent", [first, second], on_error=on_error)
    if also_configured:
        logger.sinks.append(failing)
    logger.add_sink(attached)
    logger.add_sink(failing)
    logger.info("record")
    await asyncio.wait_for(logger.flush(), 5)
    assert [len(sink.pending) + len(sink.events) for sink in (first, second, fallback, attached)] == [1] * 4


async def test_async_attachment_without_running_loop_delivers_to_fallback() -> None:
    fallback = Buffer()
    errors: list[str] = []

    def on_error(error: BaseException, _: dict[str, str]) -> None:
        errors.append(str(error))
        logger.sinks.append(fallback)

    logger = Logger("parent", [ignore], on_error=on_error)
    logger.add_sink(AsyncBuffer())
    await asyncio.to_thread(logger.info, "record")
    assert len(errors) == 1 and "no event loop is running" in errors[0]
    assert [event["msg"] for event in fallback.pending] == ["record"]


@pytest.mark.parametrize("replace", [False, True])
async def test_custom_iterator_runs_once_and_does_not_need_length(replace: bool) -> None:
    initial, hidden, fallback, attached = Buffer(), Buffer(), Buffer(), Buffer()

    class Custom(NoLength):
        iterations = 0

        def __iter__(self) -> Iterator[Any]:
            self.iterations += 1
            return (sink for sink in super().__iter__() if sink is not hidden)

    configured = Custom([initial, hidden] if replace else [initial])

    def on_error(*_: Any) -> None:
        if replace:
            logger.sinks = [fallback, initial, fallback, attached]
        else:
            configured.extend([fallback, hidden])

    logger = Logger("parent", [ignore], on_error=on_error)
    logger.sinks = configured
    detach = logger.add_sink(fail)
    logger.add_sink(attached)
    logger.info("record")
    assert configured.iterations == 1
    assert len(initial.pending) == len(attached.pending) == 1
    assert not hidden.pending
    if replace:
        assert [event["msg"] for event in fallback.pending] == ["record"]
    else:
        assert not fallback.pending
        detach()
        logger.info("next")
        assert configured.iterations == 2
        assert [event["msg"] for event in fallback.pending] == ["next"]
        assert not hidden.pending


async def test_async_fallback_reuses_a_custom_replacement_after_a_second_failure() -> None:
    class Custom(NoLength):
        iterations = 0

        def __iter__(self) -> Iterator[Any]:
            self.iterations += 1
            return super().__iter__()

    first, second = Buffer(), Buffer()
    replacement = Custom([first])
    replacement_installed = asyncio.Event()

    async def fail_first(batch: list[LogEvent]) -> None:
        fail(batch)

    async def fail_second(batch: list[LogEvent]) -> None:
        await replacement_installed.wait()
        raise RuntimeError("second failure")

    def on_error(error: BaseException, _: dict[str, str]) -> None:
        if str(error) == "sync failure":
            logger.sinks = replacement
            replacement_installed.set()
        else:
            replacement.append(second)

    logger = Logger("parent", [ignore], on_error=on_error)
    child = logger.child()
    detach_first = logger.add_sink(fail_first)
    detach_second = logger.add_sink(fail_second)
    logger.info("record")
    await asyncio.wait_for(child.flush(), 5)
    assert replacement.iterations == 1
    assert [event["msg"] for event in first.pending] == ["record"]
    assert not second.pending
    detach_first()
    detach_second()
    logger.info("next")
    assert replacement.iterations == 2
    assert [event["msg"] for event in second.pending] == ["next"]
