"""Bounds on the media input FileFn processors read and decode.

A rejection under these limits is deterministic: the same source fails the
same way on every attempt, so the processing service settles it as terminal
and never asks for a retry.
"""

import hashlib
import re
import zlib
from array import array
from bisect import bisect_right
from contextlib import contextmanager
from contextvars import ContextVar
from itertools import accumulate
from typing import Any, Callable, Dict, Iterator, List, NamedTuple, Optional, Sequence, Tuple, Union

# The processing source is read into memory whole; larger sources are refused
# while they are read. Matches the TypeScript service's `maxFileBytes` default.
DEFAULT_MAX_SOURCE_BYTES = 50 * 1024 * 1024
# A job holds its processors' artifacts until every processor has run; together
# they may hold at most this many bytes (four sources' worth by default).
DEFAULT_MAX_ARTIFACT_BYTES = 4 * DEFAULT_MAX_SOURCE_BYTES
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

# Object streams and cross-reference streams are read only to find the
# objects they locate or hold. A PDF whose page count needs more than this many
# decoded stream bytes (inflated or stored) is refused as over a limit, before
# anything is rasterized.
_PDF_OBJECT_STREAM_BUDGET = 16 * 1024 * 1024
# Page counting reads object syntax token by token, and only the objects the
# page tree needs. A PDF that needs more tokens is refused as over a limit:
# well-formed documents stay far below it.
_PDF_TOKEN_BUDGET = 4_000_000
# Longest integer the counter reads as a number; a longer digit run is
# treated as an unknown value.
_PDF_MAX_INT_DIGITS = 18
# Page counting reads each source byte about once; a document whose objects
# overlap makes it read the same bytes again. Bytes examined past this many
# times the source (plus decoded object streams) are refused as over a limit.
_PDF_SCAN_FACTOR = 2
# Cross-reference subsections (and cross-reference stream /Index ranges) that
# locate at least one object, kept across all sections. Empty ones are dropped.
_PDF_MAX_XREF_SUBSECTIONS = 1 << 17
# A name or word token longer than this stays opaque: it is never copied out
# of the source or unescaped. Every key and keyword the counter compares is far
# shorter, and a PDF name is at most 127 bytes (ISO 32000-1 C.2), or 381 bytes
# written with #xx escapes.
_PDF_MAX_TOKEN = 384
# Bytes the security-handler dictionary, or the trailer that names it, may
# span. Each is read whole (strings included) only to check that the empty
# user password opens the document; real ones are a few hundred bytes.
_PDF_PLAIN_WINDOW = 1 << 16


class RefusalRecorder:
    """The limit refusals detected while one processor runs.

    The processing service installs one around each processor call (see
    `recording_refusals`), and a job is refused when any of its recorders holds
    a refusal, whatever the processor then raised, returned or swallowed.
    """

    __slots__ = ("refusal", "_on_record")

    def __init__(self, on_record: Optional[Callable[[], None]] = None) -> None:
        self.refusal: Optional["ProcessingLimitError"] = None
        self._on_record = on_record

    def record(self, refusal: "ProcessingLimitError") -> None:
        if self.refusal is None:
            self.refusal = refusal
            if self._on_record is not None:
                # Tells the job a refusal is known, for example while it waits
                # on reads work left running after the processor returned.
                self._on_record()


# The recorder of the processor running in this context. asyncio tasks (and so
# asyncio.TaskGroup children) and asyncio.to_thread copy the context, so they
# record into the same recorder; loop.run_in_executor does not, so code run
# there must be started through contextvars.copy_context().run.
_REFUSALS: ContextVar[Optional[RefusalRecorder]] = ContextVar("filefn_processing_refusals", default=None)


def record_refusal(refusal: "ProcessingLimitError") -> None:
    """Records a refusal with the processor running in this context, if any."""
    recorder = _REFUSALS.get()
    if recorder is not None:
        recorder.record(refusal)


@contextmanager
def recording_refusals(on_record: Optional[Callable[[], None]] = None) -> Iterator[RefusalRecorder]:
    """Installs a fresh refusal recorder for the duration of one processor call.

    `on_record`, if given, is called when the recorder records its first
    refusal, in whatever thread records it; it must not raise.
    """
    recorder = RefusalRecorder(on_record)
    installed = _REFUSALS.set(recorder)
    try:
        yield recorder
    finally:
        _REFUSALS.reset(installed)


@contextmanager
def refusals_isolated() -> Iterator[None]:
    """Hides the caller's recorder for one processing job.

    A job run from inside another job's processor records its refusals only
    with its own processors, never with the processor that started it.
    """
    installed = _REFUSALS.set(None)
    try:
        yield
    finally:
        _REFUSALS.reset(installed)


# A refusal's counts are rendered only up to this many bits (39 digits); real
# byte, pixel and page counts are far smaller.
_MAX_RENDERED_COUNT_BITS = 128


def _render_count(count: Any) -> Optional[str]:
    """`count` in decimal, or None unless it is an int of at most 128 bits.

    Only int's own methods run, never ones an int subclass overrides.
    """
    if not issubclass(type(count), int):
        return None
    if int.bit_length(count) > _MAX_RENDERED_COUNT_BITS:
        return None
    return int.__repr__(count)


def _refusal_detail(maximum: Any, actual: Any) -> str:
    maximum_text = _render_count(maximum)
    if maximum_text is None:
        return "over the limit"
    if actual is None:
        return "over " + maximum_text
    actual_text = _render_count(actual)
    return "over the limit" if actual_text is None else actual_text + " > " + maximum_text


class ProcessingLimitError(Exception):
    """A processing input over a configured limit (bytes, pixels or pages).

    Creating one records the refusal with the processor running in this
    context (see `RefusalRecorder`), where the limit is detected, so the job is
    refused however the error is later wrapped, grouped, replaced or caught.
    """

    code = INPUT_TOO_LARGE_ERROR

    def __init__(self, limit: str, maximum: int, actual: Optional[int] = None):
        self.limit = limit
        self.maximum = maximum
        self.actual = actual
        # Rendered from the ints themselves, so making its final text runs no
        # code a count's type may override and takes no time whatever the
        # counts are; it is recorded with that text (FILE-105): a job may read
        # it from another thread (asyncio.to_thread) as soon as it is recorded.
        detail = _refusal_detail(maximum, actual)
        super().__init__(f"{INPUT_TOO_LARGE_ERROR}: processing input exceeds the {limit} limit ({detail})")
        record_refusal(self)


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


class _GifProbeDone(Exception):
    """Pillow's GIF parser has found the first frame; nothing was allocated."""


class _GifReadRecorder:
    """A read-through view of a file that remembers the first frame's descriptor.

    Pillow's GIF parser reads an image separator (",") as one byte and the
    image descriptor after it as nine; no other nine-byte read follows a ","
    read, so the last such pair is the frame Pillow found.
    """

    def __init__(self, source: Any):
        self._source = source
        self._after_separator = False
        self.descriptor: Optional[bytes] = None

    def read(self, size: int = -1) -> bytes:
        data = bytes(self._source.read(size))
        if self._after_separator and size == 9:
            self.descriptor = data
        self._after_separator = size == 1 and data == b","
        return data

    def seek(self, offset: int, whence: int = 0) -> int:
        self._after_separator = False
        return int(self._source.seek(offset, whence))

    def tell(self) -> int:
        return int(self._source.tell())


