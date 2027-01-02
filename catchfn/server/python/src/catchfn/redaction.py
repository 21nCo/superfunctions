"""Report redaction, with the same rules as the TypeScript server."""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote_plus, unquote, unquote_plus, urlsplit, urlunsplit

_MAX_DEPTH = 100
_SENSITIVE = re.compile(
    r"password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth|credit[_-]?card"
    r"|card[_-]?number|cvv|ssn|social[_-]?security",
    re.IGNORECASE,
)
# ASCII word boundaries and digits, as in JavaScript.
_CARD = re.compile(r"(?<![0-9A-Za-z_])[0-9]{4}(?:[\s-]?[0-9]{4}){3}(?![0-9A-Za-z_])")
# The names `redactUrl` in the TypeScript package matches exactly, besides the patterns.
_SENSITIVE_PARAMS = {
    "token",
    "key",
    "secret",
    "password",
    "api_key",
    "access_token",
    "auth",
}
_SENSITIVE_HEADERS = {
    "authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-access-token",
}
_HEADER_FIELDS = ("requestHeaders", "responseHeaders")
_C0_AND_SPACE = "".join(chr(code) for code in range(0x21))
_SENSITIVE_FRAGMENT = re.compile(r"token|secret|password|api[_-]?key", re.IGNORECASE)


def _is_sensitive_param(name: str) -> bool:
    return name.lower() in _SENSITIVE_PARAMS or bool(_SENSITIVE.search(name))


def _redact_url(value: str) -> str:
    """Redact credentials, sensitive query values and fragments.

    Absolute, protocol-relative and relative URLs are handled alike. A URL with
    nothing to redact is returned unchanged, so both servers store it identically.
    """
    try:
        # Browsers trim leading and trailing C0 controls and spaces, then drop ASCII
        # tabs and newlines anywhere in the URL, before parsing.
        stripped = re.sub(r"[\t\n\r]", "", value.strip(_C0_AND_SPACE))
        parsed = urlsplit(stripped)
        # Browsers read the authority of "https:///user@host", "https:\\user@host"
        # and "///user@host" after any run of slashes or backslashes, and end it at a
        # backslash; urlsplit does neither. They read ws:, wss: and ftp: the same way.
        # Userinfo in such an ambiguous authority is not safe to echo.
        lead = re.match(r"^(?:(https?|wss?|ftp):)?([/\\]*)", stripped, re.IGNORECASE)
        authority = None
        if lead and (lead.group(1) or len(lead.group(2)) >= 2):
            authority = re.split(r"[/\\?#]", stripped[lead.end() :], maxsplit=1)[0]
            if lead.group(2) != "//" and "@" in authority:
                return "[REDACTED_URL]"
        changed = False
        netloc = parsed.netloc
        # Userinfo exists only where the browser sees it: "https://host\\@x/" has none,
        # and in "https://u@host\\p@x/" it ends before the browser's host, not at the last @.
        if authority is not None and netloc.startswith(authority):
            if "@" in authority:
                netloc = authority.rsplit("@", 1)[1] + netloc[len(authority) :]
                changed = True
        elif "@" in netloc:
            netloc = netloc.rsplit("@", 1)[1]
            changed = True
        query = parsed.query
        pairs = [
            (unquote_plus(name), unquote_plus(item))
            for name, _, item in (part.partition("=") for part in query.split("&"))
        ]
        if any(_is_sensitive_param(name) for name, _ in pairs):
            query = "&".join(
                f"{quote_plus(name)}="
                + quote_plus("[REDACTED]" if _is_sensitive_param(name) else item)
                for name, item in pairs
            )
            changed = True
        fragment = parsed.fragment
        try:
            decoded = unquote(fragment, errors="strict")
        except UnicodeDecodeError:
            decoded = None
        if fragment and (decoded is None or _SENSITIVE_FRAGMENT.search(decoded)):
            fragment = "[REDACTED]"
            changed = True
        if not changed:
            return value
        return urlunsplit((parsed.scheme, netloc, parsed.path, query, fragment))
    except ValueError:
        return "[REDACTED_URL]"


def _redact(value: Any, key: str = "", depth: int = 0) -> Any:
    if depth > _MAX_DEPTH:
        raise ValueError("Bug report is nested too deeply")
    if isinstance(value, dict):
        headers = _SENSITIVE_HEADERS if key in _HEADER_FIELDS else ()
        return {
            name: "[REDACTED]"
            if _SENSITIVE.search(name) or name.lower() in headers
            else _redact(item, name, depth + 1)
            for name, item in value.items()
        }
    if isinstance(value, list):
        return [_redact(item, key, depth + 1) for item in value]
    if isinstance(value, str):
        if re.search(r"url|href|referr?er", key, re.IGNORECASE):
            value = _redact_url(value)
        return _CARD.sub("XXXX-XXXX-XXXX-XXXX", value)
    return value


def _redact_report(report: dict[str, Any]) -> dict[str, Any]:
    """Redact a report. Only its own top-level attachments keep `url` and `dataUrl`:
    a presigned URL is a capability that redaction would break."""
    result: dict[str, Any] = _redact(report)
    for source, entry in zip(
        report.get("attachments") or [], result.get("attachments") or []
    ):
        entry.update(
            {name: source[name] for name in ("url", "dataUrl") if name in source}
        )
    return result


def redact_id(value: str) -> str:
    """One id policy: what is stored, looked up and returned is the redacted id."""
    return _CARD.sub("XXXX-XXXX-XXXX-XXXX", value)
