"""Redaction of secret spans in scanned text."""

import re
from typing import Iterable, List, Optional, Tuple

REDACTED = "[redacted]"

Span = Tuple[int, int]

# A PEM or PGP-armored private-key block from its BEGIN header through the
# END footer with the same label. A block with no matching footer runs to the
# end of the content, so a truncated key never leaks.
PRIVATE_KEY_BLOCK = re.compile(
    r"-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|\Z)"
)


def private_key_spans(content: str) -> List[Span]:
    """Return the span of every private-key block in content."""
    return [(m.start(), m.end()) for m in PRIVATE_KEY_BLOCK.finditer(content)]


def occurrence_spans(content: str, value: str, start: int = 0, end: Optional[int] = None) -> List[Span]:
    """Return the span of every occurrence of value within content[start:end]."""
    spans: List[Span] = []
    if not value:
        return spans
    stop = len(content) if end is None else end
    index = content.find(value, start, stop)
    while index != -1:
        spans.append((index, index + len(value)))
        index = content.find(value, index + 1, stop)
    return spans


def token_spans(content: str, value: str, start: int = 0, end: Optional[int] = None) -> List[Span]:
    """Return the span of every whole-token occurrence of value within content[start:end].

    An occurrence counts only when no letter or digit touches it on either
    side, so a short value such as "x" or "1234" is not cut out of unrelated
    words or numbers.
    """
    spans: List[Span] = []
    if not value:
        return spans
    stop = len(content) if end is None else end
    pattern = re.compile(r"(?<![A-Za-z0-9])" + re.escape(value) + r"(?![A-Za-z0-9])")
    match = pattern.search(content, start)
    while match is not None and match.start() < stop:
        if match.end() <= stop:
            spans.append(match.span())
        match = pattern.search(content, match.start() + 1)
    return spans


def merge_spans(spans: Iterable[Span]) -> List[Span]:
    """Merge overlapping or touching spans."""
    merged: List[List[int]] = []
    for start, end in sorted(spans):
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    return [(start, end) for start, end in merged]


def redact_spans(content: str, spans: Iterable[Span]) -> str:
    """Replace each span with a redaction marker per line it covers.

    Keeping the line count means line numbers computed against the original
    content still point at the same lines of the redacted copy. A line the
    span covers no text of (a span that starts or ends at a line break) gets
    no marker.
    """
    output: List[str] = []
    cursor = 0
    for start, end in merge_spans(spans):
        output.append(content[cursor:start])
        segments = content[start:end].split("\n")
        output.append("\n".join(REDACTED if segment else "" for segment in segments))
        cursor = end
    output.append(content[cursor:])
    return "".join(output)