def _gif_first_frame(recorder: _GifReadRecorder) -> Optional[Exception]:
    # Runs Pillow's own GIF parser up to the first frame without updating the
    # image: it reads exactly the blocks Image.open will read, but sizes and
    # fills no canvas. The frame's descriptor is left in `recorder`; a parse
    # failure is returned, so the dimensions read before it are checked first.
    from PIL import GifImagePlugin

    class _Probe(GifImagePlugin.GifImageFile):
        def _seek(self, frame: int, update_image: bool = True) -> None:
            super()._seek(frame, update_image=False)
            raise _GifProbeDone()

    try:
        _Probe(recorder)  # type: ignore[arg-type]
    except _GifProbeDone:
        pass
    except Exception as exc:
        return exc
    return None


def _check_gif_header(source: Any, maximum: int) -> None:
    # Pillow's GIF loader sizes the canvas (the logical screen, grown to the
    # first frame's extent) and fills the frame's disposal area while opening,
    # so both are held to the FileFn ceiling first, as soon as each is read,
    # whatever follows (a truncated file is still refused by its dimensions).
    start = source.tell()
    try:
        head = source.read(13)
        if head[:6] not in (b"GIF87a", b"GIF89a"):
            return
        width, height = int.from_bytes(head[6:8], "little"), int.from_bytes(head[8:10], "little")
        if len(head) >= 10:
            ensure_pixels_within((width, height), maximum)
        if len(head) < 13:
            raise ValueError("unreadable GIF header")
        source.seek(start)
        recorder = _GifReadRecorder(source)
        failure = _gif_first_frame(recorder)
    finally:
        source.seek(start)
    descriptor = recorder.descriptor
    if descriptor is not None and len(descriptor) >= 8:
        left, top, frame_width, frame_height = (int.from_bytes(descriptor[index : index + 2], "little") for index in range(0, 8, 2))
        ensure_pixels_within((max(width, left + frame_width), max(height, top + frame_height)), maximum)
    if failure is not None:
        raise ValueError("unreadable GIF") from failure
    if descriptor is None or len(descriptor) < 9:
        raise ValueError("unreadable GIF image descriptor")


def open_image_within_limits(
    source: Any,
    maximum: int = MAX_INPUT_PIXELS,
    formats: Sequence[str] = IMAGE_FORMATS,
) -> Any:
    """Opens an image lazily (header only) and refuses one over the pixel ceiling.

    `source` is a seekable binary file. Only the loaders in `formats` are
    tried. A loader that sizes a canvas while opening (WebP, GIF frames) is
    refused from the file's header before Pillow opens it, and every image is
    checked again once opened, before any pixel is decoded. Pillow's own
    process-wide settings (`Image.MAX_IMAGE_PIXELS`, warning filters) are read,
    never changed: when the host's stricter decompression-bomb policy refuses an
    image, that refusal is reported as the same pixel limit, never as a decoder
    failure.
    """
    from PIL import Image

    if "WEBP" in formats:
        _check_webp_header(source, maximum)
    if "GIF" in formats:
        _check_gif_header(source, maximum)
    try:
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
# Pages are counted the way a PDF reader finds them. The cross-reference
# sections are read from the last `startxref`, newest first along /Prev; the
# catalog is the one the newest trailer names; and each object the page tree
# needs is read at the offset its newest cross-reference entry gives, or from
# the object stream that entry names. Bytes no entry points to (stream bodies,
# superseded revisions, unreferenced or appended objects) are never read as
# objects, so they can neither hide pages nor add them.
#
# Work is bounded: every token read, cross-reference lookup and page-tree node
# spends one unit of a token budget; every byte a pattern examines is charged
# to a scan budget proportional to the source, so objects whose spans overlap
# (one long string or comment shared by many objects) cannot be rescanned
# without limit; each object, object stream and indirect integer is parsed
# once; containers nest at most _PDF_MAX_DEPTH deep; only the few dictionary
# entries a page count reads are kept, and only the cross-reference
# subsections that locate an object, up to _PDF_MAX_XREF_SUBSECTIONS; and
# every decoded stream (object streams and cross-reference streams) is charged
# to one shared byte budget before it is parsed.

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
_SPACE = rb"[\x00\t\n\f\r ]"
# An integer may be written with a sign (ISO 32000-1 7.3.3). Where the
# structure patterns read a count, an offset or an object or generation
# number, which cannot be negative, they accept an optional "+" and capture
# only the digits; a "-" does not match, so the structure is indeterminate.
_PLUS = rb"\+?"
# "n g obj" at the offset a cross-reference entry gives.
_OBJECT_HEADER = re.compile(
    _SPACE + rb"*" + _PLUS + rb"([0-9]{1,10})" + _SPACE + rb"+" + _PLUS + rb"[0-9]{1,5}" + _SPACE + rb"+obj(?!" + _REGULAR + rb")"
)
_STARTXREF = re.compile(rb"startxref" + _SPACE + rb"+" + _PLUS + rb"([0-9]{1,18})")
_XREF_KEYWORD = re.compile(_SPACE + rb"*xref(?!" + _REGULAR + rb")")
# A cross-reference subsection header ("first count"), and one of its entries.
# Entries are 20 bytes (ISO 32000-1 7.5.4); writers that end them with one
# end-of-line byte make 19, so each subsection's entry size is that of its
# first entry, and every entry read must have it.
_XREF_SUBSECTION = re.compile(_SPACE + rb"*" + _PLUS + rb"([0-9]{1,10}) +" + _PLUS + rb"([0-9]{1,10}) *(?:\r\n|\r|\n)")
_XREF_ENTRY = re.compile(rb"([0-9]{10}) ([0-9]{5}) ([nf])(?: \r\n| \r| \n|\r\n|\r|\n)")
# One "object-number offset" pair of an object stream's header, and the
# whitespace that may end the header.
_HEADER_PAIR = re.compile(_SPACE + rb"*" + _PLUS + rb"([0-9]+)" + _SPACE + rb"+" + _PLUS + rb"([0-9]+)")
_HEADER_SPACE = re.compile(_SPACE + rb"*")
_END_STREAM = re.compile(_SPACE + rb"{0,4}endstream")
# Deepest container nesting the counter follows; a document nested deeper is
# not one it can count.
_PDF_MAX_DEPTH = 64
# Cross-reference sections (incremental updates) a document may chain.
_PDF_MAX_XREF_SECTIONS = 1024
# The only dictionary entries a page count reads; every other value is dropped.
_KEPT_KEYS = frozenset(
    b"Type Count Kids Pages Root Length First Filter DecodeParms Prev XRefStm Size W Index"
    b" Predictor Columns Colors BitsPerComponent Encrypt".split()
)
# Entries whose array values are kept, and those read as arrays of integers.
_ARRAY_KEYS = frozenset((b"Kids", b"Filter", b"DecodeParms", b"W", b"Index"))
_NUMBER_ARRAY_KEYS = frozenset((b"W", b"Index"))
# Keywords that end an object; inside a value they mean the syntax is broken.
_STRUCTURE_KEYWORDS = frozenset((b"obj", b"endobj", b"stream", b"endstream", b"xref", b"trailer", b"startxref"))


class _Name(bytes):
    """A PDF name, with #-escapes decoded."""


# The value of every over-long name: a name, so it keeps its place as a key,
# but never one the counter compares.
_OPAQUE_NAME = _Name(b"#opaque")


class _Ref(int):
    """An indirect reference's object number."""


class _Indeterminate(Exception):
    """The page count cannot be known from this document."""


class _Undecodable(_Indeterminate):
    """Stream bytes its filter rejects, as it rejects ciphertext."""


# Every byte an object stream's header may hold: digits, signs and whitespace.
_HEADER_BYTES = b"0123456789+ \t\r\n\f\x00"


class _EncryptedStream(_Indeterminate):
    """An object stream of a document the empty user password decrypts."""


class _String(bytes):
    """A PDF string, with escapes or hex digits decoded."""


class _PlainRef(NamedTuple):
    """An indirect reference read whole: object number and generation."""

    number: int
    generation: int


