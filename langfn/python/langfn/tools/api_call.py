from __future__ import annotations

import codecs
import html
import json
import re
from typing import Any, Optional

import httpx
from pydantic import BaseModel, Field

from ..core.errors import LangFnError, ToolExecutionError, ToolPolicyViolationError
from .base import Tool, ToolContext
from .policy import are_valid_headers, enforce_outbound_policy, resolve_secret

_MAX_RESPONSE_BYTES = 8 * 1024 * 1024
_MAX_ESCAPE_LAYERS = 8
# One limit for a whole response: a JSON body can hold a million short strings.
_MAX_DECODED_CHARACTERS = 64 * 1024 * 1024
_DECODE_CALL_OVERHEAD = 64
_REDACTED_CREDENTIAL = "[redacted]"
_ESCAPE_CHARACTER = re.compile(r"[%&\\]")
# A bounded match keeps the memory of the search small. The up to three continuation bytes
# at its end keep a UTF-8 character in one match.
_PERCENT_ESCAPES = re.compile(r"(?:%[0-9a-fA-F]{2}){1,1024}(?:%[89abAB][0-9a-fA-F]){0,3}")
_JSON_ESCAPE = re.compile(r'\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))')
_JSON_CONTROL_ESCAPES = str.maketrans("bfnrt", "\b\f\n\r\t")
# Python converts up to 640 decimal digits to an integer, whatever its configured limit is.
_LONG_HTML_REFERENCE = re.compile(r"&#[0-9]{641}")
# Codecs that take time in proportion to the text. The server names the codec, and punycode does not.
_TEXT_CODEC = re.compile(
    r"ascii|utf-8(-sig)?|utf-(16|32)(-[bl]e)?|iso8859-\d+|cp\d+|koi8-[ru]|mac-roman|tis-620"
    r"|big5(hkscs)?|gb2312|gbk|gb18030|euc_(jp|kr)|shift_jis|iso2022_(jp|kr)"
)


class ApiCallArgs(BaseModel):
    url: str = Field(..., description="The URL to call")
    method: str = Field("GET", description="The HTTP method")
    headers: dict[str, str] = Field(default_factory=dict, description="HTTP headers")
    body: Any = Field(None, description="Request body")
    auth_secret_ref: Optional[str] = Field(None, description="Optional secret ref for Authorization header")


def unquote(value: str) -> str:
    # Same result as urllib's unquote, which is slow for text that mixes "%" and other characters.
    return _PERCENT_ESCAPES.sub(
        lambda match: bytes.fromhex(match[0].replace("%", "")).decode("utf-8", "replace"), value
    )


def _unescape_json(value: str) -> str:
    return _JSON_ESCAPE.sub(
        lambda match: chr(int(match[1], 16)) if match[1] else match[2].translate(_JSON_CONTROL_ESCAPES),
        value,
    )


class _DecodeBudget:
    """Characters that may still be decoded and returned while one response is checked."""

    def __init__(self) -> None:
        self.remaining = _MAX_DECODED_CHARACTERS
        self.output = _MAX_RESPONSE_BYTES

    def spend(self, text: str) -> bool:
        self.remaining -= len(text) + _DECODE_CALL_OVERHEAD
        return self.remaining >= 0


def _may_hide_secret(text: str, secret: str, budget: _DecodeBudget) -> bool:
    """Search every order of the decoders. A search that reaches a limit counts as a match."""
    if not _ESCAPE_CHARACTER.search(text):
        return False

    # The order matters: a decoder can change a literal part of the credential,
    # such as a percent triplet, before another one has decoded the rest.
    seen = {text}
    layer = [text]
    for depth in range(_MAX_ESCAPE_LAYERS + 1):
        next_layer = []
        for candidate in layer:
            if _LONG_HTML_REFERENCE.search(candidate):
                return True
            for decode in (unquote, html.unescape, _unescape_json):
                if not budget.spend(candidate):
                    return True
                decoded = decode(candidate)
                if decoded in seen:
                    continue
                if secret in decoded or depth == _MAX_ESCAPE_LAYERS:
                    return True
                seen.add(decoded)
                if _ESCAPE_CHARACTER.search(decoded):
                    next_layer.append(decoded)
        if not next_layer:
            break
        layer = next_layer
    return False


