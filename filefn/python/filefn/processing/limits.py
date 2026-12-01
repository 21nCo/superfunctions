"""Bounds on the media input FileFn processors read and decode.

A rejection under these limits is deterministic: the same source fails the
same way on every attempt, so the processing service settles it as terminal
and never asks for a retry.
"""

import re
import warnings
import zlib
from typing import Any, Dict, List, Optional, Sequence, Tuple

# The processing source is read into memory whole; larger sources are refused
# while they are read. Matches the TypeScript service's `maxFileBytes` default.
DEFAULT_MAX_SOURCE_BYTES = 50 * 1024 * 1024
# Same ceiling as `MAX_INPUT_PIXELS` in @filefn/processing (sharp's
# `limitInputPixels`), checked from the image header before any decode.
MAX_INPUT_PIXELS = 100_000_000
# PDFs with more pages are refused before any rasterization is attempted.
DEFAULT_MAX_PDF_PAGES = 100

INPUT_TOO_LARGE_ERROR = "FILEFN_PROCESSING_INPUT_TOO_LARGE"

# The only Pillow loaders a processor may use, whatever the bytes look like:
# the formats behind the image processors' supported MIME types. Loaders such
# as ICO, which decode while opening, are never reached.
IMAGE_FORMATS: Tuple[str, ...] = ("PNG", "JPEG", "WEBP", "GIF", "TIFF")

# Object streams are inflated only to find the objects they hold; past this
# many inflated bytes the page count is unknown and no rasterization is tried.
_PDF_OBJECT_STREAM_BUDGET = 16 * 1024 * 1024
# Page counting reads object syntax token by token and skips stream bodies.
# Past this many tokens the count is unknown: well-formed documents keep their
# content in streams and stay far below it.
_PDF_TOKEN_BUDGET = 4_000_000
# Longest integer the counter reads as a number; a longer digit run is
# treated as an unknown value.
_PDF_MAX_INT_DIGITS = 18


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


def _webp_canvas_size(head: bytes) -> Optional[Tuple[int, int]]:
    # The canvas size from a WebP file header (VP8, VP8L or VP8X), read without
    # decoding. Every valid WebP file starts with one of these chunks.
    chunk = head[12:16]
    if chunk == b"VP8 " and len(head) >= 30 and head[23:26] == b"\x9d\x01\x2a":
        return (
            int.from_bytes(head[26:28], "little") & 0x3FFF,
            int.from_bytes(head[28:30], "little") & 0x3FFF,
        )
    if chunk == b"VP8X" and len(head) >= 30:
        return int.from_bytes(head[24:27], "little") + 1, int.from_bytes(head[27:30], "little") + 1
    if chunk == b"VP8L" and len(head) >= 25 and head[20] == 0x2F:
        bits = int.from_bytes(head[21:25], "little")
        return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    return None


def _check_webp_header(source: Any, maximum: int) -> None:
    # Pillow's WebP loader allocates its canvas while opening, with only its own
    # (higher) bomb threshold, so the FileFn ceiling is applied first.
    start = source.tell()
    head = source.read(30)
    source.seek(start)
    if head[:4] != b"RIFF" or head[8:12] != b"WEBP":
        return
    size = _webp_canvas_size(head)
    if size is None:
        raise ValueError("unreadable WebP header")
    ensure_pixels_within(size, maximum)


def open_image_within_limits(
    source: Any,
    maximum: int = MAX_INPUT_PIXELS,
    formats: Sequence[str] = IMAGE_FORMATS,
) -> Any:
    """Opens an image lazily (header only) and refuses one over the pixel ceiling.

    `source` is a seekable binary file. Only the loaders in `formats` are
    tried. Pillow's own decompression-bomb refusal is reported as the same
    limit, and its bomb warning never decides the outcome (even where warnings
    are errors), so an oversized image is never treated as a decoder failure.
    """
    from PIL import Image

    if "WEBP" in formats:
        _check_webp_header(source, maximum)
    try:
        with warnings.catch_warnings():
            # The FileFn ceiling below decides; Pillow's lower warning threshold
            # must not turn a within-limit image into a failure.
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            image = Image.open(source, formats=list(formats))
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise ProcessingLimitError("pixels", maximum) from exc
    try:
        ensure_pixels_within(image.size, maximum)
    except ProcessingLimitError:
        image.close()
        raise
    return image


# --- PDF page counting ----------------------------------------------------------
#
# A single forward pass over PDF object syntax. Every pattern below is anchored
# at the current position and made of single character-class runs, so each byte
# is examined a bounded number of times: the work is linear in the input, and
# the token budget caps it further.

_REGULAR = rb"[^\x00\t\n\f\r ()<>\[\]{}/%]"
_TOKEN = re.compile(
    rb"[\x00\t\n\f\r ]+"  # whitespace
    rb"|%[^\r\n]*"  # comment
    rb"|(/" + _REGULAR + rb"*)"  # 1: name
    rb"|(<<|>>|\[|\]|\()"  # 2: delimiter (a literal string starts at "(")
    rb"|<[^>]*>?"  # hex string
    rb"|(" + _REGULAR + rb"+)"  # 3: number or keyword
    rb"|[\s\S]"  # stray delimiter
)
_STRING_SPECIAL = re.compile(rb"[()\\]")
_NAME_ESCAPE = re.compile(rb"#([0-9A-Fa-f]{2})")
_END_STREAM = b"endstream"