# The full-value syntax of the security-handler dictionary and its trailer.
_PLAIN_TOKEN = re.compile(
    rb"[\x00\t\n\f\r ]+|%[^\r\n]*"  # whitespace or a comment
    rb"|(/" + _REGULAR + rb"*)"  # 1: name
    rb"|(<<|>>|\[|\]|\()"  # 2: delimiter
    rb"|<([0-9A-Fa-f\x00\t\n\f\r ]*)>"  # 3: hex string
    rb"|(" + _REGULAR + rb"+)"  # 4: number or keyword
)
_LITERAL_PART = re.compile(rb"\\([0-7]{1,3}|\r\n|[\s\S])|([()])|[^()\\]+")
_ESCAPED = {b"n": b"\n", b"r": b"\r", b"t": b"\t", b"b": b"\b", b"f": b"\f", b"\r": b"", b"\n": b"", b"\r\n": b""}
# The padding a /Standard handler appends to a password (ISO 32000-1 7.6.3.3, Algorithm 2 step a).
_STANDARD_PADDING = bytes((
    0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41, 0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08,
    0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80, 0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A,
))


def _is_name(value: Any, name: bytes) -> bool:
    return isinstance(value, _Name) and value == name


def _plain_dict(items: List[Any]) -> Dict[bytes, Any]:
    keys = items[::2]
    if len(items) % 2 or not all(isinstance(key, _Name) for key in keys) or len(set(keys)) != len(keys):
        raise _Indeterminate()  # a dictionary that names a key twice is ambiguous
    return {bytes(key): value for key, value in zip(items[::2], items[1::2], strict=True) if value is not _NULL}


def _rc4(key: bytes, data: bytes) -> bytes:
    # RC4 of at most 32 bytes, as the /Standard handler's /U check uses it.
    state = list(range(256))
    j = 0
    for i in range(256):
        j = (j + state[i] + key[i % len(key)]) & 0xFF
        state[i], state[j] = state[j], state[i]
    out = bytearray()
    i = j = 0
    for byte in data:
        i = (i + 1) & 0xFF
        j = (j + state[i]) & 0xFF
        state[i], state[j] = state[j], state[i]
        out.append(byte ^ state[(state[i] + state[j]) & 0xFF])
    return bytes(out)


def _aes_opens(revision: int, user: bytes, user_key: bytes, perms: bytes, permissions: int, metadata: bool) -> Optional[bool]:
    # ISO 32000-2 Algorithms 2.A, 2.B, 11 and 13 for the empty user password
    # of a revision 5 or 6 handler: it matches /U, and the file key it
    # decrypts from /UE decrypts /Perms to this /P and /EncryptMetadata. The
    # AES comes from the optional `cryptography` extra (filefn[pdf]); without
    # it the check cannot be made, and None is returned.
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    except ImportError:
        return None

    def aes_cbc(key: bytes, iv: bytes, data: bytes, decrypt: bool) -> bytes:
        # CBC without padding is what ISO 32000-2 Algorithms 2.B, 2.A and 13
        # specify: every input is whole blocks, and the result only verifies
        # the empty password (it is never used to protect data).
        cipher = Cipher(algorithms.AES(key), modes.CBC(iv))  # NOSONAR python:S5542 (ISO 32000-2 Algorithms 2.B and 13)
        context = cipher.decryptor() if decrypt else cipher.encryptor()
        return context.update(data) + context.finalize()

    def hash_2b(salt: bytes) -> bytes:
        key = hashlib.sha256(salt).digest()
        if revision == 5:  # Algorithm 2.A: SHA-256 alone
            return key
        rounds = 0
        while True:  # ends by round 288: the last byte is at most 255
            block = aes_cbc(key[:16], key[16:32], key * 64, False)
            key = (hashlib.sha256, hashlib.sha384, hashlib.sha512)[sum(block[:16]) % 3](block).digest()
            rounds += 1
            if rounds >= 64 and block[-1] <= rounds - 32:
                return key[:32]

    if hash_2b(user[32:40]) != user[:32]:
        return False
    file_key = aes_cbc(hash_2b(user[40:48]), bytes(16), user_key, True)
    # /Perms is one block, so CBC under a zero IV decrypts it as Algorithm 13's ECB does.
    block = aes_cbc(file_key, bytes(16), perms, True)
    flag = b"T" if metadata else b"F"
    return block[8:12] == flag + b"adb" and block[:4] == permissions.to_bytes(4, "little", signed=True)


# The key lengths a crypt filter's /Length may give for its method, in bytes
# or in bits (writers use both): RC4 40 to 128 bits, AES-128 or AES-256.
_CRYPT_LENGTHS = {
    b"V2": frozenset(range(5, 17)) | frozenset(range(40, 129, 8)),
    b"AESV2": frozenset((16, 128)),
    b"AESV3": frozenset((32, 256)),
}


def _crypt_methods(handler: Dict[bytes, Any], version: int) -> Optional[Tuple[bytes, bytes]]:
    # The crypt methods of a version 4 or 5 handler's streams (/StmF) and
    # strings (/StrF): b"Identity" for the reserved /Identity (also when the
    # entry is absent), else the /CFM of the /CF entry the name selects. None
    # when either is malformed, undefined or unsupported for `version`, or
    # when /CF redefines /Identity. A filter's /AuthEvent is ignored for
    # /StmF and /StrF, which open with the document (ISO 32000-1 Table 25),
    # and its /Length cannot choose a /Standard key (R4 uses 128 bits, R5
    # and R6 256): a direct one must be a length of its method, and an
    # indirect one is not followed.
    filters = handler.get(b"CF", {})
    if not isinstance(filters, dict) or b"Identity" in filters:
        return None
    supported = (b"V2", b"AESV2") if version == 4 else (b"AESV3",)
    methods = []
    for key in (b"StmF", b"StrF"):
        name = handler.get(key, _Name(b"Identity"))
        if not isinstance(name, _Name):
            return None
        if name == b"Identity":
            methods.append(b"Identity")
            continue
        crypt = filters.get(bytes(name))
        if not isinstance(crypt, dict):
            return None
        method = crypt.get(b"CFM")
        if not isinstance(method, _Name) or method not in supported:
            return None
        length = crypt.get(b"Length")
        if length is not None and not isinstance(length, _PlainRef):
            if type(length) is not int or length not in _CRYPT_LENGTHS[bytes(method)]:
                return None
        methods.append(bytes(method))
    return methods[0], methods[1]


