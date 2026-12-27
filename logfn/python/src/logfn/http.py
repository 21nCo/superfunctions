"""Optional request middleware for the shared Superfunctions HTTP layer. Install ``logfn[http]``."""

from __future__ import annotations

import random
import re
import secrets
import time
from collections.abc import Callable, Sequence
from contextvars import ContextVar
from typing import Any, cast
from urllib.parse import unquote

from superfunctions.http import Middleware, Request, RequestHandler, Response, RouteContext

from .core import Logger, _callable_name
from .pipeline import parse_w3c_trace_context, redact
from .redact import REDACTED, is_sensitive_key
from .sinks import SinkConsole, SinkHttp
from .types import LogCorrelation, LogEvent, Sink

_request_logger: ContextVar[Logger | None] = ContextVar("logfn_request_logger", default=None)
# The request being handled and its ids, so nested middleware logs the ids that the response carries.
_request_ids_of: ContextVar[tuple[Request, LogCorrelation] | None] = ContextVar("logfn_request_ids", default=None)
_HEADER_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
# A later traceparent version may append fields after the four of version 00; ff is invalid. The extension is
# visible ASCII without a comma, which would join two header values.
_LATER_TRACEPARENT = re.compile(r"(?!00|ff)[0-9a-f]{2}(-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2})(?:-[!-+\--~]*)?")
# Header names say more than the shared key rules know: a name with one of these words, or one that ends in
# "key", carries a credential (X-JWT-Assertion, X-DataFn-Route-Ticket, X-Hub-Signature-256, X-Upstream-Key).
_SECRET_WORDS = frozenset(
    {"assertion", "auth", "confirmation", "csrf", "dpop", "hmac", "jwt", "oidc", "signature", "ticket", "token", "verifier", "xsrf"}
)
# DataFn sends its route ticket as a WebSocket subprotocol. A referer repeats a request target, as do the proxy
# headers whose names end in one of _TARGET_WORDS (X-Original-URL, X-Forwarded-Uri, X-Envoy-Original-Path).
_SECRET_HEADERS = frozenset({"referer", "sec-websocket-protocol"})
_TARGET_WORDS = frozenset({"path", "uri", "url"})
# These carry a user or tenant id, which log_user_ids shows.
_ID_HEADERS = frozenset({"x-authfn-caller-identity", "x-secfn-tenant", "x-tenant-id"})
# Not the tab: it starts no new record, and redact() accepts it before a bearer token.
_CONTROL = re.compile("[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]")


def _is_secret_header(name: str) -> bool:
    words = re.split(r"[^a-z0-9]+", name)
    return words[-1] == "key" or words[-1] in _TARGET_WORDS or not _SECRET_WORDS.isdisjoint(words) or is_sensitive_key(name)


def _shown_path(path: str, params: dict[str, str]) -> str:
    """The path without the segments that hold its route parameter values, which can be credentials
    (/share-links/{token}). The whole path is hidden when it does not say where a value stood: a value is not
    in it (a decoded "?" cuts the FastAPI path short), one of several segments is in it twice, or it has escapes."""
    values = [value for value in params.values() if value]
    if values and (unquote(path) != path or any(value not in path for value in values)):
        return REDACTED
    parts = path.split("/")
    hidden = {index for index, part in enumerate(parts) for value in values if value in part}
    joined: set[int] = set()  # The further segments of a value over several: one marker stands for all of them.
    for value in values:
        if "/" in value:
            start = path.find(value)
            if path.find(value, start + 1) >= 0:
                return REDACTED
            first = path.count("/", 0, start)
            hidden.add(first)
            joined.update(range(first + 1, first + 1 + value.count("/")))
    return "/".join(REDACTED if index in hidden else part for index, part in enumerate(parts) if index not in joined)


def get_request_logger() -> Logger | None:
    """The current request's logger, or None outside the middleware. Tasks started in a request inherit it."""
    return _request_logger.get()


def _one_line(value: Any) -> Any:
    if isinstance(value, dict):
        return {_one_line(name): _one_line(item) for name, item in value.items()}
    if not isinstance(value, str):
        return value
    # The brackets keep word boundaries, so a sink that redacts still finds "Bearer ..." after an escape.
    return _CONTROL.sub(lambda match: f"<U+{ord(match[0]):04X}>", value)


def _one_line_metadata(event: LogEvent) -> LogEvent:
    ctx = event.get("ctx")
    if not isinstance(ctx, dict):
        return event
    escaped = {key: _one_line(ctx[key]) for key in ("method", "path", "headers", "contentLength") if key in ctx}
    return cast(LogEvent, {**event, "ctx": {**ctx, **escaped}})


def _one_line_sink(sink: Sink) -> Sink:
    """The sink for the automatic logs: a line break in a path must not start a new record in a
    line-oriented sink. The logger's own stages have run by now, so redaction saw the original text.
    SinkHttp gets the event as it is: it redacts by itself first, and its JSON escapes line breaks."""
    if isinstance(sink, SinkHttp):
        return sink

    def one_line(batch: list[LogEvent]) -> Any:
        return sink([_one_line_metadata(event) for event in batch])

    one_line.__name__ = _callable_name(sink)  # on_error reports the sink by its own name.
    return one_line


