"""Bounds on the media input FileFn processors read and decode.

A rejection under these limits is deterministic: the same source fails the
same way on every attempt, so the processing service settles it as terminal
and never asks for a retry.
"""

import re
import zlib
from typing import Any, List, Optional, Set, Tuple

# The processing source is read into memory whole; larger sources are refused
# while they are read. Matches the TypeScript service's `maxFileBytes` default.
DEFAULT_MAX_SOURCE_BYTES = 50 * 1024 * 1024
# Same ceiling as `MAX_INPUT_PIXELS` in @filefn/processing (sharp's
# `limitInputPixels`), checked from the image header before any decode.
MAX_INPUT_PIXELS = 100_000_000
# PDFs with more pages are refused before any rasterization is attempted.
DEFAULT_MAX_PDF_PAGES = 100

INPUT_TOO_LARGE_ERROR = "FILEFN_PROCESSING_INPUT_TOO_LARGE"

# Object streams are inflated only to find page objects they hide; past this
# many inflated bytes the page count is unknown and no rasterization is tried.
_PDF_OBJECT_STREAM_BUDGET = 16 * 1024 * 1024


class ProcessingLimitError(Exception):
    """A processing input over a configured limit (bytes, pixels or pages)."""

    code = INPUT_TOO_LARGE_ERROR

    def __init__(self, limit: str, maximum: int, actual: Optional[int] = None):
        self.limit = limit
        self.maximum = maximum
        self.actual = actual
        detail = f"{actual} > {maximum}" if actual is not None else f"over {maximum}"
        super().__init__(f"{INPUT_TOO_LARGE_ERROR}: processing input exceeds the {limit} limit ({detail})")


def ensure_pixels_within(size: Tuple[int, int], maximum: int = MAX_INPUT_PIXELS) -> None:
    """Refuses an image whose header declares more than `maximum` pixels."""
    width, height = size
    pixels = int(width) * int(height)
    if pixels > maximum:
        raise ProcessingLimitError("pixels", maximum, pixels)


def open_image_within_limits(source: Any, maximum: int = MAX_INPUT_PIXELS) -> Any:
    """Opens an image lazily (header only) and refuses one over the pixel ceiling.

    Pillow's own decompression-bomb refusal is reported as the same limit, so
    an oversized image is never treated as a decoder failure.
    """
    from PIL import Image

    try:
        image = Image.open(source)
    except Image.DecompressionBombError as exc:
        raise ProcessingLimitError("pixels", maximum) from exc
    try:
        ensure_pixels_within(image.size, maximum)
    except ProcessingLimitError:
        image.close()
        raise
    return image


_OBJECT_HEADER = re.compile(rb"(\d+)\s+(\d+)\s+obj\b")
_PAGE_TYPE = re.compile(rb"/Type\s*/Page(?![A-Za-z0-9#])")
_PAGES_TYPE = re.compile(rb"/Type\s*/Pages(?![A-Za-z0-9#])")
_COUNT = re.compile(rb"/Count\s+(\d+)")
_OBJECT_STREAM_TYPE = re.compile(rb"/Type\s*/ObjStm(?![A-Za-z0-9#])")
_FIRST = re.compile(rb"/First\s+(\d+)")
_STREAM_START = re.compile(rb"stream\r?\n")


class _PageTally:
    def __init__(self) -> None:
        self.pages: Set[bytes] = set()
        self.declared = 0
        self.found_tree = False

    def add(self, key: bytes, body: bytes) -> None:
        if _PAGES_TYPE.search(body):
            self.found_tree = True
            for match in _COUNT.finditer(body):
                self.declared = max(self.declared, int(match.group(1)))
        elif _PAGE_TYPE.search(body):
            self.found_tree = True
            self.pages.add(key)

    def count(self) -> int:
        return max(self.declared, len(self.pages))


def count_pdf_pages(data: bytes) -> Optional[int]:
    """Counts a PDF's pages without rendering it, or returns None when unsure.

    The count is the larger of the page tree's declared `/Count` and the number
    of distinct page objects, including those inside Flate object streams, so
    a document cannot pass by understating one of them. None means no page
    tree was found or an object stream could not be read, and the caller must
    not rasterize.
    """
    tally = _PageTally()
    budget = [_PDF_OBJECT_STREAM_BUDGET]
    unreadable = False
    for number, body in _objects(data):
        tally.add(number, body)
        if _OBJECT_STREAM_TYPE.search(body):
            contained = _object_stream_objects(body, budget)
            if contained is None:
                unreadable = True
                continue
            for inner_number, inner_body in contained:
                tally.add(inner_number, inner_body)
    if unreadable or not tally.found_tree:
        return None
    return tally.count()


def _objects(data: bytes) -> List[Tuple[bytes, bytes]]:
    objects: List[Tuple[bytes, bytes]] = []
    position = 0
    while True:
        header = _OBJECT_HEADER.search(data, position)
        if header is None:
            return objects
        end = data.find(b"endobj", header.end())
        if end < 0:
            end = len(data)
        objects.append((header.group(1), data[header.end():end]))
        position = end


def _object_stream_objects(body: bytes, budget: List[int]) -> Optional[List[Tuple[bytes, bytes]]]:
    start = _STREAM_START.search(body)
    first = _FIRST.search(body)
    if start is None or first is None:
        return None
    dictionary = body[: start.start()]
    filters = re.findall(rb"/(\w+Decode)\b", dictionary)
    if filters not in ([b"FlateDecode"], []) or b"/DecodeParms" in dictionary:
        return None
    raw = body[start.end():]
    stream_end = raw.rfind(b"endstream")
    if stream_end >= 0:
        raw = raw[:stream_end]
    if filters:
        inflater = zlib.decompressobj()
        try:
            content = inflater.decompress(raw, budget[0] + 1)
        except zlib.error:
            return None
        if len(content) > budget[0]:
            return None
    else:
        content = raw
    budget[0] -= len(content)
    offset_base = int(first.group(1))
    header = content[:offset_base].split()
    if len(header) % 2:
        return None
    try:
        entries = [(header[i], int(header[i + 1])) for i in range(0, len(header), 2)]
    except ValueError:
        return None
    if any(offset < 0 for _, offset in entries):
        return None
    # Each object runs to the next one's offset, whatever order the header lists them in.
    entries.sort(key=lambda entry: entry[1])
    objects: List[Tuple[bytes, bytes]] = []
    for index, (number, offset) in enumerate(entries):
        end = entries[index + 1][1] if index + 1 < len(entries) else len(content) - offset_base
        objects.append((number, content[offset_base + offset: offset_base + end]))
    return objects