def _stream_cipher(handler: Any, first_id: Any) -> Optional[bytes]:
    """The stream cipher (b"RC4", b"AES", or b"Identity" for streams it does
    not encrypt) of a /Standard security handler whose user password is
    empty, or None for any other handler, an unsupported or inconsistent one
    (its string filter included), or one that password does not open
    (ISO 32000-2 7.6.4)."""
    if not isinstance(handler, dict) or not _is_name(handler.get(b"Filter"), b"Standard"):
        return None
    version, revision = handler.get(b"V"), handler.get(b"R")
    metadata = handler.get(b"EncryptMetadata", True)
    if type(version) is not int or type(revision) is not int or type(metadata) is not bool:
        return None
    owner, user, permissions = handler.get(b"O"), handler.get(b"U"), handler.get(b"P")
    if not isinstance(owner, _String) or not isinstance(user, _String) or type(permissions) is not int:
        return None
    if not -(2**31) <= permissions < 2**31:
        return None  # /P is a signed 32-bit integer (ISO 32000-1 Table 22)
    cipher = b"RC4"
    if version in (4, 5):
        methods = _crypt_methods(handler, version)
        if methods is None:
            return None
        cipher = {b"Identity": b"Identity", b"V2": b"RC4"}.get(methods[0], b"AES")
    if version == 5:
        others: Tuple[Any, ...] = (handler.get(b"OE"), handler.get(b"UE"), handler.get(b"Perms"))
        if revision not in (5, 6) or min(len(owner), len(user)) < 48:
            return None
        if [len(value) if isinstance(value, _String) else -1 for value in others] != [32, 32, 16]:
            return None
        if revision == 5 and hashlib.sha256(user[32:40]).digest() != user[:32]:
            return None
        opens = _aes_opens(revision, user, others[1], others[2], permissions, metadata)
        # Without the extra, revision 5 rests on its /U check, as the owner's
        # 2026-12-02 amendment allows (the standard library has no AES to read
        # /UE and /Perms); revision 6 cannot be checked and is not opened.
        return cipher if (opens if opens is not None else revision == 5) else None
    length = handler.get(b"Length", 40) if version == 2 else 40 if version == 1 else 128
    if (version, revision) not in ((1, 2), (1, 3), (2, 3), (4, 4)) or not isinstance(first_id, _String):
        return None
    if min(len(owner), len(user)) < 32 or type(length) is not int or not 40 <= length <= 128 or length % 8:
        return None
    size = 5 if revision == 2 else length // 8
    md5 = hashlib.md5(usedforsecurity=False)
    md5.update(_STANDARD_PADDING + owner[:32] + permissions.to_bytes(4, "little", signed=True) + first_id)
    if revision == 4 and not metadata:
        md5.update(b"\xff\xff\xff\xff")
    key = md5.digest()[:size]
    if revision == 2:
        return cipher if _rc4(key, _STANDARD_PADDING) == user[:32] else None
    for _ in range(50):
        key = hashlib.md5(key, usedforsecurity=False).digest()[:size]
    check = _rc4(key, hashlib.md5(_STANDARD_PADDING + first_id, usedforsecurity=False).digest())
    for step in range(1, 20):
        check = _rc4(bytes(byte ^ step for byte in key), check)
    return cipher if check == user[:16] else None


class _WorkLimit(Exception):
    """Counting this document's pages needs more work than a budget allows."""

    def __init__(self, limit: str, maximum: int):
        super().__init__(limit)
        self.limit = limit
        self.maximum = maximum


# A value the counter does not keep: a string, a keyword, a real number, or a
# nested container it does not read.
_OTHER = object()
# The null object. A dictionary entry whose value is null is the same as an
# absent entry (ISO 32000-1 7.3.9).
_NULL = object()
_PLAIN_WORDS = {b"true": True, b"false": False, b"null": _NULL}


class _PdfArray:
    """What the counter keeps of an array: its references, its integers, its first item."""

    __slots__ = ("refs", "numbers", "first", "size")

    def __init__(self, refs: Optional["array[int]"], numbers: Optional["array[int]"], first: Any, size: int):
        self.refs = refs
        self.numbers = numbers
        self.first = first
        self.size = size


class _Container:
    """An open dictionary or array whose value the counter keeps."""

    __slots__ = ("is_dict", "role", "entries", "key", "ints", "refs", "numbers", "size", "first")

    def __init__(self, is_dict: bool, role: Optional[bytes] = None):
        self.is_dict = is_dict
        # The dictionary key this container is the value of, if any.
        self.role = role
        self.entries: Dict[bytes, Any] = {}
        self.key: Optional[bytes] = None
        # Up to two integers that may start an "n g R" reference.
        self.ints: List[int] = []
        # An array's references, and (under /W or /Index) its integers, each
        # dropped at the first item that is not one.
        self.refs: Optional["array[int]"] = None if is_dict else array("q")
        self.numbers: Optional["array[int]"] = array("q") if not is_dict and role in _NUMBER_ARRAY_KEYS else None
        self.size = 0
        self.first: Any = None

    def keeps(self, is_dict: bool) -> bool:
        # Whether a container opened inside this one is kept: an array under
        # a kept array key, decode parameters, or the one decode-parameter
        # dictionary an array of them holds.
        if self.is_dict:
            return self.key == b"DecodeParms" or (not is_dict and self.key in _ARRAY_KEYS)
        return is_dict and self.role == b"DecodeParms" and self.size == 0 and not self.ints

    def child_role(self) -> Optional[bytes]:
        return self.key if self.is_dict else self.role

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
        if self.size == 1:
            self.first = item
        if self.refs is not None:
            if isinstance(item, _Ref):
                self.refs.append(item)
            else:
                self.refs = None
        if self.numbers is not None:
            if type(item) is int:
                self.numbers.append(item)
            else:
                self.numbers = None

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
            number, generation = self.ints
            self.ints.clear()
            # Object and generation numbers are never negative: such a
            # reference is a value the counter does not read.
            self._commit(_Ref(number) if number >= 0 and generation >= 0 else _OTHER)
        else:
            self.add(_OTHER)

    def close(self) -> Any:
        self.flush()
        if self.is_dict:
            return self.entries
        return _PdfArray(self.refs, self.numbers, self.first, self.size)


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
    if isinstance(value, _PdfArray):
        return _PdfObject(refs=value.refs)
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
        if type(count) is int and count < 0:
            raise _Indeterminate()
        node.count = count if type(count) is int else None
        kids = value.get(b"Kids")
        if isinstance(kids, _PdfArray):
            node.kids = kids.refs
        elif isinstance(kids, _Ref):
            node.kids_ref = int(kids)
        return node
    return None


def _name(token: bytes) -> _Name:
    raw = token[1:]
    if b"#" in raw:
        raw = _NAME_ESCAPE.sub(lambda match: bytes.fromhex(match.group(1).decode("ascii")), raw)
    return _Name(raw)


def _single(value: Any) -> Any:
    # A filter or decode-parameter entry: the value itself, or the only item
    # of a one-item array (a one-filter chain).
    if isinstance(value, _PdfArray):
        if value.size != 1:
            raise _Indeterminate()
        return None if value.first is _NULL else value.first
    return value


def _low_byte(value: int) -> int:
    return value & 0xFF


def _unpredict(data: bytes, parms: Any, spend: Callable[[], None]) -> bytes:
    # Undoes the PNG "None" and "Up" row predictors of a Flate stream
    # (ISO 32000-1 7.4.4.4); other predictors are not read. Each run of rows
    # and column spends one unit of the token budget.
    if parms is None:
        return data
    if not isinstance(parms, dict):
        raise _Indeterminate()
    predictor = parms.get(b"Predictor", 1)
    if predictor == 1:
        return data
    if type(predictor) is not int or not 10 <= predictor <= 15:
        raise _Indeterminate()
    colors, bits, columns = (parms.get(key, default) for key, default in ((b"Colors", 1), (b"BitsPerComponent", 8), (b"Columns", 1)))
    if any(type(value) is not int for value in (colors, bits, columns)) or not (
        1 <= colors <= 32 and bits in (1, 2, 4, 8, 16) and 1 <= columns <= 1 << 20
    ):
        raise _Indeterminate()
    width = (colors * bits * columns + 7) // 8
    stride = width + 1
    rows = len(data) // stride
    tags = data[0 : rows * stride : stride]
    if tags.translate(None, b"\x00\x02"):
        raise _Indeterminate()  # Sub, Average or Paeth rows
    out = bytearray(rows * width)
    # Each column is a running byte sum down its "Up" rows, restarted at each
    # "None" row; computed one run of rows at a time, as each run is found.
    first = 0
    while first < rows:
        spend()
        stop = tags.find(b"\x00", first + 1)
        stop = rows if stop < 0 else stop
        if stop - first == 1:
            # A run of one row is that row.
            out[first * width : stop * width] = data[first * stride + 1 : stop * stride]
        else:
            for column in range(width):
                spend()
                source = data[first * stride + 1 + column : stop * stride : stride]
                out[first * width + column : stop * width : width] = bytes(map(_low_byte, accumulate(source)))
        first = stop
    return bytes(out)


