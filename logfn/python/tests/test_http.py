import asyncio
import json
import random
import re
import sys
from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from logfn import LogEvent, Logger, SinkConsole, SinkHttp, redact

pytest.importorskip("superfunctions.http")
from superfunctions.http import (  # noqa: E402
    BadRequestError,
    HttpMethod,
    Request,
    Response,
    Route,
    RouteContext,
    SetCookie,
)

from logfn.http import _shown_path, get_request_logger, request_logger  # noqa: E402

TRACE = "ab" * 16
SPAN = "cd" * 8
CONTEXT = RouteContext(url="http://local/", method="GET")
Handler = Callable[[Request, RouteContext], Awaitable[Response]]


class FakeRequest:
    method = "GET"
    path = "/"
    query_params: dict[str, Any] = {}

    def __init__(self, trace: str = "invalid-private", **headers: str) -> None:
        self.headers = {"TraceParent": trace, **headers}

    async def body(self) -> bytes:
        raise AssertionError("body must not be read")

    async def json(self) -> Any:
        raise AssertionError("body must not be read")

    async def text(self) -> str:
        raise AssertionError("body must not be read")


async def ok(request: Request, context: RouteContext) -> Response:
    return Response()


async def log_and_ok(request: Request, context: RouteContext) -> Response:
    request_log = get_request_logger()
    assert request_log is not None
    request_log.info("application")
    return Response()


def send(framework: str, route: Route, url: str = "/", prefix: str = "", **request: Any) -> tuple[Any, list[str]]:
    """The response of the real framework adapter, and its Set-Cookie headers."""
    app: Any
    client: Any
    if framework == "fastapi":
        adapter = pytest.importorskip("superfunctions_fastapi")
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        app = FastAPI()
        app.include_router(adapter.create_router([route], prefix=prefix))
        with TestClient(app) as client:
            response = client.request(route.method.value, url, **request)
            return response, response.headers.get_list("set-cookie")
    adapter = pytest.importorskip("superfunctions_flask")
    from flask import Flask

    app = Flask(__name__)
    app.register_blueprint(adapter.create_blueprint([route], url_prefix=prefix))
    if "content" in request:
        request["data"] = request.pop("content")
    with app.test_client(use_cookies=False) as client:  # Keeps an explicit cookie header.
        response = client.open(url, method=route.method.value, **request)
        return response, response.headers.getlist("set-cookie")


@pytest.mark.parametrize("framework", ["fastapi", "flask"])
@pytest.mark.parametrize("sample", [0, 1])
@pytest.mark.parametrize("status", [200, 503])
def test_real_framework_correlation(framework: str, sample: float, status: int) -> None:
    events: list[LogEvent] = []
    middleware = request_logger(logger=Logger("http", [events.extend]), sample=sample, redact_headers=["X-Private"])
    original = Response(
        status=status,
        body={"ok": True},
        headers={"X-Request-Id": "stale", "x-other": "kept"},
        cookies=[SetCookie(name="a", value="1"), SetCookie(name="b", value="2")],
    )

    async def handler(request: Request, context: RouteContext) -> Response:
        await log_and_ok(request, context)
        assert await request.body() == b"unchanged body"
        return original

    secrets = {"authorization": "private", "cookie": "a=private", "x-api-key": "private", "x-auth-token": "private"}
    response, cookies = send(
        framework,
        Route(method=HttpMethod.POST, path="/", handler=handler, middleware=[middleware]),
        headers={"traceparent": f"00-{TRACE}-{SPAN}-01", **secrets, "x-private": "private", "x-public": "shown"},
        content=b"unchanged body",
    )

    assert response.status_code == status
    assert len(cookies) == 2
    assert response.headers["x-other"] == "kept"
    assert original.headers["X-Request-Id"] == "stale"
    assert response.headers["x-trace-id"] == TRACE
    assert response.headers["x-span-id"] == SPAN
    assert len(response.headers["x-request-id"]) == 32
    assert len(events) == (3 if sample else 1)
    assert all(event["requestId"] == response.headers["x-request-id"] for event in events)
    if sample:
        logged = events[0]["ctx"]["headers"]
        assert {logged[name] for name in (*secrets, "x-private")} == {"[redacted]"}
        assert logged["x-public"] == "shown"
        assert events[-1]["ctx"]["statusCode"] == status
    assert get_request_logger() is None


