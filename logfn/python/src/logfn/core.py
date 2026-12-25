"""Core Logger implementation."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import inspect
import os
import sys
import threading
from collections.abc import Callable, Coroutine, Iterator
from datetime import datetime, timezone
from itertools import islice
from types import BuiltinMethodType, MethodType, MethodWrapperType
from typing import Any, cast

from .redact import UNSERIALIZABLE
from .sinks import _FAILURE, SinkConsole
from .types import (
    DEFAULT_VERSION,
    LOG_LEVEL_VALUES,
    ErrorHandler,
    LogCorrelation,
    LogCorrelationOverrides,
    LogEvent,
    LogLevel,
    PipelineStage,
    Sink,
)
from .validation import _tag_text, sanitize_event, sanitize_value

# How often flush() checks that another loop it waits on is still running.
_FOREIGN_POLL_SECONDS = 0.05

# The ids of the error handlers whose work is running. A context variable:
# each thread has its own, and a sink task scheduled while a handler runs
# copies it, so the handler's provenance survives the task boundary.
_active_handlers: contextvars.ContextVar[frozenset[int]] = contextvars.ContextVar(
    "logfn_active_handlers", default=frozenset()
)
# The scheduled call a sink runs in, and each open flush() drain's caller, once per drain (atomic list ops).
_sink_call: contextvars.ContextVar[asyncio.Task[Any] | None] = contextvars.ContextVar("logfn_sink_call", default=None)
_flushing_calls: list[asyncio.Task[Any] | None] = []

_CORRELATION_FIELDS = ("traceId", "spanId", "requestId", "userId", "tenantId")


def default_now() -> datetime:
    return datetime.now(timezone.utc)


def get_default_level() -> LogLevel:
    env = os.environ.get("ENV", os.environ.get("NODE_ENV", "development"))
    return "info" if env == "production" else "debug"


def _format_ts(moment: datetime) -> str:
    # RFC3339 UTC with milliseconds, matching the TypeScript logger.
    return moment.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _default_error_handler(error: BaseException, context: dict[str, str]) -> None:
    print(f"[logfn internal error] {context} {error!r}", file=sys.stderr)


def _callable_name(value: Any) -> str:
    # Sinks and stages are caller objects: a __name__ property that raises
    # must not replace the error being reported.
    try:
        return str(getattr(value, "__name__", None) or type(value).__name__ or "unknown")
    except _FAILURE:
        return "unknown"


def _normalize_context(ctx: Any) -> dict[str, Any] | None:
    # A call, base or child context that is not a dict (an exception passed
    # to logger.error, a string) is kept under a named key, never merged.
    if ctx is None:
        return None
    if isinstance(ctx, BaseException):
        return {"error": ctx}
    if not isinstance(ctx, dict):
        return {"value": ctx}
    return ctx


def _normalize_tags(tags: Any) -> list[Any]:
    # Tags that are not a list are ignored, never split into characters.
    return list(tags) if isinstance(tags, (list, tuple)) else []


def _id_text(value: Any) -> str:
    # The real type decides: a proxy or mock only reports a scalar class.
    if issubclass(type(value), str):
        # In full, so a pipeline stage can shorten it: the size limits apply after the pipeline.
        return str.__str__(value)
    return _tag_text(sanitize_value(value)) if issubclass(type(value), (int, float)) else UNSERIALIZABLE


def _merge_correlation(*layers: LogCorrelation | LogCorrelationOverrides | None) -> LogCorrelation:
    # A copy of the correlation fields only, later layers winning, so no other
    # key of a caller's dict can reach the top level of an event. A field set
    # to None clears the inherited value. Ids are text: any other value is
    # written the way a tag is, so a sink never gets a number for a string.
    merged: dict[str, Any] = {}
    for layer in layers:
        if isinstance(layer, dict):
            values = cast(dict[str, Any], layer)
            merged.update({field: values[field] for field in _CORRELATION_FIELDS if field in values})
    return cast(LogCorrelation, {field: _id_text(value) for field, value in merged.items() if value is not None})


def _copy_plain(value: Any) -> Any:
    # A sanitized event is a tree of dicts, lists and immutable values.
    if isinstance(value, dict):
        return {key: _copy_plain(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_copy_plain(item) for item in value]
    return value


def _same_sink(left: Sink, right: Sink) -> bool:
    # Identity, never a caller's __eq__. Every ``obj.method`` is a new object, so
    # bound methods compare their receiver and function, also by identity (a
    # method's own == compares the functions with ==, which may be a caller's).
    if left is right:
        return True
    if type(left) is MethodType and type(right) is MethodType:
        return left.__self__ is right.__self__ and left.__func__ is right.__func__
    # These two compare the receiver by identity in their own ==. The types are
    # tested with ``is``: ``in`` could call a sink's metaclass __eq__.
    kind = type(left)
    return kind is type(right) and (kind is BuiltinMethodType or kind is MethodWrapperType) and left == right


def _has_sink(sinks: list[Sink], sink: Sink) -> bool:
    return any(_same_sink(sink, other) for other in sinks)


class _AttachedSinks:
    """The sinks added by ``add_sink`` to one logger family, which may log
    from several threads. A list of [sink, count], since a sink may be
    unhashable."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._entries: list[list[Any]] = []

    # A lock cannot be pickled or deep-copied, but a logger with serializable
    # sinks can, for example as a spawned worker's argument: a copy gets its own.
    # The state is never empty: pickle protocols 0 and 1 skip an empty one.
    def __getstate__(self) -> dict[str, Any]:
        with self._lock:
            return {"entries": [list(entry) for entry in self._entries]}

    def __setstate__(self, state: dict[str, Any]) -> None:
        self._lock = threading.RLock()
        self._entries = state["entries"]

    def attach(self, sink: Sink) -> Callable[[], None]:
        with self._lock:
            entry = next((entry for entry in self._entries if _same_sink(entry[0], sink)), None)
            if entry is None:
                entry = [sink, 0]
                self._entries.append(entry)
            entry[1] += 1
        detached = False

        def detach() -> None:
            nonlocal detached
            with self._lock:
                if detached:
                    return
                detached = True
                entry[1] -= 1
                if entry[1] == 0:
                    self._entries = [other for other in self._entries if other is not entry]
                    entry[0] = None  # A kept detach function does not keep the sink.

        return detach

    def snapshot(self) -> list[Sink]:
        with self._lock:
            return [sink for sink, _ in self._entries]