def _disjoint(ranges: Sequence[Tuple[int, ...]]) -> None:
    # Sorted (start, count, ...) subsections. Overlapping ones list an object
    # twice in one section, and readers differ on which entry wins, so the
    # section is indeterminate rather than resolved to either (or an older one).
    end = -1
    for start, count, *_ in ranges:
        if start < end:
            raise _Indeterminate()
        end = start + count


class _TableSection:
    """A classic cross-reference table: its subsections, read lazily."""

    def __init__(self, buf: bytes, subsections: List[Tuple[int, int, int, int]]):
        self.buf = buf
        subsections.sort()
        _disjoint(subsections)
        self.starts = [subsection[0] for subsection in subsections]
        self.subsections = subsections
        # A cross-reference stream of a hybrid file, read after this table.
        self.hybrid: Optional["_StreamSection"] = None

    def lookup(self, number: int) -> Optional[Tuple[int, int, int]]:
        found = self._table(number)
        extra = self.hybrid.lookup(number) if self.hybrid is not None else None
        if found is not None and found[0] == 1:
            # The table and its hybrid stream locating one object differently
            # is an ambiguity within one section: readers disagree on it.
            if extra is not None and extra[0] != 0 and extra[:2] != found[:2]:
                raise _Indeterminate()
            return found
        return extra if extra is not None else found

    def _table(self, number: int) -> Optional[Tuple[int, int, int]]:
        index = bisect_right(self.starts, number) - 1
        if index < 0:
            return None
        start, count, data, size = self.subsections[index]
        if number >= start + count:
            return None
        entry = _XREF_ENTRY.match(self.buf, data + (number - start) * size)
        if entry is None or entry.end() - entry.start() != size:
            raise _Indeterminate()
        return (1 if entry.group(3) == b"n" else 0, int(entry.group(1)), int(entry.group(2)))


class _StreamSection:
    """A cross-reference stream's decoded entries, read lazily."""

    def __init__(self, rows: bytes, widths: Tuple[int, int, int], index: "array[int]", keep: Callable[[], None]):
        self.rows = rows
        self.widths = widths
        self.row_size = sum(widths)
        ranges: List[Tuple[int, int, int]] = []
        base = 0
        for position in range(0, len(index), 2):
            count = index[position + 1]
            if count:  # an empty range locates nothing and is not kept
                keep()
                ranges.append((index[position], count, base))
            base += count
        ranges.sort()
        _disjoint(ranges)
        self.starts = [start for start, _, _ in ranges]
        self.ranges = ranges

    def lookup(self, number: int) -> Optional[Tuple[int, int, int]]:
        index = bisect_right(self.starts, number) - 1
        if index < 0:
            return None
        start, count, base = self.ranges[index]
        if number >= start + count:
            return None
        at = (base + number - start) * self.row_size
        if at + self.row_size > len(self.rows):
            raise _Indeterminate()
        fields = []
        for width in self.widths:
            fields.append(int.from_bytes(self.rows[at : at + width], "big"))
            at += width
        kind = fields[0] if self.widths[0] else 1
        return (kind if kind in (1, 2) else 0, fields[1], fields[2])