@pytest.mark.parametrize("framework", ["fastapi", "flask"])
@pytest.mark.parametrize("error", [BadRequestError("bad input"), RuntimeError("private exception")])
def test_thrown_errors_remain_owned_by_adapter(framework: str, error: Exception) -> None:
    events: list[LogEvent] = []

    async def handler(request: Request, context: RouteContext) -> Response:
        raise error

    middleware = request_logger(logger=Logger("errors", [events.extend]))
    response, _ = send(framework, Route(method=HttpMethod.GET, path="/", handler=handler, middleware=[middleware]))

    assert response.status_code == (400 if isinstance(error, BadRequestError) else 500)
    assert "x-request-id" not in response.headers
    assert events[-1]["msg"] == "Request failed"
    assert "private exception" not in repr(events)
    assert get_request_logger() is None


def test_errors_propagate_unchanged() -> None:
    error = RuntimeError("private exception")

    async def handler(request: Request, context: RouteContext) -> Response:
        raise error

    with pytest.raises(RuntimeError) as raised:
        asyncio.run(request_logger(logger=Logger("errors", [lambda _: None]))(FakeRequest(), CONTEXT, handler))
    assert raised.value is error


def test_concurrent_context_cancellation_nested_reset_and_invalid_trace() -> None:
    events: list[LogEvent] = []
    middleware = request_logger(logger=Logger("context", [events.extend]))

    async def run() -> None:
        entered = asyncio.Event()

        async def waiting(request: Request, current: RouteContext) -> Response:
            assert current is CONTEXT
            assert get_request_logger() is not None
            entered.set()
            await asyncio.Event().wait()
            return Response()

        first = asyncio.ensure_future(middleware(FakeRequest(), CONTEXT, waiting))
        await entered.wait()
        assert get_request_logger() is None

        async def nested(request: Request, current: RouteContext) -> Response:
            outer = get_request_logger()

            async def inner(_request: Request, _context: RouteContext) -> Response:
                assert get_request_logger() is not outer
                return Response()

            await middleware(request, current, inner)
            assert get_request_logger() is outer
            return Response()

        second = await middleware(FakeRequest(), CONTEXT, nested)
        assert "invalid-private" not in second.headers.values()
        assert len(second.headers["x-trace-id"]) == 32
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert get_request_logger() is None

    asyncio.run(run())
    assert events[-1]["msg"] == "Request failed"