class _Name(bytes):
    """A PDF name, with #-escapes decoded."""


class _Ref(int):
    """An indirect reference's object number."""


class _Indeterminate(Exception):
    """The page count cannot be known from this document."""


class _PdfObject:
    __slots__ = ("type", "count", "kids", "pages")

    def __init__(self, entries: Optional[Dict[bytes, Any]]):
        entries = entries or {}
        kind = entries.get(b"Type")
        self.type = bytes(kind) if isinstance(kind, _Name) else None
        count = entries.get(b"Count")
        self.count = count if type(count) is int else None
        kids = entries.get(b"Kids")
        self.kids: Optional[List[int]] = None
        if isinstance(kids, list) and all(isinstance(kid, _Ref) for kid in kids):
            self.kids = [int(kid) for kid in kids]
        pages = entries.get(b"Pages")
        self.pages = int(pages) if isinstance(pages, _Ref) else None


def _name(token: bytes) -> _Name:
    raw = token[1:]
    if b"#" in raw:
        raw = _NAME_ESCAPE.sub(lambda match: bytes.fromhex(match.group(1).decode("ascii")), raw)
    return _Name(raw)


def _entries(items: List[Any]) -> Dict[bytes, Any]:
    entries: Dict[bytes, Any] = {}
    for index in range(0, len(items) - 1, 2):
        key = items[index]
        if isinstance(key, _Name):
            entries[bytes(key)] = items[index + 1]
    return entries


