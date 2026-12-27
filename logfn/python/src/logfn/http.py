"""Optional request middleware for the shared Superfunctions HTTP layer. Install ``logfn[http]``."""

from __future__ import annotations

import math
import random
import re
import secrets
import time
from collections.abc import Callable, Sequence
from contextvars import ContextVar

from superfunctions.http import Middleware, Request, RequestHandler, Response, RouteContext

from .core import Logger
from .pipeline import parse_w3c_trace_context, redact
from .redact import REDACTED
from .sinks import SinkConsole
from .types import LogCorrelation

_request_logger: ContextVar[Logger | None] = ContextVar("logfn_request_logger", default=None)
_HEADER_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
# A later traceparent version may append fields after the four of version 00; ff is invalid.
_LATER_TRACEPARENT = re.compile(r"(?!00|ff)[0-9a-f]{2}(-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2})(?:-.*)?")
_SECRET_HEADERS = frozenset({"authorization", "cookie", "proxy-authorization", "x-api-key", "x-auth-token"})
_CONTROL = re.compile("[\x00-\x1f\x7f-\x9f\u2028\u2029]")


def get_request_logger() -> Logger | None:
    """The current request's logger, or None outside the middleware. Tasks started in a request inherit it."""
    return _request_logger.get()


def _one_line(text: str) -> str:
    # A line break in a path must not start a new record in a line-oriented sink. The brackets keep word
    # boundaries: after a backslash or percent escape, redact() would miss a credential such as "Bearer ...".
    return _CONTROL.sub(lambda match: f"<U+{ord(match[0]):04X}>", text)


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
) -> Middleware:
    """Give each request its own logger, and returned responses its correlation ids.

    ``sample`` affects the automatic start and end logs only. Exceptions
    propagate unchanged and bodies are never read. Flushing the logger stays
    with the host; Flask runs each request on its own event loop, so use
    synchronous sinks there.
    """
    if isinstance(sample, bool) or not isinstance(sample, (int, float)) or not math.isfinite(sample):
        raise ValueError("sample must be a finite number between 0 and 1")
    if not 0 <= sample <= 1:
        raise ValueError("sample must be a finite number between 0 and 1")
    if not isinstance(header, str) or not _HEADER_NAME.fullmatch(header):
        raise ValueError("header must be a valid HTTP header name")
    extra_headers = () if isinstance(redact_headers, (str, bytes)) else tuple(redact_headers)
    if isinstance(redact_headers, (str, bytes)) or any(not isinstance(name, str) for name in extra_headers):
        raise ValueError("redact_headers must be a sequence of header names")
    trace_header = header.lower()
    secret_headers = _SECRET_HEADERS.union(name.lower() for name in extra_headers)
    # JSON output: the pretty console format leaves out the correlation ids.
    default_sink = SinkConsole(json=True, color=False)
    root = logger if logger is not None else Logger("logfn.http", [default_sink], pipeline=[redact()])

    async def middleware(request: Request, context: RouteContext, next_handler: RequestHandler) -> Response:
        started = time.monotonic()
        sampled = random.random() < sample  # random() is below 1, so 0 is never and 1 is always.
        headers = {name.lower(): value for name, value in request.headers.items()}
        ids = _request_ids(headers.get(trace_header, ""))
        correlation = ids.copy()
        # The callback supplies identity only; it never replaces the request's ids.
        identity = (capture_user(request) if capture_user is not None else None) or {}
        if "userId" in identity:
            correlation["userId"] = identity["userId"]
        if "tenantId" in identity:
            correlation["tenantId"] = identity["tenantId"]
        request_log = root.child(correlation=correlation)
        metadata = {"method": _one_line(request.method), "path": _one_line(request.path)}

        def log(message: str, **details: object) -> None:
            if sampled:
                request_log.info(message, {**metadata, **details})

        def latency_ms() -> float:
            return (time.monotonic() - started) * 1000

        token = _request_logger.set(request_log)
        try:
            log(
                "Request started",
                headers={
                    _one_line(name): REDACTED if name in secret_headers else _one_line(value)
                    for name, value in headers.items()
                },
            )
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
            _request_logger.reset(token)

    return middleware