@pytest.mark.parametrize(
    "options",
    [
        *({"sample": sample} for sample in (-1, 2, float("nan"), float("inf"), 10**400, True, "1")),
        {"header": ""},
        {"header": "bad header"},
        {"redact_headers": "x-private"},
        {"redact_headers": [1]},
        {"redact_headers": ["x-private "]},
    ],
)
def test_option_validation(options: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        request_logger(**options)


@pytest.mark.parametrize(
    ("incoming", "accepted"),
    [
        (f"00-{TRACE}-{SPAN}-01", True),
        (f"01-{TRACE}-{SPAN}-03", True),
        (f"01-{TRACE}-{SPAN}-03-extension", True),
        (f"01-{TRACE}-{SPAN}-03extension", False),
        (f"00-{TRACE}-{SPAN}-01-extra", False),
        (f"ff-{TRACE}-{SPAN}-01", False),
        (f"00-{'0' * 32}-{SPAN}-01", False),
        (f"00-{TRACE}-{'0' * 16}-01", False),
        (f"01-{'0' * 32}-{SPAN}-01", False),
        (f"00-{TRACE.upper()}-{SPAN}-01", False),
        (f"00-{TRACE}-{SPAN}-01\n", False),
        (f"01-{TRACE}-{SPAN}-01\n", False),
        (f"01-{TRACE}-{SPAN}-01-a\rb", False),
        (f"01-{TRACE}-{SPAN}-01-a\nb", False),
        (f"01-{TRACE}-{SPAN}-01-a,00-{TRACE}-{SPAN}-01", False),
    ],
)
def test_trace_context_vectors(incoming: str, accepted: bool) -> None:
    events: list[LogEvent] = []
    middleware = request_logger(logger=Logger("vectors", [events.extend]))
    response = asyncio.run(middleware(FakeRequest(incoming), CONTEXT, ok))
    assert (response.headers["x-trace-id"] == TRACE) is accepted
    assert (response.headers["x-span-id"] == SPAN) is accepted
    assert response.headers["x-request-id"] == events[0]["requestId"]


@pytest.mark.parametrize(
    ("options", "keys", "shown"),
    [
        ({}, None, False),
        ({"log_user_ids": True}, None, True),
        ({"log_user_ids": True}, ["userId", "tenantId"], False),  # The logger's own redaction still applies.
    ],
)
def test_captured_user_cannot_override_ids_or_bypass_default_privacy(
    options: dict[str, Any], keys: list[str] | None, shown: bool
) -> None:
    events: list[LogEvent] = []
    middleware = request_logger(
        logger=Logger("privacy", [events.extend], pipeline=[redact(keys=keys)] if keys else []),
        capture_user=lambda _: {
            "userId": "private-user",
            "tenantId": "private-tenant",
            "traceId": "override",
            "spanId": "override",
            "requestId": "override",
        },
        **options,
    )
    response = asyncio.run(middleware(FakeRequest(), CONTEXT, log_and_ok))
    assert "override" not in response.headers.values()
    assert "override" not in repr(events)
    assert ("private-user" in repr(events)) is shown
    assert ("private-tenant" in repr(events)) is shown
    expected = ("private-user", "private-tenant") if shown else ("[redacted]", "[redacted]")
    assert [(event["userId"], event["tenantId"]) for event in events] == [expected] * 3
    for event in events:
        assert event["requestId"] == response.headers["x-request-id"]
        assert event["traceId"] == response.headers["x-trace-id"]
        assert event["spanId"] == response.headers["x-span-id"]


def test_a_captured_none_clears_the_inherited_user() -> None:
    events: list[LogEvent] = []
    root = Logger("inherited", [events.extend], correlation={"userId": "service-user"})
    capture: Any = lambda _: {"userId": None}  # noqa: E731
    asyncio.run(request_logger(logger=root, capture_user=capture)(FakeRequest(), CONTEXT, log_and_ok))
    assert len(events) == 3
    assert all("userId" not in event for event in events)


def test_default_logger_shows_the_ids_and_redacts_other_credentials(capsys: pytest.CaptureFixture[str]) -> None:
    request = FakeRequest(**{"x-forwarded-authorization": "Bearer example-private"})
    response = asyncio.run(request_logger()(request, CONTEXT, ok))
    output = capsys.readouterr().out
    events = [json.loads(line) for line in output.splitlines()]
    assert [event["msg"] for event in events] == ["Request started", "Request completed"]
    for event in events:
        assert event["requestId"] == response.headers["x-request-id"]
        assert event["traceId"] == response.headers["x-trace-id"]
        assert event["spanId"] == response.headers["x-span-id"]
    assert "example-private" not in output


@pytest.mark.parametrize(
    ("header", "options"),
    [
        *(
            (header, {})
            for header in (
                "Authorization",
                "Cookie",
                "Proxy-Authorization",
                "X-Api-Key",
                "X-Auth-Token",
                "X-AuthFn-Csrf",
                "X-AuthFn-Handoff-Verifier",
                "X-AuthFn-Routing-Assertion",
                "X-DataFn-Routing-Assertion",
                "X-DataFn-Route-Ticket",
                "Sec-WebSocket-Protocol",
                "X-JWT-Assertion",
                "Cf-Access-Jwt-Assertion",
                "X-Upstream-Key",
                "X-Hub-Signature-256",
                "X-Upload-Session-Token",
                "X-Admin-Confirmation",
            )
        ),
        ("X-Private", {"redact_headers": iter(["X-Private"])}),
    ],
)
def test_headers_are_masked_without_a_redaction_stage(header: str, options: dict[str, Any]) -> None:
    events: list[LogEvent] = []
    middleware = request_logger(logger=Logger("headers", [events.extend]), **options)
    asyncio.run(middleware(FakeRequest(**{header: "example-private"}), CONTEXT, ok))
    assert events[0]["ctx"]["headers"][header.lower()] == "[redacted]"
    assert "example-private" not in repr(events)


def test_ordinary_headers_stay_visible() -> None:
    events: list[LogEvent] = []
    names = ("user-agent", "x-author", "x-keyboard", "x-authfn-caller-key-id", "x-ratelimit-remaining-tokens")
    request = FakeRequest(**dict.fromkeys(names, "shown"))
    asyncio.run(request_logger(logger=Logger("visible", [events.extend]))(request, CONTEXT, ok))
    assert {events[0]["ctx"]["headers"][name] for name in names} == {"shown"}


@pytest.mark.parametrize("header", ["X-AuthFn-Caller-Identity", "X-SecFn-Tenant", "X-Tenant-Id"])
@pytest.mark.parametrize(
    ("log_user_ids", "listed", "shown"),
    [(False, False, "[redacted]"), (True, False, "example-id"), (True, True, "[redacted]")],
)
def test_id_headers_follow_log_user_ids(header: str, log_user_ids: bool, listed: bool, shown: str) -> None:
    events: list[LogEvent] = []
    middleware = request_logger(
        logger=Logger("ids", [events.extend]), log_user_ids=log_user_ids, redact_headers=[header] if listed else []
    )
    asyncio.run(middleware(FakeRequest(**{header: "example-id"}), CONTEXT, ok))
    assert events[0]["ctx"]["headers"][header.lower()] == shown


def test_nested_middleware_of_one_request_shares_its_ids() -> None:
    events: list[LogEvent] = []
    middleware = request_logger(logger=Logger("nested", [events.extend]))

    async def nested(request: Request, context: RouteContext) -> Response:
        return await middleware(request, context, log_and_ok)

    async def subrequest(request: Request, context: RouteContext) -> Response:
        inner = await middleware(FakeRequest(), context, ok)
        return Response(body=inner.headers["x-request-id"])

    response = asyncio.run(middleware(FakeRequest(), CONTEXT, nested))
    assert len(events) == 5
    for name in ("request", "trace", "span"):
        assert {event[f"{name}Id"] for event in events} == {response.headers[f"x-{name}-id"]}  # type: ignore[literal-required]
    response = asyncio.run(middleware(FakeRequest(), CONTEXT, subrequest))
    assert response.body != response.headers["x-request-id"]


def test_a_content_length_stays_on_one_line(capsys: pytest.CaptureFixture[str]) -> None:
    async def handler(request: Request, context: RouteContext) -> Response:
        return Response(headers={"content-length": "1\nforged"})

    pretty = Logger("lines", [SinkConsole(color=False)])
    asyncio.run(request_logger(logger=pretty)(FakeRequest(), CONTEXT, handler))
    output = capsys.readouterr().out
    assert len(output.splitlines()) == 2
    assert "1<U+000A>forged" in output


@pytest.mark.parametrize("control", ["\n", "\r", "\x1b", "\x85", "\u2028"])
def test_request_metadata_stays_on_one_line(control: str, capsys: pytest.CaptureFixture[str]) -> None:
    request = FakeRequest(**{"x-note": f"a{control}forged"})
    request.path = f"/a{control}Bearer example-private"
    pretty = Logger("lines", [SinkConsole(color=False)], pipeline=[redact()])
    asyncio.run(request_logger(logger=pretty)(request, CONTEXT, ok))
    lines = capsys.readouterr().out.removesuffix("\n").split("\n")
    escaped = f"<U+{ord(control):04X}>"
    assert len(lines) == 2
    assert f"path=/a{escaped}" in lines[0]
    assert f"a{escaped}forged" in lines[0]
    assert all(control not in line and "example-private" not in line for line in lines)


@pytest.mark.parametrize("supplied", [False, True])
@pytest.mark.parametrize("text", ["Bearer\texample-private", '"api key"\n: example-private'])
def test_redaction_sees_the_original_metadata(text: str, supplied: bool, capsys: pytest.CaptureFixture[str]) -> None:
    request = FakeRequest(**{"x-note": text})
    request.path = f"/{text}"
    pretty = Logger("original", [SinkConsole(color=False)], pipeline=[redact()])
    asyncio.run(request_logger(logger=pretty if supplied else None)(request, CONTEXT, log_and_ok))
    output = capsys.readouterr().out
    assert "[redacted]" in output
    assert "example-private" not in output
    assert len(output.splitlines()) == 3


@pytest.mark.parametrize("text", ['"api key"\n: example-private', "password\r\n= example-private", "Bearer\texample-private"])
def test_an_http_sink_redacts_the_original_metadata(text: str, capsys: pytest.CaptureFixture[str]) -> None:
    sent: list[bytes] = []

    async def transport(url: str, body: bytes, headers: dict[str, str], timeout: float) -> int:
        sent.append(body)
        return 200

    request = FakeRequest(**{"x-note": text, "x-lines": "a\nb"})
    request.path = f"/{text}"
    # No redact() stage: the HTTP sink redacts by itself, next to a console that must stay on one line.
    root = Logger("sinks", [SinkHttp("https://collector.test/ingest", transport=transport), SinkConsole(color=False)])

    async def run() -> None:
        await request_logger(logger=root)(request, CONTEXT, ok)
        await root.flush()

    asyncio.run(run())
    events = [event for body in sent for event in json.loads(body)["events"]]
    assert [event["msg"] for event in events] == ["Request started", "Request completed"]
    assert all("[redacted]" in event["ctx"]["path"] for event in events)
    assert "[redacted]" in events[0]["ctx"]["headers"]["x-note"]
    assert events[0]["ctx"]["headers"]["x-lines"] == "a\nb"
    assert b"example-private" not in b"".join(sent)
    output = capsys.readouterr().out
    assert len(output.splitlines()) == 2
    assert "a<U+000A>b" in output


def test_a_failing_sink_is_reported_by_its_own_name() -> None:
    reports: list[tuple[str, dict[str, str]]] = []

    def broken_sink(batch: list[LogEvent]) -> None:
        raise RuntimeError("sink failed")

    root = Logger("broken", [broken_sink], on_error=lambda error, context: reports.append((str(error), context)))
    response = asyncio.run(request_logger(logger=root)(FakeRequest(), CONTEXT, ok))
    assert response.status == 200
    assert reports == [("sink failed", {"sink": "broken_sink"})] * 2


PATH_TOKEN = "test-share-token"


@pytest.mark.parametrize("fails", [False, True])
@pytest.mark.parametrize(
    ("framework", "prefix", "route_path", "url", "shown"),
    [
        ("fastapi", "", "/links/:token/download", f"/links/{PATH_TOKEN}/download", "/links/[redacted]/download"),
        ("flask", "", "/links/:token/download", f"/links/{PATH_TOKEN}/download", "/links/[redacted]/download"),
        ("fastapi", "/t/{tenant}", "/links/:token", f"/t/acme/links/{PATH_TOKEN}", "/t/[redacted]/links/[redacted]"),
        ("flask", "/t/<tenant>", "/links/:token", f"/t/acme/links/{PATH_TOKEN}", "/t/[redacted]/links/[redacted]"),
        ("fastapi", "/files/{rest:path}", "/raw", f"/files/a/{PATH_TOKEN}/raw", "/files/[redacted]/raw"),
        ("flask", "/files/<path:rest>", "/raw", f"/files/a/{PATH_TOKEN}/raw", "/files/[redacted]/raw"),
        # Decoded, the value has a "?", where the FastAPI path ends; Flask keeps the path whole.
        ("fastapi", "", "/links/:token/download", f"/links/{PATH_TOKEN}%3Fx/download", "[redacted]"),
        ("flask", "", "/links/:token/download", f"/links/{PATH_TOKEN}%3Fx/download", "/links/[redacted]/download"),
        ("fastapi", "", "/links/:token", "/links/%74est-share-token", "/links/[redacted]"),
        ("flask", "", "/links/:token", "/links/%74est-share-token", "/links/[redacted]"),
        ("fastapi", "", "/links/static", "/links/static", "/links/static"),
        ("flask", "", "/links/static", "/links/static", "/links/static"),
    ],
)
def test_route_parameters_are_not_logged(
    framework: str, prefix: str, route_path: str, url: str, shown: str, fails: bool
) -> None:
    events: list[LogEvent] = []

    async def handler(request: Request, context: RouteContext) -> Response:
        if fails:
            raise RuntimeError("failed")
        return Response()

    # No redact() stage: the path is masked before any logger sees it.
    middleware = request_logger(logger=Logger("http", [events.extend]))
    route = Route(method=HttpMethod.GET, path=route_path, handler=handler, middleware=[middleware])
    response, _ = send(framework, route, url, prefix, headers={"referer": f"http://local{url}"})

    assert response.status_code == (500 if fails else 200)
    assert [event["msg"] for event in events] == ["Request started", "Request failed" if fails else "Request completed"]
    assert [event["ctx"]["path"] for event in events] == [shown, shown]
    assert "share-token" not in repr(events)


@pytest.mark.parametrize(
    ("path", "params", "shown"),
    [
        ("/a/abcd/x", {"one": "abc", "two": "bcd"}, "/a/[redacted]/x"),  # Overlapping values leave no rest.
        ("/x/aaa", {"one": "aa"}, "/x/[redacted]"),
        ("/token/token", {"one": "token"}, "/[redacted]/[redacted]"),
        ("/links/one.json", {"name": "one", "empty": ""}, "/links/[redacted]"),
        ("/links/ABC", {"id": "abc"}, "[redacted]"),
        ("/files/xa/b/cy/raw", {"rest": "a/b/c"}, "/files/[redacted]/raw"),
        ("/a/b/x/c/d", {"one": "a/b", "two": "c/d"}, "/[redacted]/x/[redacted]"),
        ("/files/a/a/a", {"rest": "a/a"}, "[redacted]"),  # It can stand in two places.
        ("/c/d/a/b-c/d", {"one": "a/b", "two": "c/d"}, "[redacted]"),
        ("/c/d/a/b-c/d", {"two": "c/d", "one": "a/b"}, "[redacted]"),
        ("/b/x/y-b/[red", {"one": "x/y", "two": "b/[red"}, "/b/[redacted]"),
        ("/files/[redacted]/piece/end-x/y/piece/end", {"one": "x/y", "two": "[redacted]/piece/end"}, "/files/[redacted]/piece/end"),
        ("/links/a%20b", {"id": "a b"}, "[redacted]"),
        ("/links/a%2Fb", {"id": "a/b"}, "[redacted]"),
        ("/ab/links/%61b", {"id": "ab"}, "[redacted]"),
        ("/a%20b/links", {}, "/a%20b/links"),  # Without a value there is nothing to hide.
        ("/a%20b/links", {"empty": ""}, "/a%20b/links"),
    ],
)
def test_every_parameter_value_leaves_the_path(path: str, params: dict[str, Any], shown: str) -> None:
    events: list[LogEvent] = []
    request = FakeRequest()
    request.path = path
    context = RouteContext(url="http://local/", method="GET", params=params)
    asyncio.run(request_logger(logger=Logger("http", [events.extend]))(request, context, ok))
    assert [event["ctx"]["path"] for event in events] == [shown, shown]


def test_random_paths_show_no_part_of_a_parameter_value() -> None:
    draw = random.Random(1)
    words = ["a", "b", "ab", "b-a", "[", "]", "[redacted]"]
    for _ in range(20_000):
        path = kept = ""  # The kept path has "#" where a value stands.
        params: dict[str, str] = {}
        for index in range(draw.randint(1, 5)):
            text = "/".join(draw.choice(words) for _ in range(draw.randint(1, 3)))
            separator = draw.choice("//-")  # With "-" two values can share a segment.
            is_value = draw.random() < 0.5
            path += separator + text
            kept += separator + ("#" * len(text) if is_value else text)
            if is_value:
                params[str(index)] = text
        shown = _shown_path(path, params)
        assert re.fullmatch(re.escape(shown).replace(re.escape("[redacted]"), ".+"), kept), (path, params, shown)


def test_two_repeating_parameter_values_leave_the_path() -> None:
    def calls(size: int) -> int:
        one, two = "a" * 3 * size, "a" * size
        seen: list[str] = []
        sys.setprofile(lambda frame, event, arg: seen.append(event))
        try:
            shown = _shown_path(f"/{one}/{two}", {"one": one, "two": two})
        finally:
            sys.setprofile(None)
        assert shown == "/[redacted]/[redacted]"
        return len(seen)

    assert calls(1000) == calls(10)


def test_the_path_of_an_unsampled_request_is_not_read(monkeypatch: pytest.MonkeyPatch) -> None:
    def unexpected(path: str, params: dict[str, str]) -> str:
        raise AssertionError("path must not be read")

    monkeypatch.setattr("logfn.http._shown_path", unexpected)
    assert asyncio.run(request_logger(sample=0)(FakeRequest(), CONTEXT, ok)).status == 200


@pytest.mark.parametrize(
    "header",
    ["Referer", "X-Original-URL", "X-Original-URI", "X-Forwarded-Uri", "X-Rewrite-Url", "X-Envoy-Original-Path"],
)
def test_headers_that_repeat_the_request_target_are_masked(header: str) -> None:
    events: list[LogEvent] = []
    request = FakeRequest(**{header: f"/links/{PATH_TOKEN}"})
    asyncio.run(request_logger(logger=Logger("http", [events.extend]))(request, CONTEXT, ok))
    assert events[0]["ctx"]["headers"][header.lower()] == "[redacted]"
