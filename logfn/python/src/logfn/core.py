"""Core Logger implementation."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import inspect
import os
import sys
from collections.abc import Callable, Coroutine, Iterable
from datetime import datetime, timezone
from threading import RLock
from types import BuiltinMethodType, MethodType, MethodWrapperType, ModuleType
from typing import Any, cast
from weakref import ReferenceType, finalize, ref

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
    try:
        return _tag_text(sanitize_value(value)) if issubclass(type(value), (int, float)) else UNSERIALIZABLE
    except ValueError:
        return UNSERIALIZABLE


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


def _copy_containers(value: Any) -> Any:
    # sanitize_event built every dict and list of an event itself, so the exact
    # type finds them all; any other value, whatever class it reports, is shared.
    if type(value) is list:
        return list(map(_copy_containers, value))
    if type(value) is not dict:
        return value
    # dict.copy() keeps every key as it is, also one equal to a text it does not
    # read as. Only the entries that hold a container are then set again.
    copied = value.copy()
    for key, item in value.items():
        if type(item) is dict or type(item) is list:
            copied[key] = _copy_containers(item)
    return copied


_SinkKey = tuple[int] | tuple[int, int | str]


def _sink_key(sink: Sink) -> _SinkKey:
    # Bound methods are recreated on access. Compare their owner and function
    # by identity, without calling user equality or hashing the sink.
    if type(sink) is MethodType:
        return id(sink.__self__), id(sink.__func__)
    if (
        (type(sink) is BuiltinMethodType or type(sink) is MethodWrapperType)
        and sink.__self__ is not None
        and type(sink.__self__) is not ModuleType
    ):
        return id(sink.__self__), sink.__name__
    return (id(sink),)


class _PendingCalls(set[asyncio.Task[Any]]):
    def __init__(self, tasks: list[asyncio.Task[Any]] | None = None) -> None:
        super().__init__(tasks or ())
        self.attachments: dict[object, Sink] = {}
        self.flushes: dict[object, dict[_SinkKey, tuple[Sink, int]]] = {}
        self.in_flight: dict[object, _SinkKey] = {}
        self.call_sequence = 0
        self.legacy_pending: ReferenceType[set[asyncio.Task[Any]]] | None = None

    def __reduce__(self) -> tuple[Any, ...]:
        # Serialize the old set by reference while any sibling still uses it.
        legacy = self.legacy_pending() if self.legacy_pending is not None else None
        # Register the shared family before a sink's own state can be restored.
        return _restore_pending_calls, (legacy, list(self)), self.attachments.copy()

    def __setstate__(self, attachments: dict[object, Sink]) -> None:
        with _sink_lock:
            self.attachments.update(attachments)

    def attached(self) -> dict[_SinkKey, Sink]:
        if not self.attachments:
            return {}
        with _sink_lock:
            attachments = self.attachments.copy()
        return {_sink_key(sink): sink for sink in attachments.values()}

    def start_call(self, sink: Sink) -> object:
        token = object()
        with _sink_lock:
            self.in_flight[token] = _sink_key(sink)
        return token

    def finish_call(self, sink: Sink, token: object | None = None) -> None:
        with _sink_lock:
            if token is not None:
                del self.in_flight[token]
            if self.flushes:
                key = _sink_key(sink)
                self.call_sequence += 1
                for calls in self.flushes.copy().values():
                    calls[key] = (sink, self.call_sequence)


_sink_lock = RLock()
_restored_pending: dict[int, _PendingCalls] = {}


def _restore_pending_calls(
    legacy: set[asyncio.Task[Any]] | None, tasks: list[asyncio.Task[Any]] | None = None
) -> _PendingCalls:
    if legacy is None:
        return _PendingCalls(tasks)
    with _sink_lock:
        key = id(legacy)
        upgraded = _restored_pending.get(key)
        if upgraded is None:
            upgraded = _PendingCalls(list(legacy) if tasks is None else tasks)
            upgraded.legacy_pending = ref(legacy)
            _restored_pending[key] = upgraded
            finalize(legacy, _restored_pending.pop, key, None).atexit = False
        elif tasks:
            upgraded.update(tasks)
        return upgraded


class Logger:
    """Structured logger. Logging calls and ``flush()`` never raise: pipeline
    and sink failures go to ``on_error``."""

    _logfn_correlation: LogCorrelation = {}
    _prepare_sink_event: Callable[[Sink, LogEvent], LogEvent] | None = None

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
        self._logfn_correlation = _merge_correlation(correlation)
        self.on_error = on_error or _default_error_handler
        self._pending: set[asyncio.Task[Any]] = _PendingCalls()

        if not self.sinks:
            # We don't throw here to avoid breaking apps, but it's bad practice
            print("Warning: Logger created without sinks", file=sys.stderr)

    def _pending_calls(self) -> _PendingCalls:
        pending = self._pending
        if isinstance(pending, _PendingCalls):
            return pending
        # Older pickles share a plain set. Upgrade it on use, including when a
        # subclass handled restoration. Keep the replacement for as long as any
        # family member still holds the old set.
        upgraded = _restore_pending_calls(pending)
        self._pending = upgraded
        return upgraded

    def add_sink(self, sink: Sink) -> Callable[[], None]:
        """Attach to this logger's family and return an idempotent detach.

        An attached sink receives each event once, even if also configured.
        Flush a buffering sink before detaching it. Detach leaves pending
        async calls available for ``flush()`` to wait for.
        """
        if not callable(sink):
            raise TypeError("A sink must be callable")
        pending = self._pending_calls()
        token = object()
        with _sink_lock:
            pending.attachments[token] = sink
        family: _PendingCalls | None = pending

        def detach() -> None:
            nonlocal family
            with _sink_lock:
                if family is not None:
                    removed = family.attachments.pop(token)
                    family = None
                else:
                    return
            # Keep the removed sink alive until after the lock is released.
            del removed

        return detach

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
        event.update(cast(LogEvent, self._logfn_correlation))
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

        self._deliver(final)

    def _deliver(self, event: LogEvent) -> None:
        family = self._pending_calls()

        def send(sink: Sink, retry: Callable[[], None] | None = None) -> bool:
            try:
                # A copy for each sink, so one that changes its event changes no other sink's.
                copied = _copy_containers(event)
                prepare = self._prepare_sink_event
                batch = [prepare(sink, copied) if prepare is not None else copied]
                token = family.start_call(sink)
                try:
                    result = sink(batch)
                    if inspect.isawaitable(result):
                        return self._schedule(result, sink, retry)
                    return True
                finally:
                    # The call stays in flight until scheduling registers its task.
                    family.finish_call(sink, token)
            except _FAILURE as error:
                self._report(error, {"sink": _callable_name(sink)})
                return False

        attached = family.attached()
        configured = self.sinks
        if not attached:
            for sink in configured:
                send(sink)
            return

        seen: dict[_SinkKey, Sink] = {}
        custom_lists: dict[int, list[Sink]] = {}

        def configured_sinks(sinks: list[Sink]) -> Iterable[Sink]:
            if type(sinks).__iter__ is not list.__iter__:
                if id(sinks) in custom_lists:
                    return ()
                # Keep the list alive so a replacement cannot reuse its id.
                custom_lists[id(sinks)] = sinks
            return sinks

        def retry_configured() -> None:
            # An attachment's error handler may have installed a configured fallback.
            for sink in configured_sinks(self.sinks):
                key = _sink_key(sink)
                if key not in seen and key not in attached:
                    seen[key] = sink
                    send(sink)

        failed = False
        for sink in configured_sinks(configured):
            key = _sink_key(sink)
            if key in seen and (key in attached or failed):
                continue
            seen[key] = sink
            retry = retry_configured if key in attached else None
            if not send(sink, retry) and retry is not None:
                failed = True
        for key, sink in attached.items():
            if key not in seen and not send(sink, retry_configured):
                failed = True

        if failed:
            retry_configured()

    def _schedule(self, awaitable: Any, sink: Sink, retry: Callable[[], None] | None) -> bool:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            if inspect.iscoroutine(awaitable):
                awaitable.close()
            self._report(
                RuntimeError("async sink returned an awaitable but no event loop is running"),
                {"sink": _callable_name(sink)},
            )
            return False

        # The task copies the current context, so a failure of a call made
        # while on_error runs is not reported back into that on_error.
        async def call() -> None:
            await awaitable

        family = self._pending_calls()

        async def run() -> None:
            _sink_call.set(asyncio.current_task())
            try:
                error = await _isolated(call)
                if error is not None:
                    self._report(error, {"sink": _callable_name(sink)})
                    if retry is not None:
                        try:
                            retry()
                        except _FAILURE as delivery_error:
                            self._report(delivery_error, {})
            finally:
                family.finish_call(sink)

        task = loop.create_task(run())
        family.add(task)
        task.add_done_callback(family.discard)
        return True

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
            correlation=_merge_correlation(self._logfn_correlation, correlation),
        )
        # Shared so flush() on either waits for calls made through the shared sinks.
        child._pending = self._pending_calls()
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
        for task in self._pending_calls().copy():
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

        family = self._pending_calls()
        token = object()
        calls: dict[_SinkKey, tuple[Sink, int]] = {}
        with _sink_lock:
            family.flushes[token] = calls
        try:
            attached = family.attached()
            await self._drain()
            attached.update(family.attached())
            flushed: dict[_SinkKey, tuple[Sink, int]] = {}
            with _sink_lock:
                cutoff = family.call_sequence

            def configured_flush(sink: Sink) -> Coroutine[Any, Any, None]:
                flushed[_sink_key(sink)] = (sink, cutoff)
                return flush_one(sink)

            # Iterate the live list once, preserving configured order and duplicates.
            await asyncio.gather(*(configured_flush(sink) for sink in self.sinks))
            # Keep initially attached sinks that still need their first flush.
            # Configured sinks only enter a retry round if still attached.
            for key in flushed:
                attached.pop(key, None)
            for _ in range(16):
                await self._drain()
                attached.update(family.attached())
                with _sink_lock:
                    cutoff = family.call_sequence
                    observed = calls.copy()
                    # A synchronous call can buffer after its sink has flushed and
                    # still be running. Keep it eligible within the retry budget.
                    in_flight = set(family.in_flight.values())
                dirty = {
                    key: sink for key, sink in attached.items()
                    if key not in flushed or key in in_flight or (key in observed and observed[key][1] > flushed[key][1])
                }
                attached.clear()
                if not dirty:
                    return
                flushed.update({key: (sink, cutoff) for key, sink in dirty.items()})
                await asyncio.gather(*(flush_one(sink) for sink in dirty.values()))
            await self._drain()
        finally:
            with _sink_lock:
                del family.flushes[token]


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