class Logger:
    """Structured logger. Logging calls and ``flush()`` never raise: pipeline
    and sink failures go to ``on_error``."""

    def __init__(
        self,
        name: str,
        sinks: list[Sink] | None = None,
        level: LogLevel | None = None,
        pipeline: list[PipelineStage] | None = None,
        now: Callable[[], datetime] | None = None,
        base_context: dict[str, Any] | None = None,
        base_tags: list[str] | None = None,
        on_error: ErrorHandler | None = None,
        correlation: LogCorrelation | None = None,
    ):
        if level is not None and level not in LOG_LEVEL_VALUES:
            raise ValueError(f"Unknown log level: {level!r}")
        self.name = name
        # The default is local console output only; no remote sink is implied.
        self.sinks: list[Sink] = list(sinks) if sinks is not None else [SinkConsole()]
        self.level: LogLevel = level or get_default_level()
        self.pipeline = list(pipeline or [])
        self.now = now or default_now
        self.base_context = dict(_normalize_context(base_context) or {})
        self.base_tags = _normalize_tags(base_tags)
        self.correlation = _merge_correlation(correlation)
        self.on_error = on_error or _default_error_handler
        self._pending: set[asyncio.Task[Any]] = set()
        self._attached = _AttachedSinks()

        if not self.sinks:
            # We don't throw here to avoid breaking apps, but it's bad practice
            print("Warning: Logger created without sinks", file=sys.stderr)

    def add_sink(self, sink: Sink) -> Callable[[], None]:
        """Attach a sink to this logger's whole family: its parents and its
        existing and future children. A sink attached more than once, or also
        configured in ``sinks``, receives each event once, until every
        attachment is detached. The returned detach is idempotent and affects
        later events only: ``flush()`` still waits for calls already made. A
        detached sink is no longer flushed, so flush a buffering sink before
        detaching it."""
        if not callable(sink):
            raise TypeError("A sink must be callable")
        return self._attached.attach(sink)

    def __setstate__(self, state: Any) -> None:
        # A logger pickled before these two attributes existed gets empty ones.
        # The state is a pair when a subclass adds __slots__.
        attributes, slots = state if isinstance(state, tuple) else (state, None)
        self.__dict__.update(attributes or {})
        for name, value in (slots or {}).items():
            setattr(self, name, value)
        self.__dict__.setdefault("correlation", {})
        self.__dict__.setdefault("_attached", _AttachedSinks())

    def _each_sink(self) -> Iterator[Sink]:
        # The attached sinks are taken once, so attaching or detaching one does not change a
        # delivery in progress. ``sinks`` is read live: a fallback that on_error appends to it
        # still gets the event whose delivery failed. An attached sink is listed once, however
        # often it is configured.
        attached = self._attached.snapshot()
        waiting = iter(attached)
        configured = self.sinks
        visited = 0
        listed: list[Sink] = []
        while True:
            for sink in islice(configured, visited, None):
                visited += 1
                if _has_sink(attached, sink) and _has_sink(listed, sink):
                    continue
                listed.append(sink)
                yield sink
            # One at a time: an attached sink's failure can append to ``sinks`` too.
            unlisted = next((sink for sink in waiting if not _has_sink(listed, sink)), None)
            if unlisted is None:
                return
            listed.append(unlisted)
            yield unlisted

    def _report(self, error: BaseException, context: dict[str, str]) -> None:
        # An on_error that logs through a failing sink fails again, at once or
        # in the async sink task. That nested failure goes to the default
        # stderr reporter, never back into the handler that caused it, so one
        # error cannot start a recursion.
        active = _active_handlers.get()
        handler = _default_error_handler if id(self.on_error) in active else self.on_error
        token = _active_handlers.set(active | {id(handler)})
        try:
            # A failing error handler must not reach the caller either.
            with contextlib.suppress(*_FAILURE):
                handler(error, context)
        finally:
            _active_handlers.reset(token)

    def should_log(self, level: LogLevel) -> bool:
        return LOG_LEVEL_VALUES[level] >= LOG_LEVEL_VALUES[self.level]

    def _log(self, level: LogLevel, msg: Any, ctx: Any, tags: Any, kwargs: dict[str, Any]) -> None:
        try:
            self._emit(level, msg, ctx, tags, kwargs)
        except _FAILURE as error:
            self._report(error, {})

    def _emit(self, level: LogLevel, msg: Any, ctx: Any, tags: Any, kwargs: dict[str, Any]) -> None:
        if not self.should_log(level):
            return

        call_context = _normalize_context(ctx)
        # Merge kwargs into ctx for convenience: logger.info("msg", user_id="1")
        if kwargs:
            call_context = {**(call_context or {}), **kwargs}

        event: LogEvent = {
            "ts": _format_ts(self.now()),
            "level": level,
            "msg": str(msg),
            "name": self.name,
            "version": DEFAULT_VERSION,
        }
        # Merged again: the attribute is public, and only the ids may be written.
        event.update(cast(LogEvent, _merge_correlation(self.correlation)))
        if self.base_context or call_context:
            event["ctx"] = {**self.base_context, **(call_context or {})}
        merged_tags = [*self.base_tags, *_normalize_tags(tags)]
        if merged_tags:
            event["tags"] = merged_tags

        # A failing stage drops the event: a broken redaction stage must not
        # let the unredacted event through.
        current: LogEvent = event
        for stage in self.pipeline:
            try:
                result = stage(current)
            except _FAILURE as error:
                self._report(error, {"stage": _callable_name(stage)})
                return
            if result is None:
                return
            current = result

        # JSON-safe but not size-bounded: truncating here could cut a secret's
        # delimiter (an @, a closing quote) before a sink's own redaction runs,
        # so each sink bounds the size after it redacts.
        final = sanitize_event(current)

        # Each sink gets its own event, so one that changes it does not change
        # another's. The last one gets a copy too: its failure can add another.
        for sink in self._each_sink():
            try:
                result = sink([cast(LogEvent, _copy_plain(final))])
                if inspect.isawaitable(result):
                    self._schedule(result, sink)
            except _FAILURE as error:
                self._report(error, {"sink": _callable_name(sink)})

    def _schedule(self, awaitable: Any, sink: Sink) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            if inspect.iscoroutine(awaitable):
                awaitable.close()
            self._report(
                RuntimeError("async sink returned an awaitable but no event loop is running"),
                {"sink": _callable_name(sink)},
            )
            return

        # The task copies the current context, so a failure of a call made
        # while on_error runs is not reported back into that on_error.
        async def call() -> None:
            await awaitable

        async def run() -> None:
            _sink_call.set(asyncio.current_task())
            error = await _isolated(call)
            if error is not None:
                self._report(error, {"sink": _callable_name(sink)})

        task = loop.create_task(run())
        self._pending.add(task)
        task.add_done_callback(self._pending.discard)

    # msg is positional-only, so every other keyword, including ``level``,
    # ``msg`` and ``name``, is context: logger.info("login", level="admin").
    # ``ctx`` and ``tags`` are the parameters of those names.

    def trace(self, msg: Any, /, ctx: Any = None, tags: list[str] | None = None, **kwargs: Any) -> None:
        self._log("trace", msg, ctx, tags, kwargs)

    def debug(self, msg: Any, /, ctx: Any = None, tags: list[str] | None = None, **kwargs: Any) -> None:
        self._log("debug", msg, ctx, tags, kwargs)

    def info(self, msg: Any, /, ctx: Any = None, tags: list[str] | None = None, **kwargs: Any) -> None:
        self._log("info", msg, ctx, tags, kwargs)

    def warn(self, msg: Any, /, ctx: Any = None, tags: list[str] | None = None, **kwargs: Any) -> None:
        self._log("warn", msg, ctx, tags, kwargs)

    def error(self, msg: Any, /, ctx: Any = None, tags: list[str] | None = None, **kwargs: Any) -> None:
        """Log at error level. An exception may be passed as ctx; it is logged as ctx["error"]."""
        self._log("error", msg, ctx, tags, kwargs)

    def fatal(self, msg: Any, /, ctx: Any = None, tags: list[str] | None = None, **kwargs: Any) -> None:
        """Log at fatal level. An exception may be passed as ctx; it is logged as ctx["error"]."""
        self._log("fatal", msg, ctx, tags, kwargs)

    def child(
        self,
        name: str | None = None,
        level: LogLevel | None = None,
        ctx: dict[str, Any] | None = None,
        tags: list[str] | None = None,
        correlation: LogCorrelation | LogCorrelationOverrides | None = None,
    ) -> Logger:
        child = Logger(
            name=name or self.name,
            sinks=self.sinks,
            level=level or self.level,
            pipeline=self.pipeline,
            now=self.now,
            base_context={**self.base_context, **(_normalize_context(ctx) or {})},
            base_tags=[*self.base_tags, *_normalize_tags(tags)],
            on_error=self.on_error,
            correlation=_merge_correlation(self.correlation, correlation),
        )
        # Shared so flush() on either waits for calls made through the shared sinks.
        child._pending = self._pending
        child._attached = self._attached
        return child

    async def _wait_pending(self) -> bool:
        """Waits for the async sink calls scheduled before the call, on this
        and on any other running loop. A call whose loop stops or closes
        is no longer waited for: nothing would run it. Returns whether any
        call was waited for."""
        loop = asyncio.get_running_loop()
        caller = _sink_call.get()  # Only a sink call skips calls that are flushing: it could wait on itself.
        skip = {asyncio.current_task(), caller, *(_flushing_calls.copy() if caller is not None else ())}
        own: list[asyncio.Future[Any]] = []
        foreign: list[tuple[asyncio.AbstractEventLoop, asyncio.Future[None]]] = []
        # Other threads add and discard tasks meanwhile: read a copy (set.copy
        # is atomic), never the live set.
        for task in self._pending.copy():
            if task.done() or task in skip:
                continue
            owner = task.get_loop()
            if owner is loop:
                own.append(task)
                continue
            if not owner.is_running():
                continue
            # Another loop's task is only touched on its own thread; its
            # completion is passed back to this loop as a future.
            settled: asyncio.Future[None] = loop.create_future()

            def watch(task: asyncio.Task[Any] = task, settled: asyncio.Future[None] = settled) -> None:
                task.add_done_callback(lambda _task: _wake_threadsafe(loop, settled))

            try:
                owner.call_soon_threadsafe(watch)
            except RuntimeError:
                continue  # Its loop is closed.
            foreign.append((owner, settled))
        waited = bool(own or foreign)
        if own:
            await asyncio.wait(own)
        while foreign:
            await asyncio.wait([settled for _, settled in foreign], timeout=_FOREIGN_POLL_SECONDS)
            foreign = [
                (owner, settled)
                for owner, settled in foreign
                if not settled.done() and owner.is_running() and not owner.is_closed()
            ]
        return waited

    async def _drain(self) -> None:
        # Also waits for calls an on_error starts meanwhile, for at most 16
        # rounds, so an on_error that keeps logging cannot hold flush().
        caller = _sink_call.get()
        _flushing_calls.append(caller)
        try:
            for _ in range(16):
                if not await self._wait_pending():
                    return
        except Exception as error:
            self._report(error, {})
        finally:
            _flushing_calls.remove(caller)

    async def flush(self) -> None:
        """Wait for async sink calls scheduled before the call, also on other
        threads' loops and through child loggers, then flush every sink. Sink
        failures are reported to on_error, never raised."""
        # The sinks are read after the wait, so one added during it is flushed
        # and one removed from ``sinks`` is not. An attached sink that detaches
        # during the wait still is.
        attached = self._attached.snapshot()
        await self._drain()
        current = list(self._each_sink())
        sinks = [*current, *(sink for sink in attached if not _has_sink(current, sink))]

        async def flush_one(sink: Sink) -> None:
            async def call() -> None:
                # Looked up inside the call: a raising flush property is this
                # sink's failure, reported like any other; siblings still flush.
                flush = getattr(sink, "flush", None)
                if not callable(flush):
                    return
                result = flush()
                if inspect.isawaitable(result):
                    await result

            error = await _isolated(call)
            if error is not None:
                self._report(error, {"sink": _callable_name(sink)})

        await asyncio.gather(*(flush_one(sink) for sink in sinks))
        await self._drain()


