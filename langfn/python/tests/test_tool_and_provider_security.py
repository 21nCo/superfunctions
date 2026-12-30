import html
import itertools
import json
import sys
import threading
import traceback
import tracemalloc
from collections.abc import AsyncIterator, Callable, Generator, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Annotated, Any, Literal, Union
from urllib.parse import quote

import httpx
import pytest
import pytest_asyncio
from pydantic import BaseModel, Field, field_validator

from langfn.core.errors import (
    LangFnError,
    MCPTransportError,
    ProviderAuthError,
    ToolExecutionError,
    ToolPolicyViolationError,
    ToolSchemaError,
)
from langfn.core.types import CompletionRequest
from langfn.mcp.client import SSEMCPTransport
from langfn.models import AnthropicChatModel, GoogleChatModel, MistralChatModel, OpenAIChatModel
from langfn.models.base import ChatModel
from langfn.tools import api_call
from langfn.tools.api_call import ApiCallArgs, ApiCallTool, execute_api_call
from langfn.tools.base import Tool, ToolContext
from langfn.tools.calculator import calculator
from langfn.tools.policy import ToolPolicy, enforce_outbound_policy


@pytest_asyncio.fixture
async def mock_api_transport(
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[Callable[[httpx.MockTransport], list[httpx.AsyncClient]]]:
    clients: list[httpx.AsyncClient] = []
    create_client = httpx.AsyncClient

    def install(transport: httpx.MockTransport) -> list[httpx.AsyncClient]:
        def client_factory(**kwargs: Any) -> httpx.AsyncClient:
            client = create_client(**kwargs, transport=transport)
            clients.append(client)
            return client

        monkeypatch.setattr(httpx, "AsyncClient", client_factory)
        return clients

    yield install
    for client in clients:
        await client.aclose()


def test_default_outbound_policy_requires_explicit_trust_for_hostnames() -> None:
    url = "https://service.example"
    with pytest.raises(ToolPolicyViolationError):
        enforce_outbound_policy(url, allowed_hosts=("other.example",))

    enforce_outbound_policy(url, allowed_hosts=("SERVICE.EXAMPLE",))
    enforce_outbound_policy(url, allow_private_network=True)
    enforce_outbound_policy("https://8.8.8.8")


@pytest.mark.parametrize("url", ["https://127.0.0.1", "https://[::1]", "https://192.0.2.1"])
def test_default_outbound_policy_rejects_nonpublic_addresses(url: str) -> None:
    with pytest.raises(ToolPolicyViolationError):
        enforce_outbound_policy(url)


@pytest.mark.parametrize(
    ("url", "headers"),
    [("https://other.example", {}), ("https://service.example", {"Host": "other.example"})],
    ids=["untrusted-url", "host-override"],
)
async def test_api_call_requires_host_trust_before_resolving_a_secret(
    url: str, headers: dict[str, str]
) -> None:
    def resolve(_ref: str) -> str:
        pytest.fail("An untrusted destination must be rejected before secret lookup")

    policy = ToolPolicy(
        allowed_hosts=("service.example",), allow_private_network=True, secret_provider=resolve
    )
    args = ApiCallArgs(url=url, headers=headers, auth_secret_ref="example-ref")
    with pytest.raises(ToolPolicyViolationError):
        await execute_api_call(args, ToolContext(policy=policy))


async def test_api_call_requires_https_before_resolving_a_secret() -> None:
    def resolve(_ref: str) -> str:
        pytest.fail("A cleartext request must be rejected before secret lookup")

    policy = ToolPolicy(allowed_hosts=("service.example",), secret_provider=resolve)
    args = ApiCallArgs(url="http://service.example", auth_secret_ref="example-ref")
    with pytest.raises(ToolPolicyViolationError, match="requires HTTPS"):
        await execute_api_call(args, ToolContext(policy=policy))


@pytest.mark.parametrize(
    ("content_type", "content", "expected"),
    [
        (
            "application/json",
            br'{"result": [{"message": "Bearer test-\u0061pi-token", "test-api-token": "sensitive"}, 7]}',
            {"result": [{"message": "Bearer [redacted]"}, 7]},
        ),
        ("text/plain", b"Received Bearer test-api-token", "Received Bearer [redacted]"),
    ],
)
async def test_api_call_redacts_reflected_credentials_for_trusted_host(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    content_type: str,
    content: bytes,
    expected: Any,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("authorization") == "Bearer test-api-token"
        return httpx.Response(200, headers={"Content-Type": content_type}, content=content)

    mock_api_transport(httpx.MockTransport(handler))
    policy = ToolPolicy(allowed_hosts=("service.example",), secret_provider=lambda _ref: "test-api-token")
    args = {"url": "https://service.example", "auth_secret_ref": "example-ref"}
    assert await ApiCallTool().run(args, context=ToolContext(policy=policy)) == expected


@pytest.mark.parametrize(
    ("content_type", "content", "expected"),
    [
        (
            "application/problem+json",
            br'{"detail": "Bearer test-api\u002btoken\/example", "test-api\u002btoken\/example": 1}',
            {"detail": "Bearer [redacted]"},
        ),
        (
            "Application/JSON; Charset=UTF-8",
            br'{"detail": "Bearer test-api\u002btoken\/example"}',
            {"detail": "Bearer [redacted]"},
        ),
        ("text/html", b"<p>Bearer test-api&#43;token&#x2f;example</p>", "[redacted]"),
        ("text/plain", br'Bearer test-api\u002btoken\/example', "[redacted]"),
        ("text/plain", b"Bearer test-api%2btoken%2Fexample", "[redacted]"),
        ("text/plain", br'<p>Bearer test-api\u0026#43;token\u0026#x2f;example</p>', "[redacted]"),
        ("text/plain", br'Bearer test-api\\u002btoken\\/example', "[redacted]"),
        ("text/plain", b"Bearer test-api%252Btoken%252Fexample", "[redacted]"),
        (
            "application/problem+json",
            br'{"detail":"test-api\\u0026#43;token/example","test-api%252Btoken/example":1,"ok":true}',
            {"detail": "[redacted]", "ok": True},
        ),
        ("text/html", b"<p>Fine &amp; safe</p>", "<p>Fine &amp; safe</p>"),
    ],
    ids=[
        "problem-json",
        "mixed-case-json",
        "html-entities",
        "json-escapes",
        "url-escapes",
        "json-over-html",
        "double-json",
        "double-url",
        "layered-json-fields",
        "unrelated-html",
    ],
)
async def test_api_call_redacts_escaped_credentials(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    content_type: str,
    content: bytes,
    expected: Any,
) -> None:
    mock_api_transport(
        httpx.MockTransport(
            lambda _request: httpx.Response(200, headers={"Content-Type": content_type}, content=content)
        )
    )
    policy = ToolPolicy(
        allowed_hosts=("service.example",), secret_provider=lambda _ref: "test-api+token/example"
    )
    args = {"url": "https://service.example", "auth_secret_ref": "example-ref"}
    assert await ApiCallTool().run(args, context=ToolContext(policy=policy)) == expected


@pytest.mark.parametrize(
    "content",
    [br"Bearer test-api%2Ftoken\/example", b"Bearer test-api%2Ftoken&#x2f;example"],
    ids=["json-escape", "html-entity"],
)
async def test_api_call_redacts_escaped_credentials_with_literal_percent_triplets(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    content: bytes,
) -> None:
    mock_api_transport(httpx.MockTransport(lambda _request: httpx.Response(200, content=content)))
    policy = ToolPolicy(
        allowed_hosts=("service.example",), secret_provider=lambda _ref: "test-api%2Ftoken/example"
    )
    args = {"url": "https://service.example", "auth_secret_ref": "example-ref"}
    assert await ApiCallTool().run(args, context=ToolContext(policy=policy)) == "[redacted]"


_ESCAPES: tuple[Callable[[str], str], ...] = (
    lambda text: quote(text, safe=""),
    lambda text: "".join(f"%{byte:02X}" for byte in text.encode()),
    html.escape,
    lambda text: "".join(f"&#{ord(character)};" for character in text),
    lambda text: json.dumps(text)[1:-1],
    lambda text: "".join(f"\\u{ord(character):04x}" for character in text),
)


async def _call_with_credential(
    install: Callable[[httpx.MockTransport], list[httpx.AsyncClient]], answer: Any, credential: str
) -> Any:
    install(httpx.MockTransport(lambda _request: httpx.Response(200, json=answer)))
    policy = ToolPolicy(allowed_hosts=("service.example",), secret_provider=lambda _ref: credential)
    args = {"url": "https://service.example", "auth_secret_ref": "example-ref"}
    return await ApiCallTool().run(args, context=ToolContext(policy=policy))


@pytest.mark.parametrize("layers", [1, 2, 3, 4])
@pytest.mark.parametrize(
    "suffix",
    ["%41value", "&#65;value", "\\u0041value", '%26amp;"a\\n<b>', "-value", "%2541a&amp;#65;b"],
    ids=["percent", "entity", "json", "mixed", "plain", "nested"],
)
async def test_api_call_redacts_credentials_in_every_order_of_escapes(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    layers: int,
    suffix: str,
) -> None:
    credential, other = f"test-example{suffix}", f"fake-example{suffix}"
    orders = list(itertools.product(_ESCAPES, repeat=layers))
    # A small group per answer keeps the work limit of an answer out of the result.
    for start in range(0, len(orders), 12):
        answer: dict[str, list[str]] = {"echoed": [], "harmless": []}
        for order in orders[start : start + 12]:
            for name, text in (("echoed", credential), ("harmless", other)):
                for escape in order:
                    text = escape(text)
                answer[name].append(f"before {text} after")
        result = await _call_with_credential(mock_api_transport, answer, credential)
        assert set(result["echoed"]) <= {"[redacted]", "before [redacted] after"}
        # The same escapes around another value stay, so no limit decided the result above.
        assert result["harmless"] == answer["harmless"]


async def test_api_call_withholds_text_with_more_escape_layers_than_it_decodes(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    answer = ["%" + "25" * 8, "%" + "25" * 9]
    result = await _call_with_credential(mock_api_transport, answer, "test-api-token")
    assert result == [answer[0], "[redacted]"]


async def test_api_call_limits_decoding_across_a_whole_answer(
    monkeypatch: pytest.MonkeyPatch,
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    decoded = 0

    def count(decode: Callable[[str], str]) -> Callable[[str], str]:
        def counted(text: str) -> str:
            nonlocal decoded
            decoded += len(text) + 64
            return decode(text)

        return counted

    monkeypatch.setattr(api_call, "unquote", count(api_call.unquote))
    monkeypatch.setattr(api_call.html, "unescape", count(html.unescape))
    monkeypatch.setattr(api_call, "_unescape_json", count(api_call._unescape_json))

    answer = {"items": ["%25"] * 200_000, "%25": "dropped key", "plain": "kept"}
    result = await _call_with_credential(mock_api_transport, answer, "test-api-token")
    assert decoded <= 64 * 1024 * 1024
    assert result["items"][0] == "%25"
    assert result["items"][-1] == "[redacted]"
    assert list(result) == ["items", "plain"]
    assert result["plain"] == "kept"


async def test_api_call_keeps_a_large_harmless_answer(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    page = '<p class="x">Tom &amp; Jerry <a href="/q?a=1%202&amp;b=2">x</a></p>\n' * 20_000
    records = [{"name": "Tom & Jerry", "url": "https://x.example/?q=a%20b&c=d"}] * 10_000
    answer = {"page": page, "records": records, "text": "plain words " * 100_000}
    assert await _call_with_credential(mock_api_transport, answer, "test-api-token") == answer


async def test_api_call_decodes_mixed_text_in_few_steps(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    calls = 0

    def count(_frame: Any, event: str, _argument: Any) -> None:
        nonlocal calls
        calls += event == "call"

    answer = "%25 " + "%\u00e9" * 20_000
    previous = sys.getprofile()
    sys.setprofile(count)
    try:
        result = await _call_with_credential(mock_api_transport, answer, "test-api-token")
    finally:
        sys.setprofile(previous)
    assert result == answer
    # Counts Python functions only: far fewer calls than the text has pieces.
    assert calls < 10_000


def test_percent_decoding_keeps_split_characters_and_uses_little_memory() -> None:
    text = "a\u00e9\u20ac\U0001f600" * 20_000
    escaped = "".join(f"%{byte:02X}" for byte in text.encode())
    for start in range(4):
        assert api_call.unquote("%61" * start + escaped) == "a" * start + text

    tracemalloc.start()
    try:
        api_call.unquote(escaped)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert peak < 8 * len(escaped)


async def test_api_call_withholds_text_with_an_oversized_character_reference(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    answer = ["&#" + "1" * 5_000 + ";", "&#" + "0" * 100 + "65;", "plain"]
    result = await _call_with_credential(mock_api_transport, answer, "test-api-token")
    assert result == ["[redacted]", *answer[1:]]


@pytest.mark.parametrize(
    ("answer", "expected"),
    [
        ("test-key" * 100, "[redacted]" * 100),
        ("test-key" * 101, "[redacted]"),
        (["test-key" * 60, "plain", "test-key" * 60], ["[redacted]" * 60, "plain", "[redacted]"]),
    ],
    ids=["at-limit", "over-limit", "whole-answer"],
)
async def test_api_call_redaction_keeps_an_answer_within_its_limit(
    monkeypatch: pytest.MonkeyPatch,
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    answer: Any,
    expected: Any,
) -> None:
    monkeypatch.setattr(api_call, "_MAX_RESPONSE_BYTES", 1_000)
    assert await _call_with_credential(mock_api_transport, answer, "test-key") == expected


@pytest.mark.parametrize(
    ("charset", "content", "expected"),
    [
        ("punycode", b"caf-dma", "caf-dma"),
        ("hex", b"cafe", "cafe"),
        ("latin-1", b"caf\xe9", "caf\u00e9"),
        ("shift_jis", b"\x83e", "\u30c6"),
        ("unknown", b"caf\xc3\xa9", "caf\u00e9"),
    ],
)
async def test_api_call_decodes_text_with_common_codecs_only(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    charset: str,
    content: bytes,
    expected: str,
) -> None:
    headers = {"Content-Type": f"text/plain; charset={charset}"}
    mock_api_transport(
        httpx.MockTransport(lambda _request: httpx.Response(200, headers=headers, content=content))
    )
    assert await ApiCallTool().run({"url": "https://8.8.8.8"}, context=ToolContext()) == expected


@pytest.mark.parametrize("status", [101, 204, 304])
async def test_api_call_returns_empty_text_for_statuses_without_a_body(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    status: int,
) -> None:
    headers = {"Content-Encoding": "gzip", "Content-Type": "application/json"}
    mock_api_transport(httpx.MockTransport(lambda _request: httpx.Response(status, headers=headers)))
    assert await ApiCallTool().run({"url": "https://8.8.8.8"}, context=ToolContext()) == ""


@pytest.mark.parametrize("status", [200, 404])
async def test_api_call_rejects_an_unknown_content_encoding_with_a_body(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    status: int,
) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        body = httpx.ByteStream(b"body")
        return httpx.Response(status, headers={"Content-Encoding": "x-example"}, stream=body)

    mock_api_transport(httpx.MockTransport(handler))
    with pytest.raises(ToolPolicyViolationError, match="must use identity"):
        await ApiCallTool().run({"url": "https://8.8.8.8"}, context=ToolContext())


async def test_api_call_head_keeps_empty_body_with_json_media_type(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "HEAD"
        return httpx.Response(200, headers={"Content-Type": "application/vnd.api+json"})

    mock_api_transport(httpx.MockTransport(handler))
    context = ToolContext(policy=ToolPolicy(allowed_hosts=("service.example",)))
    args = {"url": "https://service.example", "method": "HEAD"}
    assert await ApiCallTool().run(args, context=context) == ""


async def test_api_call_credential_is_omitted_from_transport_errors(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.LocalProtocolError(f"Invalid header: {request.headers['authorization']}")

    mock_api_transport(httpx.MockTransport(handler))
    policy = ToolPolicy(allowed_hosts=("service.example",), secret_provider=lambda _ref: "test-api-token")
    args = {"url": "https://service.example", "auth_secret_ref": "example-ref"}
    with pytest.raises(ToolExecutionError, match="^Authenticated API request failed$"):
        await ApiCallTool().run(args, context=ToolContext(policy=policy))


async def test_api_call_transport_errors_do_not_refer_to_the_original_error(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.LocalProtocolError(f"Invalid header: {request.headers['authorization']}")

    mock_api_transport(httpx.MockTransport(handler))
    policy = ToolPolicy(allowed_hosts=("service.example",), secret_provider=lambda _ref: "test-api-token")
    args = {"url": "https://service.example", "auth_secret_ref": "example-ref"}
    with pytest.raises(ToolExecutionError) as raised:
        await ApiCallTool().run(args, context=ToolContext(policy=policy))
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None


@pytest.mark.parametrize(
    "content", [b'{"a": "test-api-token"', b'{"a": "test-api-token\xff"}'], ids=["cut-off", "not-utf-8"]
)
async def test_api_call_json_errors_do_not_refer_to_the_answer(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    content: bytes,
) -> None:
    headers = {"Content-Type": "application/json"}
    mock_api_transport(
        httpx.MockTransport(lambda _request: httpx.Response(200, headers=headers, content=content))
    )
    policy = ToolPolicy(allowed_hosts=("service.example",), secret_provider=lambda _ref: "test-api-token")
    args = {"url": "https://service.example", "auth_secret_ref": "example-ref"}
    with pytest.raises(ToolExecutionError, match="^Authenticated API response is not valid JSON$") as raised:
        await ApiCallTool().run(args, context=ToolContext(policy=policy))
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None


def _error_parts(error: BaseException | None) -> list[str]:
    if error is None:
        return []
    parts = [str(error), repr(error), repr(error.args), repr(vars(error))]
    return parts + _error_parts(error.__cause__) + _error_parts(error.__context__)


async def _failed_call_with_credential(credential: str) -> ToolExecutionError:
    policy = ToolPolicy(allowed_hosts=("service.example",), secret_provider=lambda _ref: credential)
    args = {"url": "https://service.example", "auth_secret_ref": "example-ref"}
    with pytest.raises(ToolExecutionError, match="^Authenticated API request failed$") as raised:
        await ApiCallTool().run(args, context=ToolContext(policy=policy))
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None
    return raised.value


async def test_api_call_error_for_a_credential_that_is_not_ascii(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    clients = mock_api_transport(httpx.MockTransport(lambda _request: httpx.Response(200)))
    error = await _failed_call_with_credential("test-api-tok\u00e9n")
    assert not any("test-api" in part for part in _error_parts(error))
    assert not clients


async def test_api_call_error_for_json_nested_too_deeply(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    headers, content = {"Content-Type": "application/json"}, b"[" * 200_000
    mock_api_transport(
        httpx.MockTransport(lambda _request: httpx.Response(200, headers=headers, content=content))
    )
    await _failed_call_with_credential("test-api-token")


@pytest.mark.parametrize("step", ["header", "client", "send", "read", "json", "text", "check"])
async def test_api_call_errors_of_every_step_omit_the_credential(
    monkeypatch: pytest.MonkeyPatch,
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    step: str,
) -> None:
    credential = "test-api-token"
    reached = []

    def fail(*_args: Any, **_kwargs: Any) -> Any:
        reached.append(step)
        error = RuntimeError("failed", credential)
        error.detail = credential  # type: ignore[attr-defined]
        raise error from ValueError(credential)

    class Body(httpx.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield fail() if step == "read" else b"{}"

    def handler(_request: httpx.Request) -> httpx.Response:
        if step == "send":
            fail()
        media_type = "application/json" if step == "json" else "text/plain"
        return httpx.Response(200, headers={"Content-Type": media_type}, stream=Body())

    mock_api_transport(httpx.MockTransport(handler))
    set_header = httpx.Headers.__setitem__
    if step == "header":
        monkeypatch.setattr(
            httpx.Headers,
            "__setitem__",
            lambda self, key, value: (fail if key == "Authorization" else set_header)(self, key, value),
        )
    targets = {
        "client": (httpx, "AsyncClient"),
        "json": (api_call.json, "loads"),
        "text": (api_call.codecs, "lookup"),
        "check": (api_call, "_redact_credential"),
    }
    if step in targets:
        monkeypatch.setattr(*targets[step], fail)
    error = await _failed_call_with_credential(credential)
    assert reached == [step]
    assert not any(credential in part for part in _error_parts(error))


@pytest.mark.parametrize(
    ("method", "chunks", "encoding", "reads", "error"),
    [
        ("GET", [b"ab", b"cd"], "identity", 2, None),
        ("GET", [b"ab", b"cde", b"f"], "identity", 2, "exceeds the byte limit"),
        ("GET", [b"ab"], "gzip", 0, "must use identity"),
        ("HEAD", [], "gzip", 0, None),
    ],
    ids=["at-limit", "over-limit", "unexpected-content-encoding", "head-content-encoding"],
)
async def test_api_call_bounds_streamed_response_and_closes_it(
    monkeypatch: pytest.MonkeyPatch,
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
    method: str,
    chunks: list[bytes],
    encoding: str,
    reads: int,
    error: str | None,
) -> None:
    class Body(httpx.AsyncByteStream):
        chunks_read = 0
        closed = False
        read_started = False

        async def __aiter__(self) -> AsyncIterator[bytes]:
            self.read_started = True
            for chunk in chunks:
                self.chunks_read += 1
                yield chunk

        async def aclose(self) -> None:
            self.closed = True

    body = Body()

    def handler(request: httpx.Request) -> httpx.Response:
        if encoding != "identity":
            assert request.headers["Accept-Encoding"] == "identity"
        return httpx.Response(200, headers={"Content-Encoding": encoding}, stream=body)

    monkeypatch.setattr(api_call, "_MAX_RESPONSE_BYTES", 4, raising=False)
    clients = mock_api_transport(httpx.MockTransport(handler))
    args = ApiCallArgs(url="https://8.8.8.8", method=method, headers={"Accept-Encoding": "gzip"})
    if error:
        with pytest.raises(ToolPolicyViolationError, match=error):
            await execute_api_call(args, ToolContext())
    else:
        assert await execute_api_call(args, ToolContext()) == ("" if method == "HEAD" else "abcd")
    assert body.read_started == (reads > 0)
    assert body.chunks_read == reads
    assert body.closed and clients[0].is_closed


async def test_api_call_has_a_fresh_client_and_cookie_jar_per_invocation(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    api_clients = mock_api_transport(httpx.MockTransport(lambda _request: httpx.Response(200)))
    context = ToolContext(policy=ToolPolicy(allowed_hosts=("cookie-service.example",)))
    args = ApiCallArgs(url="https://cookie-service.example")
    await execute_api_call(args, context)
    await execute_api_call(args, context)
    assert len(api_clients) == 2
    assert api_clients[0].cookies is not api_clients[1].cookies
    assert all(client.is_closed for client in api_clients)


async def test_google_api_key_is_only_in_the_request_header() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("x-goog-api-key") == "test-google-key"
        assert not request.url.query
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "hi"}]}}]})

    model = GoogleChatModel(api_key="test-google-key", transport=httpx.MockTransport(handler))
    assert (await model.complete(CompletionRequest(prompt="Hello"))).content == "hi"


@pytest.mark.parametrize("key", ["test-key\n", " test-key", "test-k\u00e9y"], ids=["newline", "space", "accent"])
async def test_google_api_key_is_checked_before_the_request(key: str) -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={})

    model = GoogleChatModel(api_key=key, transport=httpx.MockTransport(handler))
    with pytest.raises(ProviderAuthError, match="^The API key is not a valid header value$") as raised:
        await model.complete(CompletionRequest(prompt="Hello"))
    assert raised.value.__context__ is None
    assert not requests


def _assert_error_omits_key(error: LangFnError) -> None:
    assert error.__cause__ is None
    assert error.__context__ is None
    text = "".join(traceback.format_exception(error))
    assert not any("test-api" in part for part in [text, *_error_parts(error)])


async def _failed_model_call(model: ChatModel, call: str, message: str) -> None:
    with pytest.raises(ProviderAuthError, match=f"^{message}$") as raised:
        if call == "stream":
            async for _event in model.stream(CompletionRequest(prompt="Hello")):
                pass
        else:
            await model.complete(CompletionRequest(prompt="Hello"))
    _assert_error_omits_key(raised.value)


def _unused_transport() -> httpx.MockTransport:
    return httpx.MockTransport(lambda _request: pytest.fail("The request was sent"))


_REFUSED_KEYS = pytest.mark.parametrize(
    "key",
    ["test-api-key\n", " test-api-key", "test-api key", "test-api-k\u00e9y"],
    ids=["newline", "leading-space", "inner-space", "accent"],
)


@_REFUSED_KEYS
@pytest.mark.parametrize("call", ["complete", "stream"])
@pytest.mark.parametrize("source", ["value", "reference"])
async def test_openai_api_key_is_checked_before_the_request(key: str, call: str, source: str) -> None:
    model = OpenAIChatModel(transport=_unused_transport())
    if source == "value":
        model.api_key = key
    else:
        model.api_key_ref, model.secret_provider = "example-ref", lambda _ref: key
    await _failed_model_call(model, call, "The API key is not a valid header value")


@_REFUSED_KEYS
@pytest.mark.parametrize("call", ["complete", "stream"])
@pytest.mark.parametrize("source", ["value", "reference"])
async def test_anthropic_api_key_is_checked_before_the_request(key: str, call: str, source: str) -> None:
    model = AnthropicChatModel(transport=_unused_transport())
    if source == "value":
        model.api_key = key
    else:
        model.api_key_ref, model.secret_provider = "example-ref", lambda _ref: key
    await _failed_model_call(model, call, "The API key is not a valid header value")


@_REFUSED_KEYS
@pytest.mark.parametrize("call", ["complete", "stream"])
async def test_mistral_api_key_is_checked_before_the_request(key: str, call: str) -> None:
    model = MistralChatModel(api_key=key, transport=_unused_transport())
    await _failed_model_call(model, call, "The API key is not a valid header value")


@_REFUSED_KEYS
@pytest.mark.parametrize(
    ("create", "name"),
    [
        (lambda value: OpenAIChatModel(organization=value, transport=_unused_transport()), "organization"),
        (lambda value: OpenAIChatModel(project=value, transport=_unused_transport()), "project"),
        (lambda value: AnthropicChatModel(version=value, transport=_unused_transport()), "version"),
    ],
    ids=["openai-organization", "openai-project", "anthropic-version"],
)
async def test_model_header_settings_are_checked_before_the_request(
    create: Callable[[str], ChatModel], name: str, key: str
) -> None:
    await _failed_model_call(create(key), "complete", f"The {name} is not a valid header value")


async def test_model_headers_keep_valid_values() -> None:
    received: list[httpx.Headers] = []

    def handler(request: httpx.Request) -> httpx.Response:
        received.append(request.headers)
        return httpx.Response(200, json={})

    transport = httpx.MockTransport(handler)
    for model in (
        OpenAIChatModel(api_key="test-api-key", organization="test-org", project="test-project", transport=transport),
        AnthropicChatModel(api_key="test-api-key", transport=transport),
        MistralChatModel(api_key="test-api-key", transport=transport),
    ):
        await model.complete(CompletionRequest(prompt="Hello"))
    openai, anthropic, mistral = received
    assert openai["authorization"] == mistral["authorization"] == "Bearer test-api-key"
    assert (openai["openai-organization"], openai["openai-project"]) == ("test-org", "test-project")
    assert (anthropic["x-api-key"], anthropic["anthropic-version"]) == ("test-api-key", "2023-06-01")


_REFUSED_HEADERS = pytest.mark.parametrize(
    "headers",
    [
        {"Authorization": "Bearer test-api-key\n"},
        {"Authorization": " Bearer test-api-key"},
        {"Authorization": "Bearer test-api-key\x00"},
        {"Authorization: Bearer test-api-key": ""},
    ],
    ids=["newline", "leading-space", "null", "name"],
)


@_REFUSED_HEADERS
async def test_api_call_headers_are_checked_before_the_request(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]], headers: dict[str, str]
) -> None:
    clients = mock_api_transport(_unused_transport())
    context = ToolContext(policy=ToolPolicy(allowed_hosts=("service.example",)))
    with pytest.raises(ToolPolicyViolationError, match="^A request header has a character that is not allowed$") as raised:
        await ApiCallTool().run({"url": "https://service.example", "headers": headers}, context=context)
    _assert_error_omits_key(raised.value)
    assert not clients


async def test_api_call_headers_that_are_not_ascii_are_checked_before_the_request() -> None:
    context = ToolContext(policy=ToolPolicy(allowed_hosts=("service.example",)))
    args = {"url": "https://service.example", "headers": {"X-Api-Key": "test-api-k\u00e9y"}}
    with pytest.raises(ToolPolicyViolationError, match="^A request header has a character that is not allowed$") as raised:
        await ApiCallTool().run(args, context=context)
    _assert_error_omits_key(raised.value)


async def test_api_call_keeps_valid_headers(
    mock_api_transport: Callable[[httpx.MockTransport], list[httpx.AsyncClient]],
) -> None:
    headers = {"Accept": "text/plain, */*;q=0.1", "X-Empty": "", "X-Tab": "a\t b"}

    def handler(request: httpx.Request) -> httpx.Response:
        assert {name: request.headers[name] for name in headers} == headers
        return httpx.Response(200, text="ok")

    mock_api_transport(httpx.MockTransport(handler))
    context = ToolContext(policy=ToolPolicy(allowed_hosts=("service.example",)))
    assert await ApiCallTool().run({"url": "https://service.example", "headers": headers}, context=context) == "ok"


@_REFUSED_HEADERS
async def test_mcp_client_headers_are_checked_before_the_request(headers: dict[str, str]) -> None:
    async with httpx.AsyncClient(headers=headers, transport=_unused_transport()) as client:
        with pytest.raises(
            MCPTransportError, match="^A header of the SSE client has a character that is not allowed$"
        ) as raised:
            await SSEMCPTransport("https://service.example", client).request("tools/list")
    _assert_error_omits_key(raised.value)


async def test_mcp_client_checks_each_value_of_a_repeated_header() -> None:
    headers = [("Authorization", "Bearer test-api-key "), ("Authorization", "second")]
    async with httpx.AsyncClient(headers=headers, transport=_unused_transport()) as client:
        with pytest.raises(MCPTransportError, match="^A header of the SSE client has") as raised:
            await SSEMCPTransport("https://service.example", client).request("tools/list")
    _assert_error_omits_key(raised.value)


async def test_mcp_client_keeps_valid_headers() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer test-api-key"
        return httpx.Response(200, text='data: {"jsonrpc": "2.0", "id": 1, "result": "ok"}\n\n')

    headers = [("Authorization", "Bearer test-api-key"), ("X-Tag", "first"), ("X-Tag", "")]
    async with httpx.AsyncClient(headers=headers, transport=httpx.MockTransport(handler)) as client:
        assert await SSEMCPTransport("https://service.example", client).request("tools/list") == "ok"


@contextmanager
def _local_mcp_server(answers: bool = True) -> Iterator[str]:
    """A real connection: the mock transport does not check headers."""
    stop = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            if not answers:
                stop.wait(10)
                return
            self.rfile.read(int(self.headers["content-length"]))
            body = b'data: {"jsonrpc": "2.0", "id": 1, "result": "ok"}\n\n'
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args: Any) -> None:
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            stop.set()
            server.shutdown()


class _SignIn(httpx.Auth):
    def __init__(self, value: str, fails: bool = False) -> None:
        self.value, self.fails = value, fails

    def auth_flow(self, request: httpx.Request) -> Generator[httpx.Request, httpx.Response, None]:
        if self.fails:
            raise RuntimeError(self.value)
        request.headers["Authorization"] = self.value
        yield request


async def _failed_mcp_call(url: str, reason: str, message: str, **options: Any) -> None:
    async with httpx.AsyncClient(trust_env=False, **options) as client:
        with pytest.raises(MCPTransportError) as raised:
            await SSEMCPTransport(url, client).request("tools/list")
    _assert_error_omits_key(raised.value)
    assert (str(raised.value), raised.value.metadata) == (message, {"reason": reason})


def _cookie(value: str) -> dict[str, Any]:
    return {"cookies": {"session": value}}


def _sign_in(value: str) -> dict[str, Any]:
    return {"auth": _SignIn(value)}


@pytest.mark.parametrize(
    ("option", "value"),
    [
        (_cookie, "test-api-key\n"),
        (_cookie, "test-api-key "),
        (_cookie, "test-api-k\u00e9y"),
        (_sign_in, "test-api-key\n"),
        (_sign_in, "test-api-key "),
    ],
    ids=["cookie-newline", "cookie-space", "cookie-accent", "sign-in-newline", "sign-in-space"],
)
async def test_mcp_client_error_omits_a_cookie_and_a_sign_in(
    option: Callable[[str], dict[str, Any]], value: str
) -> None:
    with _local_mcp_server() as url:
        async with httpx.AsyncClient(trust_env=False, **option("test-api-key")) as client:
            assert await SSEMCPTransport(url, client).request("tools/list") == "ok"
        message = "SSE transport request was refused by the HTTP client"
        await _failed_mcp_call(url, "refused", message, **option(value))


async def test_mcp_client_errors_keep_the_kind_of_the_failure() -> None:
    with _local_mcp_server(answers=False) as url:
        await _failed_mcp_call(url, "timeout", "SSE transport request reached its time limit", timeout=0.2)
        sign_in = _SignIn("test-api-key", fails=True)
        await _failed_mcp_call(url, "failed", "SSE transport request failed", auth=sign_in)
    # The server is closed now, so nothing listens at its address.
    await _failed_mcp_call(url, "no_connection", "SSE transport could not connect")


async def _failed_tool_check(tool: Tool[Any, Any], args: dict[str, Any]) -> list[dict[str, Any]]:
    with pytest.raises(ToolSchemaError, match="^Tool args do not match schema$") as raised:
        await tool.run(args)
    _assert_error_omits_key(raised.value)
    assert raised.value.metadata["tool"] == tool.name
    errors: list[dict[str, Any]] = raised.value.metadata["errors"]
    return errors


async def test_tool_schema_error_keeps_place_and_kind_but_not_the_arguments() -> None:
    args = {"headers": {"Authorization": ["Bearer test-api-key"]}, "method": {"test-api-key": 1}}
    assert await _failed_tool_check(ApiCallTool(), args) == [
        {"loc": ("url",), "type": "missing"},
        {"loc": ("method",), "type": "string_type"},
        {"loc": ("headers", "Authorization"), "type": "string_type"},
    ]


async def test_tool_schema_error_omits_a_value_quoted_by_the_text_of_an_error() -> None:
    class First(BaseModel):
        kind: Literal["first"]

    class Second(BaseModel):
        kind: Literal["second"]

    class Args(BaseModel):
        choice: Annotated[Union[First, Second], Field(discriminator="kind")]
        name: str

        @field_validator("name")
        @classmethod
        def refuse(cls, value: str) -> str:
            raise ValueError(f"{value} is not a name")

    async def execute(args: Args, context: ToolContext) -> None:
        pytest.fail("The tool ran")

    tool = Tool(name="example", description="", args_schema=Args, execute=execute)
    assert await _failed_tool_check(tool, {"choice": {"kind": "test-api-key"}, "name": "test-api-key"}) == [
        {"loc": ("choice",), "type": "union_tag_invalid"},
        {"loc": ("name",), "type": "value_error"},
    ]


@pytest.mark.parametrize(
    "expression",
    ["2 ** 5000", "4 ** 3000", "16 ** 700 * 16 ** 700", "1 + " * 260 + "1"],
    ids=["exponent", "power-result", "product-result", "expression-length"],
)
def test_calculator_rejects_operations_outside_its_budget(expression: str) -> None:
    with pytest.raises(ToolPolicyViolationError):
        calculator(expression)


@pytest.mark.parametrize(("expression", "expected"), [("2 ** 3 ** 2", "512"), ("2 ** -3", "0.125")])
def test_calculator_keeps_ordinary_power_semantics(expression: str, expected: str) -> None:
    assert calculator(expression) == expected