class _PdfDocument:
    """Reads a PDF's page tree through its cross-reference sections."""

    def __init__(self, buf: bytes) -> None:
        self.buf = buf
        self.sections: List[Union[_TableSection, _StreamSection]] = []
        self.root: Optional[int] = None
        self.objects: Dict[int, Optional[_PdfObject]] = {}
        self.object_streams: Dict[int, Tuple[bytes, "array[int]", "array[int]"]] = {}
        self.integers: Dict[int, int] = {}
        # The newest trailer's /Encrypt entry, if any, and where that trailer
        # (or its cross-reference stream object) starts.
        self.encrypt: Any = None
        self.trailer_at = -1
        self.newest_trailer = -1
        self.tokens = _PDF_TOKEN_BUDGET
        # Decoded stream bytes (object and cross-reference streams), inflated
        # or stored unfiltered.
        self.stream_budget = _PDF_OBJECT_STREAM_BUDGET
        # Bytes the tokenizer and the structure patterns may examine. Each
        # object is parsed once, and objects of a well-formed document do not
        # overlap, so it reads its source and its decoded streams about once;
        # the budget is twice both: twice the source, plus 32 MiB.
        self.scan_budget = _PDF_SCAN_FACTOR * (len(buf) + _PDF_OBJECT_STREAM_BUDGET)
        self.scan = self.scan_budget
        self.subsections = _PDF_MAX_XREF_SUBSECTIONS

    def spend(self) -> None:
        self.tokens -= 1
        if self.tokens < 0:
            raise _WorkLimit("pdf-tokens", _PDF_TOKEN_BUDGET)

    def charge(self, examined: int) -> None:
        # Bytes a pattern examined; overlapping objects cannot rescan without limit.
        self.scan -= examined
        if self.scan < 0:
            raise _WorkLimit("pdf-work", self.scan_budget)

    def keep_subsection(self) -> None:
        self.subsections -= 1
        if self.subsections < 0:
            raise _WorkLimit("pdf-xref-subsections", _PDF_MAX_XREF_SUBSECTIONS)

    # -- syntax ---------------------------------------------------------------

    def _read_value(self, buf: bytes, pos: int, end: int) -> Tuple[Any, int]:
        """Reads one complete value at buf[pos:end]; returns it and where it ends."""
        stack: List[Any] = []
        while pos < end:
            self.spend()
            match = _TOKEN.match(buf, pos, end)
            if match is None:  # unreachable: the last alternative takes any byte
                raise _Indeterminate()
            self.charge(match.end() - pos)
            pos = match.end()
            kind = match.lastindex
            if kind is None and buf[match.start()] in b"\x00\t\n\f\r %":
                continue  # whitespace or a comment
            short = pos - match.start() <= _PDF_MAX_TOKEN
            name = match.group(1) if kind == 1 and short else None
            delimiter = match.group(2) if kind == 2 else None
            # An over-long word is no number, null, R or keyword the counter reads.
            word = match.group(3) if kind == 3 and short else None
            top = stack[-1] if stack else None
            item: Any = _OPAQUE_NAME if kind == 1 and not short else _OTHER
            if name is not None:
                item = _name(name)
            elif delimiter == b"(":
                pos = self._skip_string(buf, pos, end)
            elif delimiter in (b"<<", b"["):
                if len(stack) >= _PDF_MAX_DEPTH:
                    raise _Indeterminate()
                is_dict = delimiter == b"<<"
                if top is None:
                    stack.append(_Container(is_dict))
                elif isinstance(top, _Container) and top.keeps(is_dict):
                    top.flush()
                    stack.append(_Container(is_dict, top.child_role()))
                else:
                    if isinstance(top, _Container):
                        top.flush()
                    stack.append(is_dict)
                continue
            elif delimiter is not None:  # ">>" or "]"
                is_dict = delimiter == b">>"
                if top is None:
                    raise _Indeterminate()
                if (top.is_dict if isinstance(top, _Container) else top) != is_dict:
                    continue  # an unmatched closer
                stack.pop()
                item = top.close() if isinstance(top, _Container) else _OTHER
                if not stack:
                    return item, pos
                top = stack[-1]  # the closed value belongs to the enclosing container
            elif word is not None and (digits := word[1:] if word[:1] in b"+-" else word).isdigit():
                # An optionally signed integer (ISO 32000-1 7.3.3). Each field
                # that cannot be negative checks its sign where it is read.
                item = int(word) if len(digits) <= _PDF_MAX_INT_DIGITS else _OTHER
            elif word == b"null":
                item = _NULL
            elif word == b"R":
                if not isinstance(top, (_Container, bool)):
                    raise _Indeterminate()
                if isinstance(top, _Container):
                    top.reference()
                continue
            elif word in _STRUCTURE_KEYWORDS:
                raise _Indeterminate()
            if top is None:
                return item, pos
            if isinstance(top, _Container):
                top.add(item)
        raise _Indeterminate()

    def _keyword(self, buf: bytes, pos: int, end: int) -> Tuple[Optional[bytes], int]:
        # The next token, when it is a keyword or number, and where it ends.
        while pos < end:
            self.spend()
            match = _TOKEN.match(buf, pos, end)
            if match is None:
                break
            self.charge(match.end() - pos)
            pos = match.end()
            if match.lastindex == 3:
                return (match.group(3) if pos - match.start() <= _PDF_MAX_TOKEN else b""), pos
            if match.lastindex is None and buf[match.start()] in b"\x00\t\n\f\r %":
                continue
            break
        return None, pos

    def _skip_string(self, buf: bytes, pos: int, end: int) -> int:
        depth = 1
        while depth:
            self.spend()
            special = _STRING_SPECIAL.search(buf, pos, end)
            if special is None:
                self.charge(end - pos)
                raise _Indeterminate()
            self.charge(special.end() - pos)
            pos = special.end()
            char = buf[special.start()]
            if char == 0x5C:  # backslash: the next byte is escaped
                pos += 1
            elif char == 0x28:
                depth += 1
            else:
                depth -= 1
        return min(pos, end)

    # -- objects --------------------------------------------------------------

    def _indirect(self, number: Optional[int], offset: int, stream: bool = True) -> Tuple[Any, Optional[Tuple[int, int]]]:
        """The object at a cross-reference offset, and its stream body's span."""
        buf = self.buf
        end = len(buf)
        header = _OBJECT_HEADER.match(buf, offset) if 0 <= offset < end else None
        if header is None or (number is not None and int(header.group(1)) != number):
            raise _Indeterminate()
        self.charge(header.end() - offset)
        value, pos = self._read_value(buf, header.end(), end)
        keyword, after = self._keyword(buf, pos, end)
        if keyword == b"endobj":
            return value, None
        if keyword != b"stream" or not stream or not isinstance(value, dict):
            raise _Indeterminate()
        if buf.startswith(b"\r\n", after):
            after += 2
        elif buf.startswith(b"\n", after):
            after += 1
        length = value.get(b"Length")
        if isinstance(length, _Ref):
            length = self._integer(int(length))
        if type(length) is not int or length < 0 or after + length > end or not _END_STREAM.match(buf, after + length):
            raise _Indeterminate()
        return value, (after, after + length)

    def _integer(self, number: int) -> int:
        # An integer object, such as a stream's indirect /Length; read once
        # however many streams share it.
        if number in self.integers:
            return self.integers[number]
        kind, offset, _ = self._entry(number)
        if kind != 1:
            raise _Indeterminate()
        value, _ = self._indirect(number, offset, stream=False)
        if type(value) is not int:
            raise _Indeterminate()
        self.integers[number] = value
        return value

    def _entry(self, number: int) -> Tuple[int, int, int]:
        # The newest cross-reference entry for an object.
        for section in self.sections:
            self.spend()
            found = section.lookup(number)
            if found is not None:
                return found
        raise _Indeterminate()

    def object(self, number: int) -> Optional[_PdfObject]:
        if number in self.objects:
            return self.objects[number]
        kind, first, second = self._entry(number)
        if kind == 1:
            value, _ = self._indirect(number, first)
            node = _pdf_object(value)
        elif kind == 2:
            node = self._held_object(first, second, number)
        else:
            raise _Indeterminate()  # a free entry: the object does not exist
        self.objects[number] = node
        return node

    def _decode(self, dictionary: Dict[bytes, Any], span: Tuple[int, int]) -> bytes:
        # A stream body, decoded within the shared stream budget.
        start, stop = span
        # The encoded span is examined (and, past a Flate stream's end, copied
        # by zlib) whatever it decodes to, so overlapping stream bodies cannot
        # reread a shared tail without limit.
        self.charge(stop - start)
        filters = _single(dictionary.get(b"Filter"))
        parms = _single(dictionary.get(b"DecodeParms"))
        over_budget = _WorkLimit("pdf-object-streams", _PDF_OBJECT_STREAM_BUDGET)
        if filters is None:
            if parms is not None:
                raise _Indeterminate()
            if stop - start > self.stream_budget:
                raise over_budget
            self.stream_budget -= stop - start
            return self.buf[start:stop]
        if filters != b"FlateDecode":
            raise _Indeterminate()
        # Never inflate without a positive output cap: a zero cap means
        # "unlimited" to zlib, and a negative one raises.
        if self.stream_budget <= 0:
            raise over_budget
        try:
            content = zlib.decompressobj().decompress(memoryview(self.buf)[start:stop], self.stream_budget + 1)
        except (zlib.error, ValueError):
            raise _Undecodable() from None
        if len(content) > self.stream_budget:
            raise over_budget
        self.stream_budget -= len(content)
        return _unpredict(content, parms, self.spend)

    def _object_stream(self, number: int) -> Tuple[bytes, "array[int]", "array[int]"]:
        # Decoded content and header (numbers and offsets, as compact arrays);
        # objects are parsed only when the page walk asks for them.
        if number in self.object_streams:
            return self.object_streams[number]
        kind, offset, _ = self._entry(number)
        if kind != 1:
            raise _Indeterminate()
        dictionary, span = self._indirect(number, offset)
        if span is None or dictionary.get(b"Type") != b"ObjStm":
            raise _Indeterminate()
        first = dictionary.get(b"First")
        if type(first) is not int or first < 0:
            raise _Indeterminate()
        try:
            parsed = self._read_object_stream(dictionary, span, first)
        except _Indeterminate as exc:
            # Object streams are encrypted with the document's strings and
            # streams (cross-reference streams never are). Under a security
            # handler, bytes no decoder or header could hold are ciphertext;
            # anything else is a malformed structure.
            if self._ciphertext(exc, dictionary, span, first) and self._encrypted(span[1] - span[0]):
                raise _EncryptedStream() from None
            raise
        self.object_streams[number] = parsed
        return parsed

    def _ciphertext(self, exc: Exception, dictionary: Dict[bytes, Any], span: Tuple[int, int], first: int) -> bool:
        # Flate data that zlib rejects, or a stored stream whose header holds
        # a byte no header contains.
        if isinstance(exc, _Undecodable):
            # Its decode parameters are not encrypted, so they must be ones
            # the counter reads.
            try:
                _unpredict(b"", _single(dictionary.get(b"DecodeParms")), self.spend)
            except _Indeterminate:
                return False
            return True
        if dictionary.get(b"Filter") is not None or dictionary.get(b"DecodeParms") is not None:
            return False
        start, stop = span
        return bool(self.buf[start : min(stop, start + first)].translate(None, _HEADER_BYTES))

    def _encrypted(self, size: int) -> bool:
        # The document's handler opens with the empty user password, and an
        # object stream of `size` bytes is shaped as its ciphertext (AES: a
        # 16-byte IV and whole blocks). Anything else, including a handler
        # whose streams are /Identity, is no encrypted document.
        cipher = self.stream_cipher()
        return cipher == b"RC4" or (cipher == b"AES" and size >= 32 and size % 16 == 0)

    def stream_cipher(self) -> Optional[bytes]:
        # The newest trailer names a /Standard security handler, an /Encrypt
        # dictionary object (never inside an object stream, ISO 32000-1
        # 7.5.7), that the empty user password opens: its stream cipher.
        # Its reference, cross-reference entry and object header agree on the
        # object number and generation.
        if not isinstance(self.encrypt, _Ref) or self.newest_trailer < 0:
            return None
        try:
            trailer, _ = self._plain_object(self.newest_trailer)
            reference = trailer.get(b"Encrypt") if isinstance(trailer, dict) else None
            if not isinstance(reference, _PlainRef) or reference.number != int(self.encrypt):
                return None
            kind, offset, generation = self._entry(reference.number)
            if kind != 1 or generation != reference.generation:
                return None
            handler, end = self._plain_object(offset, reference)
            if self._keyword(self.buf, end, len(self.buf))[0] != b"endobj":
                return None
        except _Indeterminate:
            return None
        identifiers = trailer.get(b"ID") if isinstance(trailer, dict) else None
        first_id = identifiers[0] if isinstance(identifiers, list) and len(identifiers) == 2 else None
        return _stream_cipher(handler, first_id)

    def _plain_object(self, offset: int, expected: Optional[_PlainRef] = None) -> Tuple[Any, int]:
        # A value read whole, after its "n g obj" header (comments may sit
        # between its tokens) when it has one; `expected` requires that header.
        buf, pos = self.buf, offset
        words: List[bytes] = []
        end = min(len(buf), offset + _PDF_PLAIN_WINDOW)
        while len(words) < 3 and (match := _PLAIN_TOKEN.match(buf, pos, end)) and match.lastindex in (None, 4):
            self.spend()
            self.charge(match.end() - pos)
            pos = match.end()
            if match.lastindex == 4:
                words.append(match.group(4))
        if not words and expected is None:
            return self._plain_value(offset)
        numbers = [word.removeprefix(b"+") for word in words[:2]]
        if words[2:] != [b"obj"] or not all(number.isdigit() and len(number) <= 10 for number in numbers):
            raise _Indeterminate()
        if expected is not None and (int(numbers[0]), int(numbers[1])) != expected:
            raise _Indeterminate()
        return self._plain_value(pos)

    def _plain_value(self, pos: int) -> Tuple[Any, int]:
        """One complete value at `pos` with every entry and string kept, read
        within _PDF_PLAIN_WINDOW bytes (and the token and scan budgets): only
        the security-handler dictionary and the trailer naming it."""
        buf = self.buf
        end = min(len(buf), pos + _PDF_PLAIN_WINDOW)
        stack: List[Tuple[bool, List[Any]]] = []
        while pos < end:
            self.spend()
            match = _PLAIN_TOKEN.match(buf, pos, end)
            if match is None:
                raise _Indeterminate()
            self.charge(match.end() - pos)
            pos = match.end()
            kind = match.lastindex
            item: Any
            if kind is None:
                continue
            if kind == 1:
                item = _name(match.group(1))
            elif kind == 3:
                digits = bytes(match.group(3)).translate(None, b"\x00\t\n\f\r ")
                item = _String(bytes.fromhex((digits + b"0" * (len(digits) % 2)).decode("ascii")))
            elif kind == 4:
                word = match.group(4)
                items = stack[-1][1] if stack else []
                if word == b"R":
                    if len(items) < 2 or type(items[-1]) is not int or type(items[-2]) is not int or min(items[-2:]) < 0:
                        raise _Indeterminate()
                    items[-2:] = [_PlainRef(items[-2], items[-1])]
                    continue
                if word in _STRUCTURE_KEYWORDS:
                    raise _Indeterminate()
                digits = word[1:] if word[:1] in b"+-" else word
                item = int(word) if digits.isdigit() and len(digits) <= _PDF_MAX_INT_DIGITS else _PLAIN_WORDS.get(word, _OTHER)
            elif match.group(2) == b"(":
                item, pos = self._literal(pos, end)
            elif match.group(2) in (b"<<", b"["):
                if len(stack) >= _PDF_MAX_DEPTH:
                    raise _Indeterminate()
                stack.append((match.group(2) == b"<<", []))
                continue
            else:
                if not stack or stack[-1][0] != (match.group(2) == b">>"):
                    raise _Indeterminate()
                is_dict, items = stack.pop()
                item = _plain_dict(items) if is_dict else items
            if not stack:
                return item, pos
            stack[-1][1].append(item)
        raise _Indeterminate()

    def _literal(self, pos: int, end: int) -> Tuple[_String, int]:
        # A literal string's bytes (ISO 32000-1 7.3.4.2), after its "(".
        out = bytearray()
        depth = 1
        while pos < end:
            self.spend()
            match = _LITERAL_PART.match(self.buf, pos, end)
            if match is None:  # unreachable: one alternative takes any other byte
                raise _Indeterminate()
            self.charge(match.end() - pos)
            pos = match.end()
            escape, paren = match.group(1, 2)
            if escape is not None:
                octal = escape[:1] in b"01234567"
                out += bytes((int(escape, 8) & 0xFF,)) if octal else _ESCAPED.get(escape, escape)
            elif paren is not None:
                depth += 1 if paren == b"(" else -1
                if not depth:
                    return _String(out), pos
                out += paren
            else:
                out += match.group(0).replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        raise _Indeterminate()

    def _read_object_stream(
        self, dictionary: Dict[bytes, Any], span: Tuple[int, int], first: int
    ) -> Tuple[bytes, "array[int]", "array[int]"]:
        content = self._decode(dictionary, span)
        if first > len(content):
            raise _Indeterminate()
        # A number past 32 bits is never looked up (ISO 32000 caps them at 8,388,607).
        numbers, offsets = array("i"), array("i")
        previous = first
        at = 0
        while True:
            self.spend()
            match = _HEADER_PAIR.match(content, at, first)
            if match is None:
                break
            self.charge(match.end() - at)
            at = match.end()
            number_token, offset_token = match.group(1, 2)
            if max(len(number_token), len(offset_token)) > _PDF_MAX_INT_DIGITS:
                raise _Indeterminate()
            # Offsets increase (ISO 32000 7.5.7), so each object runs to the next one's.
            position = first + int(offset_token)
            if position > len(content) or position < previous:
                raise _Indeterminate()
            previous = position
            numbers.append(held if (held := int(number_token)) < 2**31 else -1)
            offsets.append(position)
        space = _HEADER_SPACE.match(content, at, first)
        if space is None or space.end() != first:
            raise _Indeterminate()
        return content, numbers, offsets

    def _held_object(self, stream: int, index: int, number: int) -> Optional[_PdfObject]:
        content, numbers, offsets = self._object_stream(stream)
        # The cross-reference entry names the object's index in the stream
        # (ISO 32000-1 7.5.8.3), and the header must list the object there.
        self.spend()
        if index >= len(numbers) or numbers[index] != number:
            raise _Indeterminate()
        stop = offsets[index + 1] if index + 1 < len(offsets) else len(content)
        try:
            value, _ = self._read_value(content, offsets[index], stop)
        except _Indeterminate:
            return None  # an unreadable object is no page-tree node
        return _pdf_object(value)

    # -- cross-reference sections ----------------------------------------------

    def load(self) -> None:
        buf = self.buf
        at = buf.rfind(b"startxref")
        match = _STARTXREF.match(buf, at) if at >= 0 else None
        if match is None or len(match.group(1)) > _PDF_MAX_INT_DIGITS:
            raise _Indeterminate()
        offset: Optional[int] = int(match.group(1))
        seen = set()
        while offset is not None:
            if offset in seen:
                raise _Indeterminate()  # a /Prev cycle
            seen.add(offset)
            if len(seen) > _PDF_MAX_XREF_SECTIONS:
                raise _WorkLimit("pdf-xref-sections", _PDF_MAX_XREF_SECTIONS)
            section, trailer = self._section(offset)
            self.sections.append(section)
            if len(self.sections) == 1:
                self.encrypt = trailer.get(b"Encrypt")
                self.newest_trailer = self.trailer_at
            root = trailer.get(b"Root")
            if self.root is None and isinstance(root, _Ref):
                self.root = int(root)
            previous = trailer.get(b"Prev")
            if previous is not None and (type(previous) is not int or previous < 0):
                raise _Indeterminate()
            offset = previous

    def _section(self, offset: int) -> Tuple[Union[_TableSection, "_StreamSection"], Dict[bytes, Any]]:
        buf = self.buf
        keyword = _XREF_KEYWORD.match(buf, offset) if 0 <= offset < len(buf) else None
        if keyword is None:
            self.trailer_at = offset
            return self._stream_section(offset)
        self.charge(keyword.end() - offset)
        subsections: List[Tuple[int, int, int, int]] = []
        pos = keyword.end()
        while True:
            self.spend()
            header = _XREF_SUBSECTION.match(buf, pos)
            if header is None:
                break
            self.charge(header.end() - pos)
            start, count = int(header.group(1)), int(header.group(2))
            pos = header.end()
            if not count:
                continue  # an empty subsection locates nothing and is not kept
            first = _XREF_ENTRY.match(buf, pos)
            if first is None:
                raise _Indeterminate()
            size = first.end() - first.start()
            self.keep_subsection()
            subsections.append((start, count, pos, size))
            pos += count * size
            if pos > len(buf):
                raise _Indeterminate()
        word, pos = self._keyword(buf, pos, len(buf))
        if word != b"trailer":
            raise _Indeterminate()
        trailer_at = pos
        trailer, _ = self._read_value(buf, pos, len(buf))
        if not isinstance(trailer, dict):
            raise _Indeterminate()
        section = _TableSection(buf, subsections)
        hybrid = trailer.get(b"XRefStm")
        if hybrid is not None:
            if type(hybrid) is not int or hybrid < 0:
                raise _Indeterminate()
            section.hybrid, _ = self._stream_section(hybrid)
        self.trailer_at = trailer_at
        return section, trailer

    def _stream_section(self, offset: int) -> Tuple["_StreamSection", Dict[bytes, Any]]:
        dictionary, span = self._indirect(None, offset)
        if span is None or dictionary.get(b"Type") != b"XRef":
            raise _Indeterminate()
        widths = dictionary.get(b"W")
        size = dictionary.get(b"Size")
        if type(size) is not int or size < 0 or not isinstance(widths, _PdfArray) or widths.numbers is None or len(widths.numbers) != 3:
            raise _Indeterminate()
        if any(not 0 <= width <= 8 for width in widths.numbers) or not widths.numbers[1]:
            raise _Indeterminate()
        index_value = dictionary.get(b"Index")
        if index_value is None:
            index = array("q", (0, size))
        elif (
            isinstance(index_value, _PdfArray)
            and index_value.numbers is not None
            and len(index_value.numbers) % 2 == 0
            and min(index_value.numbers, default=0) >= 0
        ):
            index = index_value.numbers
        else:
            raise _Indeterminate()
        rows = self._decode(dictionary, span)
        first, second, third = widths.numbers
        return _StreamSection(rows, (first, second, third), index, self.keep_subsection), dictionary

    # -- the page tree -----------------------------------------------------------

    def page_count(self, stop_after: Optional[int] = None) -> int:
        self.load()
        if self.root is None:
            raise _Indeterminate()
        catalog = self.object(self.root)
        if catalog is None or catalog.type != b"Catalog" or catalog.pages is None:
            raise _Indeterminate()
        pages = catalog.pages
        top = self.object(pages)
        if top is None or top.type != b"Pages":
            raise _Indeterminate()
        if stop_after is not None and (top.count or 0) > stop_after:
            return top.count or 0
        pending = array("q", (pages,))
        seen = set()
        leaves = 0
        while pending:
            self.spend()
            number = pending.pop()
            if number in seen:  # a cycle or a shared node: not a tree
                raise _Indeterminate()
            seen.add(number)
            node = self.object(number)
            if node is None:
                raise _Indeterminate()
            if node.type == b"Page":
                leaves += 1
                if stop_after is not None and leaves > stop_after:
                    return leaves
                continue
            if node.type != b"Pages":
                raise _Indeterminate()
            kids = node.kids
            if kids is None and node.kids_ref is not None:
                # /Kids held in an array object of its own.
                held = self.object(node.kids_ref)
                kids = held.refs if held is not None else None
            if kids is None:
                raise _Indeterminate()
            pending.extend(kids)
        # An understated /Count cannot hide pages, nor can an overstated one be ignored.
        return max(leaves, top.count or 0)


