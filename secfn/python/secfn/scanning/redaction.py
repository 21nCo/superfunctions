"""Redaction of secret spans in scanned text."""

import re
from array import array
from typing import Collection, Dict, Iterable, List, Mapping, Optional, Tuple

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


def occurrence_spans(
    content: str,
    values: Iterable[str],
    ranges: Iterable[Span],
    endings: Optional[Mapping[str, Collection[int]]] = None,
) -> List[Span]:
    """Return merged spans covering every occurrence of any value inside the sorted ranges.

    Each text in endings stands for several values: its last n characters, for
    every length n listed with it.

    All values are searched in one pass (Aho-Corasick), so the work grows with
    the text plus the total length of the values, not with their product. Both
    are read from right to left, so a text and its endings share one path.
    """
    # A trie of the values; node 0 is the root. A node's child is usually the
    # node created right after it, so `following` holds that child's character
    # and only the other children need a dict. This keeps large tries small.
    following: List[str] = [""]
    branches: Dict[int, Dict[str, int]] = {}
    # Length of the longest value whose path ends at each node, 0 when none does.
    longest = array("i", [0])

    def child(node: int, char: str) -> int:
        if following[node] == char:
            return node + 1
        others = branches.get(node)
        return others.get(char, 0) if others else 0

    def add(value: str, lengths: Collection[int]) -> None:
        node = 0
        for depth, char in enumerate(reversed(value), 1):
            target = child(node, char)
            if not target:
                target = len(following)
                following.append("")
                longest.append(0)
                if target == node + 1:
                    following[node] = char
                else:
                    branches.setdefault(node, {})[char] = target
            node = target
            if depth in lengths:
                longest[node] = depth

    for value in values:
        add(value, (len(value),))
    for value, lengths in (endings or {}).items():
        add(value, lengths)

    # Where to continue when a node has no child for the next character: the
    # node of its longest proper suffix that is also in the trie.
    fallback = array("i", [0]) * len(following)

    def advance(node: int, char: str) -> int:
        target = child(node, char)
        while node and not target:
            node = fallback[node]
            target = child(node, char)
        return target

    # Breadth first, because a fallback is always a shallower node.
    level = [0]
    while level:
        deeper: List[int] = []
        for node in level:
            children = list(branches.get(node, {}).items())
            if following[node]:
                children.append((following[node], node + 1))
            for char, target in children:
                fallback[target] = advance(fallback[node], char) if node else 0
                longest[target] = longest[target] or longest[fallback[target]]
                deeper.append(target)
        level = deeper

    spans: List[Span] = []
    for range_start, range_end in reversed(list(ranges)):
        node = 0
        start = range_end
        for char in reversed(content[range_start:range_end]):
            start -= 1
            node = advance(node, char)
            if longest[node]:
                end = start + longest[node]
                # Merge as we go: overlapping values would otherwise add a
                # span per character.
                while spans and end >= spans[-1][0]:
                    end = max(end, spans.pop()[1])
                spans.append((start, end))
    spans.reverse()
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
