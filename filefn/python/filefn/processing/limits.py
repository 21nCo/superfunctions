"""Bounds on the media input FileFn processors read and decode.

A rejection under these limits is deterministic: the same source fails the
same way on every attempt, so the processing service settles it as terminal
and never asks for a retry.
"""

import re
import threading
import warnings
import zlib
from array import array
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
# The only loader a PDF preview may use: a PDF opener the host registered with
# Pillow under this format ID. Never the image loaders above.
PDF_FORMATS: Tuple[str, ...] = ("PDF",)

# Object streams are read only to find the objects they hold. A PDF whose
# object streams hold more than this many bytes (inflated or stored) is refused
# as over a limit, before anything is rasterized.
_PDF_OBJECT_STREAM_BUDGET = 16 * 1024 * 1024
# Page counting reads object syntax token by token and skips stream bodies. A
# PDF that needs more tokens is refused as over a limit: well-formed documents
# keep their content in streams and stay far below it.
_PDF_TOKEN_BUDGET = 4_000_000
# Longest integer the counter reads as a number; a longer digit run is
# treated as an unknown value.
_PDF_MAX_INT_DIGITS = 18
# Most GIF blocks and data sub-blocks read to find the first frame's size
# before the file is treated as unreadable.
_GIF_MAX_BLOCKS = 1_000_000
# Serializes the temporary change to Pillow's process-wide bomb threshold.
_PIXEL_LIMIT_LOCK = threading.Lock()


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


def _gif_data(source: Any) -> Optional[bytes]:
    # One GIF data sub-block, read as Pillow's GifImageFile.data() reads it.
    size = source.read(1)
    if size and size[0]:
        return bytes(source.read(size[0]))
    return None


def _gif_canvas_size(source: Any) -> Tuple[int, int]:
    # The canvas a GIF's first frame needs: the logical screen, grown to the
    # first image descriptor's extent. Read without decoding, consuming blocks
    # exactly as Pillow 13's GifImageFile._seek does for the first frame.
    screen = source.read(13)
    if len(screen) < 13:
        raise ValueError("unreadable GIF header")
    width, height = int.from_bytes(screen[6:8], "little"), int.from_bytes(screen[8:10], "little")
    if screen[10] & 0x80:  # a global color table
        source.seek(3 << ((screen[10] & 7) + 1), 1)
    reads = 0

    def data() -> Optional[bytes]:
        nonlocal reads
        reads += 1
        if reads > _GIF_MAX_BLOCKS:
            raise ValueError("unreadable GIF header")
        return _gif_data(source)

    while True:
        introducer = source.read(1)
        if introducer in (b"", b"\x3b"):  # the end of the data, or the trailer
            return width, height
        if introducer == b"\x2c":  # the first image descriptor
            descriptor = source.read(9)
            if len(descriptor) < 9:
                raise ValueError("unreadable GIF image descriptor")
            left, top, frame_width, frame_height = (
                int.from_bytes(descriptor[index : index + 2], "little") for index in range(0, 8, 2)
            )
            return max(width, left + frame_width), max(height, top + frame_height)
        if introducer != b"\x21":  # any other byte is skipped, as Pillow skips it
            reads += 1
            if reads > _GIF_MAX_BLOCKS:
                raise ValueError("unreadable GIF header")
            continue
        label = source.read(1)
        if not label:
            raise ValueError("unreadable GIF extension")
        block = data()
        if label == b"\xfe":  # a comment: its sub-blocks, up to an empty one
            while block:
                block = data()
            continue
        if label == b"\xff" and block is not None and block.startswith(b"NETSCAPE2.0"):
            data()  # the loop sub-block, read even when it is empty
        # Every other extension: further sub-blocks up to an empty one, even
        # after an empty first sub-block, as Pillow reads them.
        while data():
            pass


def _check_gif_header(source: Any, maximum: int) -> None:
    # Pillow's GIF loader allocates the first frame's disposal canvas while
    # opening, so the FileFn ceiling is applied to that canvas first.
    start = source.tell()
    try:
        if source.read(6) not in (b"GIF87a", b"GIF89a"):
            return
        source.seek(start)
        size = _gif_canvas_size(source)
    finally:
        source.seek(start)
    ensure_pixels_within(size, maximum)