def _redact_text(value: str, secret: str, budget: _DecodeBudget) -> str:
    marker = "" if secret in _REDACTED_CREDENTIAL else _REDACTED_CREDENTIAL
    matches = value.count(secret)
    length = len(value) + matches * (len(_REDACTED_CREDENTIAL) - len(secret))
    # A short credential is replaced by a longer text, which must not outgrow the response limit.
    if matches and length > budget.output:
        return marker
    budget.output -= length
    redacted = value.replace(secret, _REDACTED_CREDENTIAL)
    if secret in redacted:
        return ""
    if _may_hide_secret(redacted, secret, budget):
        return marker
    return redacted


def _redact_credential(value: Any, secret: str, budget: _DecodeBudget) -> Any:
    if isinstance(value, str):
        return _redact_text(value, secret, budget)
    if isinstance(value, dict):
        return {
            key: _redact_credential(item, secret, budget)
            for key, item in value.items()
            if _redact_text(key, secret, budget) == key
        }
    if isinstance(value, list):
        return [_redact_credential(item, secret, budget) for item in value]
    return _REDACTED_CREDENTIAL if json.dumps(value) == secret else value


async def execute_api_call(args: ApiCallArgs, context: ToolContext) -> Any:
    policy = context.policy
    enforce_outbound_policy(
        args.url,
        allow_private_network=policy.allow_private_network,
        allowed_hosts=policy.allowed_hosts,
        require_allowed_host=bool(args.auth_secret_ref),
    )

    if not are_valid_headers(args.headers.items()):
        raise ToolPolicyViolationError("A request header has a character that is not allowed")
    headers = httpx.Headers(args.headers)
    headers["Accept-Encoding"] = "identity"
    if args.auth_secret_ref:
        if "host" in headers:
            raise ToolPolicyViolationError("A request using a secret cannot override its Host header")
        secret = resolve_secret(args.auth_secret_ref, policy.secret_provider)
        if secret and "authorization" not in headers:
            return await _send_with_secret(args, headers, secret)
    return await _send(args, headers, None)


async def _send_with_secret(args: ApiCallArgs, headers: httpx.Headers, secret: str) -> Any:
    try:
        return await _send(args, headers, secret)
    except LangFnError:
        raise
    except (json.JSONDecodeError, UnicodeDecodeError):
        message = "Authenticated API response is not valid JSON"
    except Exception:  # noqa: BLE001
        message = "Authenticated API request failed"
    # Any other error can hold the Authorization header or the unchecked answer.
    # Raised outside the handler, the new error does not refer to the original one.
    raise ToolExecutionError(message)


async def _send(args: ApiCallArgs, headers: httpx.Headers, secret: Optional[str]) -> Any:
    if secret is not None:
        headers["Authorization"] = f"Bearer {secret}"
    request_kwargs: dict[str, Any] = {
        "method": args.method.upper(),
        "url": args.url,
        "headers": headers,
    }
    if isinstance(args.body, (dict, list)):
        request_kwargs["json"] = args.body
    elif args.body is not None:
        request_kwargs["content"] = args.body

    # Scope the cookie jar to one tool call. A redirect would need its own policy check.
    async with httpx.AsyncClient(timeout=30.0, follow_redirects=False) as client:
        async with client.stream(**request_kwargs) as resp:
            # These responses have no body, whatever their headers say.
            if (
                resp.request.method == "HEAD"
                or resp.is_informational
                or resp.status_code in (204, 304)
            ):
                return ""
            # HTTPX can expand an entire compressed chunk before yielding any decoded bytes.
            if resp.headers.get("content-encoding", "identity").strip().lower() != "identity":
                raise ToolPolicyViolationError("API response must use identity content encoding")
            body = bytearray()
            async for chunk in resp.aiter_bytes():
                if len(body) + len(chunk) > _MAX_RESPONSE_BYTES:
                    raise ToolPolicyViolationError("API response exceeds the byte limit")
                body.extend(chunk)

    if not body:
        return ""

    media_type = resp.headers.get("content-type", "").partition(";")[0].strip().lower()
    if media_type == "application/json" or media_type.endswith("+json"):
        result = json.loads(body)
    else:
        codec = codecs.lookup(resp.encoding or "utf-8").name
        result = body.decode(codec if _TEXT_CODEC.fullmatch(codec) else "utf-8", errors="replace")
    if secret is None:
        return result
    return _redact_credential(result, secret, _DecodeBudget())


def ApiCallTool() -> Tool[ApiCallArgs, Any]:
    return Tool(
        name="api_call",
        description="Make an HTTP API call to a remote service.",
        args_schema=ApiCallArgs,
        execute=execute_api_call,
    )