def count_pdf_pages(data: bytes, stop_after: Optional[int] = None) -> Optional[int]:
    """Counts a PDF's pages without rendering it, or returns None when unsure.

    The count is that of the page tree under the catalog the newest trailer
    (or cross-reference stream) names, read as a PDF reader reads it: each
    object at the offset of its newest cross-reference entry (classic tables,
    cross-reference streams and hybrid files, along /Prev), or inside the
    object stream that entry names, with /Kids held in array objects followed.
    It is the larger of the tree's leaves and its declared `/Count`. With
    `stop_after`, counting stops as soon as the count is known to exceed it
    (a declared `/Count`, or the leaves found so far), and that partial count
    is returned.

    Raises ProcessingLimitError when counting needs more work than its budgets
    allow (decoded stream bytes, syntax tokens, bytes examined, kept
    cross-reference subsections, or chained cross-reference sections): the same document is refused the same way every time, so it is
    over a limit, not merely uncountable. Otherwise nothing is raised: None
    means the structure cannot be resolved (no usable cross-reference data or
    catalog, a free or missing object, a cycle, nesting too deep, an
    unsupported filter or predictor, unreadable syntax, or encryption FileFn
    cannot check the empty user password opens), and the caller must not rely
    on a count.
    """
    return preflight_pdf_pages(data, stop_after)[0]