def _request_ids(traceparent: str) -> LogCorrelation:
    later = _LATER_TRACEPARENT.fullmatch(traceparent)
    trace = parse_w3c_trace_context(f"00{later[1]}" if later else traceparent)
    return {
        "traceId": trace["traceId"] if trace else secrets.token_hex(16),
        "spanId": trace["spanId"] if trace else secrets.token_hex(8),
        "requestId": secrets.token_hex(16),
    }


def request_logger(
    *,
    logger: Logger | None = None,
    header: str = "traceparent",
    sample: float = 1.0,
    redact_headers: Sequence[str] = (),
    capture_user: Callable[[Request], LogCorrelation | None] | None = None,
    log_user_ids: bool = False,
) -> Middleware:
    """Give each request its own logger, and returned responses its correlation ids.

    Captured user and tenant ids are logged as ``[redacted]`` unless
    ``log_user_ids`` is true. ``sample`` affects the automatic start and end logs only. Exceptions
    propagate unchanged and bodies are never read. Flushing the logger stays
    with the host; Flask runs each request on its own event loop, so use
    synchronous sinks there.
    """
    if isinstance(sample, bool) or not isinstance(sample, (int, float)) or not 0 <= sample <= 1:
        raise ValueError("sample must be a finite number between 0 and 1")
    if not isinstance(header, str) or not _HEADER_NAME.fullmatch(header):
        raise ValueError("header must be a valid HTTP header name")
    extra_headers = () if isinstance(redact_headers, (str, bytes)) else tuple(redact_headers)
    if isinstance(redact_headers, (str, bytes)) or any(
        not isinstance(name, str) or not _HEADER_NAME.fullmatch(name) for name in extra_headers
    ):
        raise ValueError("redact_headers must be a sequence of valid header names")
    trace_header = header.lower()
    hidden_ids = () if log_user_ids is True else _ID_HEADERS
    secret_headers = _SECRET_HEADERS.union(hidden_ids, (name.lower() for name in extra_headers))
    # JSON output: the pretty console format leaves out the correlation ids.
    default_sink = SinkConsole(json=True, color=False)
    root = logger if logger is not None else Logger("logfn.http", [default_sink], pipeline=[redact()])

    def shown(user_id: str) -> str:
        # None clears an id inherited from the logger, so it is no id to hide.
        return user_id if log_user_ids is True or user_id is None else REDACTED

    async def middleware(request: Request, context: RouteContext, next_handler: RequestHandler) -> Response:
        started = time.monotonic()
        sampled = random.random() < sample  # random() is below 1, so 0 is never and 1 is always.
        headers = {name.lower(): value for name, value in request.headers.items()}
        active = _request_ids_of.get()
        ids = active[1] if active and active[0] is request else _request_ids(headers.get(trace_header, ""))
        correlation = ids.copy()
        # The callback supplies identity only; it never replaces the request's ids.
        identity = (capture_user(request) if capture_user is not None else None) or {}
        if "userId" in identity:
            correlation["userId"] = shown(identity["userId"])
        if "tenantId" in identity:
            correlation["tenantId"] = shown(identity["tenantId"])
        request_log = root.child(correlation=correlation)
        automatic_log = request_log.child()
        automatic_log.sinks = [_one_line_sink(sink) for sink in automatic_log.sinks]
        metadata = {"method": request.method, "path": _shown_path(request.path, context.params) if sampled else ""}

        def log(message: str, **details: object) -> None:
            if sampled:
                automatic_log.info(message, {**metadata, **details})

        def latency_ms() -> float:
            return (time.monotonic() - started) * 1000

        token = _request_logger.set(request_log)
        ids_token = _request_ids_of.set((request, ids))
        try:
            if sampled:
                shown_headers = {
                    name: REDACTED if name in secret_headers or _is_secret_header(name) else value
                    for name, value in headers.items()
                }
                log("Request started", headers=shown_headers)
            try:
                response = await next_handler(request, context)
            except BaseException:
                log("Request failed", latencyMs=latency_ms())
                raise
            id_headers = {
                "x-request-id": ids["requestId"],
                "x-trace-id": ids["traceId"],
                "x-span-id": ids["spanId"],
            }
            kept = {name: value for name, value in response.headers.items() if name.lower() not in id_headers}
            content_length = next((value for name, value in kept.items() if name.lower() == "content-length"), None)
            log(
                "Request completed",
                statusCode=response.status,
                contentLength=content_length,
                latencyMs=latency_ms(),
            )
            return response.model_copy(update={"headers": {**kept, **id_headers}})
        finally:
            _request_ids_of.reset(ids_token)
            _request_logger.reset(token)

    return middleware
