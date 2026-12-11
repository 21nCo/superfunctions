"""Response headers for bytes a host serves itself through FileFn's proxy routes.

The stored content type is whatever the uploader declared, so only types a
browser cannot run script from are served inline; every other type is a
download labelled ``application/octet-stream``, and every response carries
``nosniff`` and a sandboxing Content-Security-Policy. A ProxyDownloadResponse
also carries ``Cache-Control: private, no-store``; build_download_headers itself
keeps exact parity with the TypeScript reference and does not add it.

This module follows the TypeScript server's ``download-headers.ts``
(``buildDownloadHeaders``) as its parity reference: the same inline list, media
type parser, aliases, filename encoding, length cap and policies.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, FrozenSet, Literal, Mapping, Optional, Tuple
from urllib.parse import quote

__all__ = [
    "INLINE_SAFE_CONTENT_TYPES",
    "MAX_CONTENT_DISPOSITION_LENGTH",
    "PROXY_DOWNLOAD_CACHE_CONTROL",
    "ProxyDownloadResponse",
    "build_download_headers",
    "build_proxy_download_response",
    "content_disposition",
    "is_inline_safe_content_type",
]

#: Content types served inline. None of them can run script in the page's
#: origin: raster images, PDF (rendered by the browser's own viewer), plain
#: text, and common audio and video. Everything else is an attachment.
INLINE_SAFE_CONTENT_TYPES: FrozenSet[str] = frozenset(
    {
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "image/avif",
        "image/bmp",
        "application/pdf",
        "text/plain",
        "audio/mpeg",
        "audio/mp4",
        "audio/aac",
        "audio/ogg",
        "audio/wav",
        "audio/webm",
        "audio/flac",
        "video/mp4",
        "video/webm",
        "video/ogg",
        "video/quicktime",
    }
)

#: Largest Content-Disposition value sent, so proxies with small header limits pass it.
MAX_CONTENT_DISPOSITION_LENGTH = 512

# Common aliases of inline-safe types, mapped to their registered names.
_MIME_ALIASES: Dict[str, str] = {
    "audio/mp3": "audio/mpeg",
    "audio/x-wav": "audio/wav",
    "audio/x-m4a": "audio/mp4",
    "image/jpg": "image/jpeg",
}

_TOKEN_CHARS = frozenset("!#$%&'*+.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-")
_LOWER_TOKEN = re.compile(r"[!#$%&'*+.^_`|~0-9a-z-]+")
_PRINTABLE_CHARSET = re.compile(r"[\x20-\x7e]{1,40}")
_EXTENSION = re.compile(r"\.[A-Za-z0-9]{1,10}\Z")

# The characters JavaScript's String.prototype.trim removes, so a value is
# trimmed exactly as the TypeScript reference trims it.
_JS_WHITESPACE = "\t\n\v\f\r                  　﻿"

# The PDF viewers in Chromium and Firefox refuse to render a document whose
# CSP includes `sandbox`, so PDF gets a CSP without it; the viewer runs the
# document outside the page's origin either way.
_SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"
_PDF_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'"

_OCTET_STREAM = "application/octet-stream"


def _is_token(value: str) -> bool:
    return bool(value) and all(char in _TOKEN_CHARS for char in value)


def _is_quoted_text(char: str) -> bool:
    code = ord(char)
    return code == 0x09 or 0x20 <= code <= 0x7E


def _parse_media_type(value: Any) -> Optional[Tuple[str, Dict[str, str]]]:
    """Parses one RFC 9110 media type into (essence, parameters), or None.

    ``type/subtype`` tokens, then ``; name=value`` parameters whose value is a
    token or a quoted-string (quoted text and quoted pairs limited to tab and
    visible ASCII). Anything else (a list, control characters, non-ASCII, stray
    text) returns None, so the caller treats it as unsafe.
    """
    if not isinstance(value, str):
        return None
    text = value.strip(_JS_WHITESPACE)
    length = len(text)
    slash = text.find("/")
    semicolon = text.find(";")
    type_end = length if semicolon == -1 else semicolon
    if slash <= 0 or slash > type_end:
        return None
    media_type = text[:slash]
    subtype_end = type_end
    while subtype_end > slash + 1 and text[subtype_end - 1] in " \t":
        subtype_end -= 1
    subtype = text[slash + 1 : subtype_end]
    if not _is_token(media_type) or not _is_token(subtype):
        return None

    parameters: Dict[str, str] = {}
    i = type_end
    while i < length:
        if text[i] != ";":
            return None
        i += 1
        while i < length and text[i] in " \t":
            i += 1
        # RFC 9110 allows empty parameter slots (`image/png;`, `a/b;;c=d`).
        if i >= length or text[i] == ";":
            continue
        name_start = i
        while i < length and text[i] in _TOKEN_CHARS:
            i += 1
        name = text[name_start:i].lower()
        if not name or i >= length or text[i] != "=":
            return None
        i += 1
        parsed_value = ""
        if i < length and text[i] == '"':
            i += 1
            closed = False
            while i < length:
                char = text[i]
                if char == '"':
                    closed = True
                    i += 1
                    break
                if char == "\\":
                    if i + 1 >= length or not _is_quoted_text(text[i + 1]):
                        return None
                    parsed_value += text[i + 1]
                    i += 2
                    continue
                if not _is_quoted_text(char):
                    return None
                parsed_value += char
                i += 1
            if not closed:
                return None
        else:
            value_start = i
            while i < length and text[i] in _TOKEN_CHARS:
                i += 1
            parsed_value = text[value_start:i]
            if not parsed_value:
                return None
        while i < length and text[i] in " \t":
            i += 1
        parameters.setdefault(name, parsed_value)

    essence = f"{media_type}/{subtype}".lower()
    return _MIME_ALIASES.get(essence, essence), parameters


def is_inline_safe_content_type(content_type: Any) -> bool:
    """Whether a stored content type may be served inline on the application origin."""
    parsed = _parse_media_type(content_type)
    return parsed is not None and parsed[0] in INLINE_SAFE_CONTENT_TYPES


def _safe_inline_type(content_type: str) -> str:
    """The header value for an inline-safe type: its essence, plus the charset
    of a text/plain type (needed to decode it), when the charset is printable."""
    parsed = _parse_media_type(content_type)
    if parsed is None:
        return _OCTET_STREAM
    essence, parameters = parsed
    if essence == "text/plain":
        charset = parameters.get("charset")
        if charset and _PRINTABLE_CHARSET.fullmatch(charset):
            # A token charset as is; any other printable label (e.g. iso_8859-2:1987) quoted.
            label = charset.lower()
            if _LOWER_TOKEN.fullmatch(label):
                return f"text/plain; charset={label}"
            escaped = label.replace("\\", "\\\\").replace('"', '\\"')
            return f'text/plain; charset="{escaped}"'
    return essence


def _well_formed(file_name: str) -> str:
    """Joins surrogate pairs and replaces lone surrogates with U+FFFD."""
    return file_name.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def _ascii_fallback_file_name(file_name: str) -> str:
    # Quoted-string form for old clients: printable ASCII only, no quotes or
    # backslashes. A character outside the BMP is two UTF-16 units in the
    # reference, so it becomes two underscores here too.
    parts = []
    for char in file_name:
        code = ord(char)
        if char in '"\\':
            parts.append("_")
        elif 0x20 <= code <= 0x7E:
            parts.append(char)
        else:
            parts.append("__" if code > 0xFFFF else "_")
    ascii_name = "".join(parts).strip(" ")
    return ascii_name or "download"


def _disposition_value(disposition: str, file_name: str) -> str:
    # encodeURIComponent, then ' ( ) * percent-encoded too (RFC 5987 attr-char).
    encoded = quote(file_name, safe="!~", encoding="utf-8")
    return f"{disposition}; filename=\"{_ascii_fallback_file_name(file_name)}\"; filename*=UTF-8''{encoded}"


def content_disposition(
    disposition: Literal["inline", "attachment"], file_name: Optional[str] = None
) -> str:
    """``Content-Disposition`` value: RFC 6266 with an RFC 5987 ``filename*``.

    A name whose header would exceed MAX_CONTENT_DISPOSITION_LENGTH is
    shortened at code-point boundaries, keeping a short extension.
    """
    if disposition not in ("inline", "attachment"):
        raise ValueError("disposition must be 'inline' or 'attachment'")
    if not file_name or not isinstance(file_name, str):
        return disposition
    name = _well_formed(file_name)
    value = _disposition_value(disposition, name)
    if len(value) <= MAX_CONTENT_DISPOSITION_LENGTH:
        return value
    match = _EXTENSION.search(name)
    extension = match.group(0) if match else ""
    # Every code point costs at least one character of the value, so a longer
    # stem than the budget never fits; then binary-search the longest stem that does.
    stem = name[: len(name) - len(extension)][:MAX_CONTENT_DISPOSITION_LENGTH]
    low, high = 0, len(stem)
    while low < high:
        mid = (low + high + 1) // 2
        if len(_disposition_value(disposition, stem[:mid] + extension)) <= MAX_CONTENT_DISPOSITION_LENGTH:
            low = mid
        else:
            high = mid - 1
    if low == 0:
        return _disposition_value(disposition, extension or "download")
    return _disposition_value(disposition, stem[:low] + extension)


def build_download_headers(
    content_type: Any, size: int, file_name: Optional[str] = None
) -> Dict[str, str]:
    """Headers for a proxied download: safe types inline, all others as an attachment.

    A safe type is sent as its normalised essence; any other as
    ``application/octet-stream``, so no response is labelled as script or
    markup a browser could load from this origin.
    """
    if isinstance(size, bool) or not isinstance(size, int) or size < 0:
        raise ValueError("size must be a non-negative integer")
    parsed = _parse_media_type(content_type)
    inline = parsed is not None and parsed[0] in INLINE_SAFE_CONTENT_TYPES
    return {
        "Content-Type": _safe_inline_type(content_type) if inline else _OCTET_STREAM,
        "Content-Length": str(size),
        "Content-Disposition": content_disposition("inline" if inline else "attachment", file_name),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": _PDF_CSP if inline and parsed is not None and parsed[0] == "application/pdf" else _SANDBOX_CSP,
    }


#: Cache-Control on every proxy download response. The bytes are served after an
#: authorization or share-link check, so no shared cache may store them and no
#: cache may replay them after access is revoked, a link expires or its download
#: limit is reached.
PROXY_DOWNLOAD_CACHE_CONTROL = "private, no-store"


@dataclass(frozen=True)
class ProxyDownloadResponse:
    """A framework-neutral proxy download: send ``status`` and ``headers``, then
    the bytes of ``stream`` as the body. Do not add or override Content-Type,
    Content-Disposition, Cache-Control or the protective headers.

    ``headers`` always carries ``Cache-Control: private, no-store``."""

    stream: Any
    headers: Dict[str, str] = field(default_factory=dict)
    status: int = 200

    def __post_init__(self) -> None:
        headers = {name: value for name, value in self.headers.items() if name.lower() != "cache-control"}
        headers["Cache-Control"] = PROXY_DOWNLOAD_CACHE_CONTROL
        object.__setattr__(self, "headers", headers)


def build_proxy_download_response(download: Mapping[str, Any]) -> ProxyDownloadResponse:
    """Wraps a download stream result (``stream``, ``contentType``, ``size`` and
    optionally ``fileName``) in a response with the safe download headers."""
    return ProxyDownloadResponse(
        stream=download["stream"],
        headers=build_download_headers(
            download.get("contentType"),
            download["size"],
            download.get("fileName"),
        ),
    )