def open_image_within_limits(
    source: Any,
    maximum: int = MAX_INPUT_PIXELS,
    formats: Sequence[str] = IMAGE_FORMATS,
) -> Any:
    """Opens an image lazily (header only) and refuses one over the pixel ceiling.

    `source` is a seekable binary file. Only the loaders in `formats` are
    tried. While Pillow opens the file, its own decompression-bomb check is set
    to refuse any canvas over `maximum` (or the host's stricter threshold), so a
    loader that sizes a canvas while opening (GIF frames) is refused before it
    fills one. That refusal is reported as the same limit, and the bomb warning
    never decides the outcome (even where warnings are errors), so an oversized
    image is never treated as a decoder failure.
    """
    from PIL import Image

    if "WEBP" in formats:
        _check_webp_header(source, maximum)
    if "GIF" in formats:
        _check_gif_header(source, maximum)
    # Pillow refuses a canvas over twice MAX_IMAGE_PIXELS, so half the FileFn
    # ceiling refuses exactly the canvases over it (for an odd ceiling, one
    # pixel more, which the size check below still refuses). The threshold is
    # process-wide: it is changed under a lock, always restored, and only ever
    # tightens what the host set.
    ours = (maximum + 1) // 2
    try:
        with _PIXEL_LIMIT_LOCK:
            host_limit = Image.MAX_IMAGE_PIXELS
            Image.MAX_IMAGE_PIXELS = ours if host_limit is None else min(host_limit, ours)
            try:
                with warnings.catch_warnings():
                    # The FileFn ceiling decides; Pillow's lower warning
                    # threshold must not turn a within-limit image into a failure.
                    warnings.simplefilter("ignore", Image.DecompressionBombWarning)
                    image = Image.open(source, formats=list(formats))
            finally:
                Image.MAX_IMAGE_PIXELS = host_limit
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
# the token budget caps it further. Memory is bounded as well: only the few
# dictionary entries a page count reads are kept, arrays only as compact lists
# of object numbers, containers nest at most _PDF_MAX_DEPTH deep, and object
# streams are read within one shared byte budget.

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
# One "object-number offset" pair of an object stream's header, and the
# whitespace that may end the header.
_HEADER_PAIR = re.compile(rb"[\x00\t\n\f\r ]*([0-9]+)[\x00\t\n\f\r ]+([0-9]+)")
_HEADER_SPACE = re.compile(rb"[\x00\t\n\f\r ]*")
_END_STREAM = b"endstream"
# Deepest container nesting the counter follows; a document nested deeper is
# not one it can count.
_PDF_MAX_DEPTH = 64
# Distinct catalogs the trailers may name; incremental updates add few.
_PDF_MAX_ROOTS = 1024
# The only dictionary entries a page count reads; every other value is dropped.
_KEPT_KEYS = frozenset((b"Type", b"Count", b"Kids", b"Pages", b"Root", b"Length", b"First", b"Filter", b"DecodeParms"))
# The entries whose array values are read (as object numbers, or one name).
_ARRAY_KEYS = frozenset((b"Kids", b"Filter"))


class _Name(bytes):
    """A PDF name, with #-escapes decoded."""


class _Ref(int):
    """An indirect reference's object number."""


class _Indeterminate(Exception):
    """The page count cannot be known from this document."""


class _WorkLimit(Exception):
    """Counting this document's pages needs more work than a budget allows."""

    def __init__(self, limit: str, maximum: int):
        super().__init__(limit)
        self.limit = limit
        self.maximum = maximum


# A value the counter does not keep: a string, a keyword, a nested container,
# or an array that is neither a list of references nor a single name.
_OTHER = object()
# The null object. A dictionary entry whose value is null is the same as an
# absent entry (ISO 32000-1 7.3.9).
_NULL = object()