def preflight_pdf_pages(data: bytes, stop_after: Optional[int] = None) -> Tuple[Optional[int], bool]:
    """`count_pdf_pages`, and whether a None count is only for want of a key.

    The flag is true when counting stopped at an object stream holding bytes
    no decoder or header could (Flate data zlib rejects, or a stored header
    with a byte no header contains, and shaped as that cipher's ciphertext) in
    a document whose newest trailer names an `/Encrypt` dictionary object for
    the `/Standard` security handler, with a supported, consistent cipher,
    that the empty user password opens (revision 6 only with the optional
    `cryptography` extra): its page tree is encrypted, as in a
    permission-protected PDF, not unresolvable, and only a decoder that
    decrypts it can count its pages. It is false for every other result,
    including any other security handler or a real user password. A
    document whose newest trailer has an `/Encrypt` entry is counted the same
    way, but unless that handler passes the same check (or the count is over
    `stop_after`) its count is None: it is never left to the opener.
    """
    document = _PdfDocument(data)
    try:
        pages = document.page_count(stop_after)
        # An encrypted document whose page tree is readable is opened only
        # under the same handler check; one known to be over the ceiling is
        # refused whatever its handler.
        if document.encrypt is not None and (stop_after is None or pages <= stop_after) and document.stream_cipher() is None:
            return None, False
        return pages, False
    except _WorkLimit as exc:
        work_limit = exc
    except _EncryptedStream:
        return None, True
    except Exception:  # _Indeterminate, or anything a malformed document provokes
        return None, False
    raise ProcessingLimitError(work_limit.limit, work_limit.maximum)
