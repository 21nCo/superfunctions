"""Shared HTTP route definitions for framework adapters."""

from __future__ import annotations

import inspect
import json
import logging
import re
import traceback
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import parse_qs, urlsplit

from pydantic import ValidationError
from superfunctions.http import HttpMethod, Request, Response, Route, RouteContext

from .service import CatchFnConflictError, CatchFnService, CatchFnValidationError
from .types import BugReportEvent

_logger = logging.getLogger(__name__)
_Handler = Callable[[Request, RouteContext], Awaitable[Response]]


def _response(body: Any, status: int = 200) -> Response:
    return Response(
        body=body, status=status, headers={"content-type": "application/json"}
    )


def _dump(bug: BugReportEvent) -> dict[str, Any]:
    return bug.model_dump(mode="json", exclude_unset=True)


def _whole_number(query: dict[str, Any], name: str, fallback: int) -> int:
    value = query.get(name)
    if value is None:
        return fallback
    # Sixteen digits hold every accepted value.
    if not re.fullmatch(r"[0-9]{1,16}", str(value)):
        raise CatchFnValidationError("Invalid pagination")
    return int(value)


def _refuse_constant(name: str) -> None:
    raise ValueError(f"{name} is not JSON")


def _log_failure(error: BaseException) -> None:
    """Error types and where they came from. Messages are left out: database errors
    quote the values of the report."""
    causes: list[str] = []
    cause: BaseException | None = error
    while cause is not None and len(causes) < 5:
        frames = "".join(traceback.format_tb(cause.__traceback__))
        causes.append(f"{type(cause).__name__}\n{frames}")
        cause = cause.__cause__ or cause.__context__
    _logger.error("CatchFn request failed: %s", "Caused by: ".join(causes))


async def _read_body(req: Request, max_body_bytes: int) -> bytes | None:
    """The body, or None when it is over the limit here or in the framework."""
    try:
        body = await req.body()
    except Exception as error:
        # Flask refuses a body over MAX_CONTENT_LENGTH with an error that carries 413.
        if 413 in (getattr(error, "code", None), getattr(error, "status_code", None)):
            return None
        raise
    return body if len(body) <= max_body_bytes else None


def _parse(body: bytes) -> BugReportEvent:
    try:
        # Given bytes, Python also reads UTF-16 and UTF-32. It also reads NaN and
        # Infinity, which JSON does not have.
        text = body.decode("utf-8-sig")
        data = json.loads(text, parse_constant=_refuse_constant)
        return BugReportEvent.model_validate(data)
    except ValidationError as error:
        location = error.errors(include_input=False, include_url=False)[0]["loc"]
        name = location[0] if location else None
        field = str(name) if name in BugReportEvent.model_fields else None
        raise CatchFnValidationError("Invalid bug report", field) from None
    except (ValueError, RecursionError):
        raise CatchFnValidationError("Invalid bug report") from None


def create_catchfn_router(
    service: CatchFnService,
    *,
    authorize: Callable[[Request], bool | Awaitable[bool]],
    max_body_bytes: int = 262144,
) -> list[Route]:
    """The CatchFn routes.

    `authorize` decides on every request to a route: anything but `True`, or an error, answers 401.
    """
    if not callable(authorize):
        raise TypeError("create_catchfn_router: authorize is required")
    if (
        isinstance(max_body_bytes, bool)
        or not isinstance(max_body_bytes, int)
        or max_body_bytes < 1
    ):
        raise ValueError("Invalid max_body_bytes")

    async def admitted(req: Request) -> bool:
        try:
            allowed = authorize(req)
            if inspect.isawaitable(allowed):
                allowed = await allowed
        except Exception:  # noqa: BLE001 - a check that fails admits nobody
            return False
        return allowed is True

    def guarded(handler: _Handler) -> _Handler:
        async def run(req: Request, ctx: RouteContext) -> Response:
            if not await admitted(req):
                return _response({"error": "Unauthorized"}, 401)
            try:
                return await handler(req, ctx)
            except CatchFnConflictError:
                return _response({"error": "Bug id already exists"}, 409)
            except CatchFnValidationError as error:
                message = f"Invalid {error.field}" if error.field else "Invalid request"
                return _response({"error": message}, 400)
            except Exception as error:
                _log_failure(error)
                return _response({"error": "Internal Server Error"}, 500)

        return run

    async def create_bug(req: Request, ctx: RouteContext) -> Response:
        # Frameworks buffer the body before handlers run: refuse a declared oversize
        # early, and configure a framework-level request size limit when mounting.
        headers = {k.lower(): v for k, v in dict(req.headers or {}).items()}
        declared = headers.get("content-length", "")
        if re.fullmatch(r"[0-9]+", declared) and (
            len(declared) > 18 or int(declared) > max_body_bytes
        ):
            return _response({"error": "Payload too large"}, 413)
        body = await _read_body(req, max_body_bytes)
        if body is None:
            return _response({"error": "Payload too large"}, 413)
        return _response(_dump(await service.create_bug(_parse(body))), 201)

    async def get_bug(req: Request, ctx: RouteContext) -> Response:
        bug = await service.get_bug(ctx.params["id"])
        if not bug:
            return _response({"error": "Bug not found"}, 404)
        return _response(_dump(bug))

    async def list_bugs(req: Request, ctx: RouteContext) -> Response:
        query = ctx.query
        filters: dict[str, Any] = {
            field: query[field]
            for field in ("app", "severity", "sessionId", "replayId", "issueId")
            if field in query
        }
        for name in ("from", "to"):
            if name in query:
                try:
                    filters[f"{name}_time"] = float(query[name])
                except (TypeError, ValueError):
                    raise CatchFnValidationError("Invalid time filter") from None
        # Framework adapters flatten repeated parameters; read every tag from the URL.
        tags = parse_qs(urlsplit(ctx.url).query, keep_blank_values=True).get("tag")
        if tags:
            filters["tags"] = tags
        elif "tag" in query:
            tag = query["tag"]
            filters["tags"] = tag if isinstance(tag, list) else [tag]
        limit = _whole_number(query, "limit", 50)
        offset = _whole_number(query, "offset", 0)
        return _response(
            [_dump(bug) for bug in await service.list_bugs(limit, offset, **filters)]
        )

    return [
        Route(method=HttpMethod.POST, path="/bugs", handler=guarded(create_bug)),
        Route(method=HttpMethod.GET, path="/bugs/:id", handler=guarded(get_bug)),
        Route(method=HttpMethod.GET, path="/bugs", handler=guarded(list_bugs)),
    ]