class _Container:
    """An open dictionary or array whose value the counter keeps."""

    __slots__ = ("is_dict", "entries", "key", "ints", "refs", "size", "name")

    def __init__(self, is_dict: bool):
        self.is_dict = is_dict
        self.entries: Dict[bytes, Any] = {}
        self.key: Optional[bytes] = None
        # Up to two integers that may start an "n g R" reference.
        self.ints: List[int] = []
        # An array's references, dropped at its first item that is not one.
        self.refs: Optional["array[int]"] = None if is_dict else array("q")
        self.size = 0
        self.name: Optional[_Name] = None

    def _commit(self, item: Any) -> None:
        if self.is_dict:
            if self.key is None:
                if isinstance(item, _Name):
                    self.key = bytes(item)
            else:
                if item is _NULL:
                    self.entries.pop(self.key, None)
                elif self.key in _KEPT_KEYS:
                    self.entries[self.key] = item
                self.key = None
            return
        self.size += 1
        if self.refs is not None:
            if isinstance(item, _Ref):
                self.refs.append(item)
            else:
                self.refs = None
        if self.size == 1 and isinstance(item, _Name):
            self.name = item

    def flush(self) -> None:
        for held in self.ints:
            self._commit(held)
        self.ints.clear()

    def add(self, item: Any) -> None:
        if type(item) is int:
            self.ints.append(item)
            if len(self.ints) > 2:
                self._commit(self.ints.pop(0))
            return
        self.flush()
        self._commit(item)

    def reference(self) -> None:
        if len(self.ints) == 2:
            number = self.ints[0]
            self.ints.clear()
            self._commit(_Ref(number))
        else:
            self.add(_OTHER)

    def close(self) -> Any:
        self.flush()
        if self.is_dict:
            return self.entries
        if self.refs is not None:
            return self.refs
        if self.size == 1 and self.name is not None:
            return (self.name,)
        return _OTHER


class _PdfObject:
    __slots__ = ("type", "count", "kids", "kids_ref", "pages", "refs")

    def __init__(self, kind: Optional[bytes] = None, refs: Optional["array[int]"] = None):
        self.type = kind
        self.count: Optional[int] = None
        self.kids: Optional["array[int]"] = None
        self.kids_ref: Optional[int] = None
        self.pages: Optional[int] = None
        # An array object's references (a page-tree node's /Kids held indirectly).
        self.refs = refs


# Every page leaf is the same to the counter.
_PAGE = _PdfObject(b"Page")


def _pdf_object(value: Any) -> Optional[_PdfObject]:
    # What the page count needs of an object's value, or None when it needs nothing.
    if isinstance(value, array):
        return _PdfObject(refs=value)
    if not isinstance(value, dict):
        return None
    kind = value.get(b"Type")
    if not isinstance(kind, _Name):
        return None
    if kind == b"Page":
        return _PAGE
    if kind == b"Catalog":
        catalog = _PdfObject(b"Catalog")
        pages = value.get(b"Pages")
        catalog.pages = int(pages) if isinstance(pages, _Ref) else None
        return catalog
    if kind == b"Pages":
        node = _PdfObject(b"Pages")
        count = value.get(b"Count")
        node.count = count if type(count) is int else None
        kids = value.get(b"Kids")
        if isinstance(kids, array):
            node.kids = kids
        elif isinstance(kids, _Ref):
            node.kids_ref = int(kids)
        return node
    return None


def _name(token: bytes) -> _Name:
    raw = token[1:]
    if b"#" in raw:
        raw = _NAME_ESCAPE.sub(lambda match: bytes.fromhex(match.group(1).decode("ascii")), raw)
    return _Name(raw)