async def _isolated(call: Callable[[], Coroutine[Any, Any, None]]) -> BaseException | None:
    """Runs a sink call as its own task and returns its failure, if any.

    A CancelledError the sink raises itself (it awaited a cancelled future)
    ends only that task, so it is the sink's failure like any other, and
    sibling sinks are unaffected. Cancelling the caller (flush() itself, or
    the loop shutting down) still cancels the call and propagates. Task
    .cancelling() would tell the two apart, but Python 3.10 lacks it."""
    task = asyncio.get_running_loop().create_task(call())
    try:
        await asyncio.wait([task])
    except asyncio.CancelledError:
        task.cancel()
        raise
    if task.cancelled():
        try:
            task.result()
        except asyncio.CancelledError as error:  # NOSONAR S7497: the sink's own, not this task's (re-raised above)
            return error
    return task.exception()


def _wake_threadsafe(loop: asyncio.AbstractEventLoop, future: asyncio.Future[None]) -> None:
    def wake() -> None:
        if not future.done():
            future.set_result(None)

    with contextlib.suppress(RuntimeError):  # The flushing loop is closed.
        loop.call_soon_threadsafe(wake)


def create_logger(
    name: str,
    sinks: list[Sink] | None = None,
    level: LogLevel | None = None,
    pipeline: list[PipelineStage] | None = None,
    base_context: dict[str, Any] | None = None,
    base_tags: list[str] | None = None,
    now: Callable[[], datetime] | None = None,
    on_error: ErrorHandler | None = None,
    correlation: LogCorrelation | None = None,
) -> Logger:
    """Create a logger. Without sinks it writes to the local console only."""
    return Logger(
        name=name,
        sinks=sinks,
        level=level,
        pipeline=pipeline,
        now=now,
        base_context=base_context,
        base_tags=base_tags,
        on_error=on_error,
        correlation=correlation,
    )