class _PdfScan:
    """Collects the latest revision of each object and the document root."""

    def __init__(self) -> None:
        self.objects: Dict[int, _PdfObject] = {}
        self.root: Optional[int] = None
        self.tokens = _PDF_TOKEN_BUDGET
        self.inflate_budget = _PDF_OBJECT_STREAM_BUDGET

    def spend(self) -> None:
        self.tokens -= 1
        if self.tokens < 0:
            raise _Indeterminate()

    def parse(self, buf: bytes, start: int, end: int, inner_number: Optional[int] = None) -> None:
        """Parses objects in buf[start:end]; inner_number names a compressed object."""
        # Open containers: [is_dict, items or None]. Items are kept only for the
        # two outer levels, which hold an object's dictionary and its arrays.
        stack: List[List[Any]] = []
        recent: List[Any] = [None, None]
        number = inner_number
        value: Optional[Dict[bytes, Any]] = None
        pos = start

        def push(item: Any) -> None:
            recent[0], recent[1] = recent[1], item
            if stack and stack[-1][1] is not None:
                stack[-1][1].append(item)

        def finish() -> None:
            if number is not None:
                self.objects[number] = _PdfObject(value)

        while pos < end:
            self.spend()
            match = _TOKEN.match(buf, pos, end)
            if match is None:  # unreachable: the last alternative takes any byte
                raise _Indeterminate()
            pos = match.end()
            name, delimiter, word = match.group(1, 2, 3)
            if name is not None:
                push(_name(name))
            elif delimiter == b"(":
                pos = self._skip_string(buf, pos, end)
                push(None)
            elif delimiter in (b"<<", b"["):
                stack.append([delimiter == b"<<", [] if len(stack) < 2 else None])
            elif delimiter in (b">>", b"]"):
                if not stack or stack[-1][0] != (delimiter == b">>"):
                    continue
                is_dict, items = stack.pop()
                closed: Any = None
                if items is not None:
                    closed = _entries(items) if is_dict else items
                push(closed)
                if not stack and is_dict:
                    value = closed
                    root = closed.get(b"Root") if closed is not None else None
                    if isinstance(root, _Ref):
                        self.root = int(root)
            elif word is not None:
                if word.isdigit():
                    push(int(word) if len(word) <= _PDF_MAX_INT_DIGITS else None)
                elif word == b"R":
                    items = stack[-1][1] if stack else None
                    if items is not None and len(items) >= 2 and type(items[-1]) is int and type(items[-2]) is int:
                        reference = _Ref(items[-2])
                        del items[-2:]
                        push(reference)
                    else:
                        push(None)
                elif word == b"obj" and inner_number is None:
                    if type(recent[0]) is int and type(recent[1]) is int:
                        finish()
                        number, value, stack = recent[0], None, []
                    recent[0] = recent[1] = None
                elif word == b"endobj" and inner_number is None:
                    finish()
                    number, value, stack = None, None, []
                elif word == b"stream" and inner_number is None:
                    pos = self._stream(buf, pos, end, value)
                    stack = []
                else:
                    push(None)
            elif buf[match.start()] not in b"\x00\t\n\f\r %":
                push(None)  # a hex string or a stray delimiter; whitespace and comments are skipped
        finish()

    def _skip_string(self, buf: bytes, pos: int, end: int) -> int:
        depth = 1
        while depth:
            self.spend()
            special = _STRING_SPECIAL.search(buf, pos, end)
            if special is None:
                return end
            pos = special.end()
            char = buf[special.start()]
            if char == 0x5C:  # backslash: the next byte is escaped
                pos += 1
            elif char == 0x28:
                depth += 1
            else:
                depth -= 1
        return min(pos, end)

    def _stream(self, buf: bytes, pos: int, end: int, dictionary: Optional[Dict[bytes, Any]]) -> int:
        # Skips a stream body, reading it only when it is an object stream.
        if buf.startswith(b"\r\n", pos):
            pos += 2
        elif buf.startswith(b"\n", pos) or buf.startswith(b"\r", pos):
            pos += 1
        dictionary = dictionary or {}
        length = dictionary.get(b"Length")
        stop = -1
        if type(length) is int and pos + length <= end:
            after = pos + length
            gap = after
            while gap < end and gap - after < 4 and buf[gap] in b"\r\n \t":
                gap += 1
            if buf.startswith(_END_STREAM, gap):
                stop = after
        if stop < 0:
            found = buf.find(_END_STREAM, pos, end)
            stop = found if found >= 0 else end
        kind = dictionary.get(b"Type")
        if isinstance(kind, _Name) and bytes(kind) == b"ObjStm":
            self._object_stream(buf[pos:stop], dictionary)
        return min(stop + len(_END_STREAM), end)

    def _object_stream(self, raw: bytes, dictionary: Dict[bytes, Any]) -> None:
        first = dictionary.get(b"First")
        if type(first) is not int:
            raise _Indeterminate()
        filters = dictionary.get(b"Filter")
        if isinstance(filters, list) and len(filters) == 1:
            filters = filters[0]
        if b"DecodeParms" in dictionary:
            raise _Indeterminate()
        if filters is None:
            content = raw
        elif isinstance(filters, _Name) and bytes(filters) == b"FlateDecode":
            # Never inflate without a positive output cap: a zero cap means
            # "unlimited" to zlib, and a negative one raises.
            if self.inflate_budget <= 0:
                raise _Indeterminate()
            try:
                content = zlib.decompressobj().decompress(raw, self.inflate_budget + 1)
            except (zlib.error, ValueError):
                raise _Indeterminate() from None
            if len(content) > self.inflate_budget:
                raise _Indeterminate()
            self.inflate_budget -= len(content)
        else:
            raise _Indeterminate()
        if first > len(content):
            raise _Indeterminate()
        header = content[:first].split()
        if len(header) % 2:
            raise _Indeterminate()
        entries: List[Tuple[int, int]] = []
        for index in range(0, len(header), 2):
            self.spend()
            number_token, offset_token = header[index], header[index + 1]
            if not (number_token.isdigit() and offset_token.isdigit()):
                raise _Indeterminate()
            if max(len(number_token), len(offset_token)) > _PDF_MAX_INT_DIGITS:
                raise _Indeterminate()
            entries.append((int(number_token), int(offset_token)))
        # Each object runs to the next one's offset, whatever order the header lists them in.
        entries.sort(key=lambda entry: entry[1])
        body = len(content) - first
        for index, (number, offset) in enumerate(entries):
            stop = entries[index + 1][1] if index + 1 < len(entries) else body
            if offset > body:
                raise _Indeterminate()
            self.parse(content, first + offset, first + min(stop, body), inner_number=number)

    def page_count(self) -> int:
        catalog = self.objects.get(self.root) if self.root is not None else None
        if catalog is None or catalog.type != b"Catalog":
            catalogs = [obj for obj in self.objects.values() if obj.type == b"Catalog"]
            if len(catalogs) != 1:
                raise _Indeterminate()
            catalog = catalogs[0]
        if catalog.pages is None:
            raise _Indeterminate()
        top = self.objects.get(catalog.pages)
        if top is None or top.type != b"Pages":
            raise _Indeterminate()
        pending = [catalog.pages]
        seen = set()
        leaves = 0
        while pending:
            number = pending.pop()
            if number in seen:  # a cycle or a shared node: not a tree
                raise _Indeterminate()
            seen.add(number)
            node = self.objects.get(number)
            if node is None:
                raise _Indeterminate()
            if node.type == b"Page":
                leaves += 1
            elif node.type == b"Pages" and node.kids is not None:
                pending.extend(node.kids)
            else:
                raise _Indeterminate()
        # An understated /Count cannot hide pages, nor can an overstated one be ignored.
        return max(leaves, top.count or 0)


def count_pdf_pages(data: bytes) -> Optional[int]:
    """Counts a PDF's pages without rendering it, or returns None when unsure.

    The count comes from the active page tree: the catalog the trailer names,
    the latest revision of each object (including objects inside Flate object
    streams) and the larger of the tree's leaves and its declared `/Count`.
    Strings, comments and stream bodies are skipped, and escaped names are
    decoded. The work is bounded and linear in the input, and this never
    raises: None means the count is unknown and the caller must not rasterize.
    """
    scan = _PdfScan()
    try:
        scan.parse(data, 0, len(data))
        return scan.page_count()
    except Exception:  # _Indeterminate, or anything a malformed document provokes
        return None