class _PdfScan:
    """Collects the latest revision of each page-tree object and the document root."""

    def __init__(self) -> None:
        # Only objects the page tree can use; a later revision that is not one
        # removes the earlier revision.
        self.objects: Dict[int, _PdfObject] = {}
        # Every catalog a trailer or cross-reference stream names, in any revision.
        self.roots: Dict[int, None] = {}
        self.tokens = _PDF_TOKEN_BUDGET
        # Object-stream bytes read, inflated or stored unfiltered.
        self.object_stream_budget = _PDF_OBJECT_STREAM_BUDGET

    def spend(self) -> None:
        self.tokens -= 1
        if self.tokens < 0:
            raise _WorkLimit("pdf-tokens", _PDF_TOKEN_BUDGET)

    def _finish(self, number: Optional[int], value: Any) -> None:
        if number is None:
            return
        node = _pdf_object(value)
        if node is None:
            self.objects.pop(number, None)
        else:
            self.objects[number] = node

    def parse(self, buf: bytes, start: int, end: int, inner_number: Optional[int] = None) -> None:
        """Parses objects in buf[start:end]; inner_number names a compressed object."""
        # Open containers: a _Container when its value is kept, otherwise only
        # whether it is a dictionary.
        stack: List[Any] = []
        # The last two tokens, as integers where they are ones ("n g obj").
        before_last: Optional[int] = None
        last: Optional[int] = None
        number = inner_number
        value: Any = None
        top_level = inner_number is None
        trailer = False
        pos = start

        while pos < end:
            self.spend()
            match = _TOKEN.match(buf, pos, end)
            if match is None:  # unreachable: the last alternative takes any byte
                raise _Indeterminate()
            pos = match.end()
            name, delimiter, word = match.group(1, 2, 3)
            if name is None and delimiter is None and word is None and buf[match.start()] in b"\x00\t\n\f\r %":
                continue  # whitespace or a comment
            integer: Optional[int] = None
            if word is not None and word.isdigit():
                integer = int(word) if len(word) <= _PDF_MAX_INT_DIGITS else None
            pair = (before_last, last)
            before_last, last = last, integer
            item: Any = _OTHER
            top = stack[-1] if stack else None
            if name is not None:
                item = _name(name)
            elif delimiter == b"(":
                pos = self._skip_string(buf, pos, end)
            elif delimiter in (b"<<", b"["):
                if len(stack) >= _PDF_MAX_DEPTH:
                    raise _Indeterminate()
                is_dict = delimiter == b"<<"
                keep = top is None
                if isinstance(top, _Container):
                    top.flush()
                    keep = top.is_dict and not is_dict and top.key in _ARRAY_KEYS
                stack.append(_Container(is_dict) if keep else is_dict)
                continue
            elif delimiter is not None:  # ">>" or "]"
                is_dict = delimiter == b">>"
                if top is None or (top.is_dict if isinstance(top, _Container) else top) != is_dict:
                    continue  # an unmatched closer
                stack.pop()
                item = top.close() if isinstance(top, _Container) else _OTHER
                if not stack:
                    value = item
                    # Only a trailer or a cross-reference stream names the
                    # catalog; a /Root anywhere else has no effect.
                    if top_level and isinstance(item, dict) and (trailer or item.get(b"Type") == b"XRef"):
                        root = item.get(b"Root")
                        if isinstance(root, _Ref):
                            self.roots[int(root)] = None
                            if len(self.roots) > _PDF_MAX_ROOTS:
                                raise _WorkLimit("pdf-catalogs", _PDF_MAX_ROOTS)
                    trailer = False
                    continue
                top = stack[-1]  # the closed value belongs to the enclosing container
            elif word is not None and word.isdigit():
                item = _OTHER if integer is None else integer
            elif word == b"null":
                item = _NULL
            elif word == b"R":
                if isinstance(top, _Container):
                    top.reference()
                continue
            elif top_level and word in (b"obj", b"endobj", b"stream", b"trailer"):
                if word == b"obj":
                    if type(pair[0]) is int and type(pair[1]) is int:
                        self._finish(number, value)
                        number, value, stack, trailer = pair[0], None, [], False
                elif word == b"endobj":
                    self._finish(number, value)
                    number, value, stack = None, None, []
                elif word == b"stream":
                    pos = self._stream(buf, pos, end, value)
                    stack = []
                else:
                    trailer, stack = True, []
                continue
            if isinstance(top, _Container):
                top.add(item)
        self._finish(number, value)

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

    def _stream(self, buf: bytes, pos: int, end: int, dictionary: Any) -> int:
        # Skips a stream body, reading it only when it is an object stream.
        if buf.startswith(b"\r\n", pos):
            pos += 2
        elif buf.startswith(b"\n", pos) or buf.startswith(b"\r", pos):
            pos += 1
        if not isinstance(dictionary, dict):
            dictionary = {}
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
        if dictionary.get(b"Type") == b"ObjStm":
            self._object_stream(buf, pos, stop, dictionary)
        return min(stop + len(_END_STREAM), end)

    def _object_stream(self, buf: bytes, start: int, stop: int, dictionary: Dict[bytes, Any]) -> None:
        first = dictionary.get(b"First")
        if type(first) is not int:
            raise _Indeterminate()
        filters = dictionary.get(b"Filter")
        if isinstance(filters, tuple):  # a one-name array
            filters = filters[0]
        if b"DecodeParms" in dictionary:
            raise _Indeterminate()
        # Every object stream, stored or inflated, is charged to one budget
        # before it is copied or parsed; a document past it is over a limit.
        over_budget = _WorkLimit("pdf-object-streams", _PDF_OBJECT_STREAM_BUDGET)
        if filters is None:
            if stop - start > self.object_stream_budget:
                raise over_budget
            self.object_stream_budget -= stop - start
            content = buf[start:stop]
        elif filters == b"FlateDecode":
            # Never inflate without a positive output cap: a zero cap means
            # "unlimited" to zlib, and a negative one raises.
            if self.object_stream_budget <= 0:
                raise over_budget
            try:
                content = zlib.decompressobj().decompress(memoryview(buf)[start:stop], self.object_stream_budget + 1)
            except (zlib.error, ValueError):
                raise _Indeterminate() from None
            if len(content) > self.object_stream_budget:
                raise over_budget
            self.object_stream_budget -= len(content)
        else:
            raise _Indeterminate()
        if first > len(content):
            raise _Indeterminate()
        # The header is read one pair at a time. Offsets increase (ISO 32000
        # 7.5.7), so each object runs to the next one's offset and nothing but
        # the previous pair is held.
        body = len(content)
        previous: Optional[Tuple[int, int]] = None
        at = 0
        while True:
            self.spend()
            match = _HEADER_PAIR.match(content, at, first)
            if match is None:
                break
            at = match.end()
            number_token, offset_token = match.group(1, 2)
            if max(len(number_token), len(offset_token)) > _PDF_MAX_INT_DIGITS:
                raise _Indeterminate()
            entry = (int(number_token), first + int(offset_token))
            if entry[1] > body or (previous is not None and entry[1] < previous[1]):
                raise _Indeterminate()
            if previous is not None:
                self.parse(content, previous[1], entry[1], inner_number=previous[0])
            previous = entry
        space = _HEADER_SPACE.match(content, at, first)
        if space is None or space.end() != first:
            raise _Indeterminate()
        if previous is not None:
            self.parse(content, previous[1], body, inner_number=previous[0])

    def page_count(self) -> int:
        if self.roots:
            # Every revision's catalog counts: an appended trailer cannot hide
            # pages a reader that follows another revision would render.
            catalogs = [self.objects.get(root) for root in self.roots]
        else:
            catalogs = [obj for obj in self.objects.values() if obj.type == b"Catalog"]
            if len(catalogs) != 1:
                raise _Indeterminate()
        counted: Dict[int, int] = {}
        for catalog in catalogs:
            if catalog is None or catalog.type != b"Catalog" or catalog.pages is None:
                raise _Indeterminate()
            if catalog.pages not in counted:
                counted[catalog.pages] = self._tree_count(catalog.pages)
        return max(counted.values())

    def _tree_count(self, pages: int) -> int:
        top = self.objects.get(pages)
        if top is None or top.type != b"Pages":
            raise _Indeterminate()
        pending = [pages]
        seen = set()
        leaves = 0
        while pending:
            self.spend()  # the walks of all catalogs share the token budget
            number = pending.pop()
            if number in seen:  # a cycle or a shared node: not a tree
                raise _Indeterminate()
            seen.add(number)
            node = self.objects.get(number)
            if node is None:
                raise _Indeterminate()
            if node.type == b"Page":
                leaves += 1
                continue
            if node.type != b"Pages":
                raise _Indeterminate()
            kids = node.kids
            if kids is None and node.kids_ref is not None:
                # /Kids held in an array object of its own.
                held = self.objects.get(node.kids_ref)
                kids = held.refs if held is not None else None
            if kids is None:
                raise _Indeterminate()
            pending.extend(kids)
        # An understated /Count cannot hide pages, nor can an overstated one be ignored.
        return max(leaves, top.count or 0)


def count_pdf_pages(data: bytes) -> Optional[int]:
    """Counts a PDF's pages without rendering it, or returns None when unsure.

    Raises ProcessingLimitError when counting needs more work than its budgets
    allow (object-stream bytes, syntax tokens, or catalogs named): the same
    document is refused the same way every time, so it is over a limit, not
    merely uncountable.

    The count is the largest page tree of any catalog a trailer or
    cross-reference stream names (in any revision), using the latest revision of each object (including
    objects inside object streams, and /Kids held in array objects) and the
    larger of the tree's leaves and its declared `/Count`. Strings, comments
    and stream bodies are skipped, and escaped names are decoded. Time and
    memory are bounded and linear in the input, and nothing else is raised:
    None means the structure is unknown (no catalog, a cycle, a missing node,
    nesting too deep, unreadable syntax) and the caller must not rasterize.
    """
    scan = _PdfScan()
    try:
        scan.parse(data, 0, len(data))
        return scan.page_count()
    except _WorkLimit as exc:
        work_limit = exc
    except Exception:  # _Indeterminate, or anything a malformed document provokes
        return None
    raise ProcessingLimitError(work_limit.limit, work_limit.maximum)
