"""FILE-74: bounded processing input (bytes, pixels, PDF pages) and terminal rejections."""

from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import io
import struct
import sys
import threading
import time
import tracemalloc
import warnings
import zlib
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest
from PIL import Image, ImageFile
from pydantic import ValidationError

from filefn.processing import (
    DEFAULT_MAX_ARTIFACT_BYTES,
    DEFAULT_MAX_PDF_PAGES,
    DEFAULT_MAX_SOURCE_BYTES,
    INPUT_TOO_LARGE_ERROR,
    MAX_INPUT_PIXELS,
    ProcessingLimitError,
    create_compression_processor,
    create_image_transform_processor,
    create_pdf_preview_processor,
    create_thumbnail_processor,
)
from filefn.processing.limits import (
    _STANDARD_PADDING,
    RefusalRecorder,
    count_pdf_pages,
    ensure_pixels_within,
    open_image_within_limits,
    preflight_pdf_pages,
    recording_refusals,
)
from filefn.processing.processors.pdf_preview import PdfPreviewProcessor
from filefn.processing.types import (
    ImageTransformConfig,
    ImageTransformOperation,
    PdfPreviewConfig,
    ResizeOptions,
    ThumbnailConfig,
    ThumbnailSize,
)
from filefn.server import create_event_emitter
from filefn.server.core import ProcessingConfig
from filefn.server.processing import service as processing_service
from filefn.server.processing.service import (
    ProcessingServiceConfig,
    ProcessorInput,
    ProcessorOutputArtifact,
    ProcessorResult,
    create_processing_service,
)

SOURCE_KEY = "tenant-a/user-a/file-a/version-a-source.bin"


class FakeDB:
    def __init__(self) -> None:
        self.rows: Dict[str, List[Dict[str, Any]]] = {}

    async def find_one(self, model: str, where: Any = None, namespace: Any = None) -> Optional[Dict[str, Any]]:
        for row in self.rows.get(model, []):
            if all(row.get(c["field"]) == c["value"] for c in where or []):
                return dict(row)
        return None

    async def create(self, model: str, data: Dict[str, Any], namespace: Any = None) -> Dict[str, Any]:
        self.rows.setdefault(model, []).append(dict(data))
        return dict(data)

    async def update(self, model: str, where: Any, data: Dict[str, Any], namespace: Any = None) -> None:
        raise AssertionError("not expected")


class ChunkedStorage:
    """Serves the source in fixed chunks and records how far each read got."""

    def __init__(self, chunks: List[bytes], fail_open: bool = False) -> None:
        self.chunks = chunks
        self.fail_open = fail_open
        self.opens = 0
        self.chunks_served = 0
        self.closed = False
        self.put_calls: List[str] = []

    async def open_download_stream(self, key: str, target: Optional[str] = None) -> Any:
        self.opens += 1
        if self.fail_open:
            raise ConnectionError("storage unavailable")
        storage = self

        async def stream() -> Any:
            try:
                for chunk in storage.chunks:
                    storage.chunks_served += 1
                    yield chunk
            finally:
                storage.closed = True

        return stream()

    async def put_object(self, key: str, data: Any, metadata: Any = None, target: Any = None) -> Dict[str, Any]:
        self.put_calls.append(key)
        return {"key": key}


class DecodingProcessor:
    """Stands in for a decoder: records what reached it and publishes one artifact."""

    def __init__(self, name: str = "decoder", swallow: bool = False) -> None:
        self.name = name
        self.supportedMimeTypes = ["*/*"]
        self.decoded: List[int] = []
        self.swallow = swallow

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        try:
            data = await get_data()
        except ProcessingLimitError:
            if not self.swallow:
                raise
            data = b"made-up"
        self.decoded.append(len(data))
        return ProcessorResult(
            success=True,
            artifacts=[
                ProcessorOutputArtifact(
                    kind=f"{self.name}-out",
                    data=b"out",
                    mimeType="application/octet-stream",
                    storageKey=f"{input.storageKey}.{self.name}",
                )
            ],
        )


class NoReadProcessor:
    name = "no-read"
    supportedMimeTypes = ["*/*"]

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        return ProcessorResult(success=False, artifacts=[], error="FILEFN_PROCESSING_OCR_PROVIDER_REQUIRED")


def _input(size: int, mime_type: str = "application/octet-stream") -> ProcessorInput:
    return ProcessorInput(
        fileId="file_1",
        versionId="ver_1",
        storageKey=SOURCE_KEY,
        mimeType=mime_type,
        size=size,
        fileName="source.bin",
    )


def _service(storage: ChunkedStorage, processors: List[Any], **config: Any) -> Any:
    events = create_event_emitter()
    seen: List[Any] = []
    events.on("processing.completed", seen.append)
    events.on("processing.failed", seen.append)
    service = create_processing_service(
        ProcessingServiceConfig(db=FakeDB(), storage=storage, events=events, processors=processors, **config)
    )
    service.seen_events = seen
    return service


def _ctx() -> Any:
    return SimpleNamespace(principalId="user_1", tenantId="org_1", requestId="req_1")


# --- Source bytes -----------------------------------------------------------


@pytest.mark.asyncio
async def test_a_source_of_exactly_the_byte_limit_is_read_whole_and_processed() -> None:
    storage = ChunkedStorage([b"a" * 4, b"b" * 4, b"c" * 2])
    decoder = DecodingProcessor()
    service = _service(storage, [decoder], max_file_bytes=10)

    result = await service.run_processing(_input(10), _ctx())

    assert decoder.decoded == [10]
    assert storage.put_calls == [f"{SOURCE_KEY}.decoder"]
    assert result == {"artifactsCreated": 1, "errors": [], "rejections": [], "retryable": False}
    assert [event.type for event in service.seen_events] == ["processing.completed"]


@pytest.mark.asyncio
async def test_a_chunked_source_one_byte_over_the_limit_never_reaches_a_decoder_or_storage() -> None:
    # The declared size is within the limit; only the bytes actually read are over it.
    storage = ChunkedStorage([b"a" * 4, b"b" * 4, b"c" * 3, b"d" * 4, b"e" * 4])
    first, second = DecodingProcessor("first"), DecodingProcessor("second")
    service = _service(storage, [first, second], max_file_bytes=10)

    result = await service.run_processing(_input(10), _ctx())

    assert first.decoded == [] and second.decoded == []
    assert storage.put_calls == []
    # The read stopped at the chunk that crossed the limit, the stream was
    # closed, and the second processor did not open the source again.
    assert storage.chunks_served == 3 and storage.closed is True
    assert storage.opens == 1
    assert result["artifactsCreated"] == 0
    assert result["errors"] == []
    assert result["retryable"] is False
    assert [r.split(":")[0] for r in result["rejections"]] == ["first", "second"]
    assert all(INPUT_TOO_LARGE_ERROR in r for r in result["rejections"])
    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


@pytest.mark.asyncio
async def test_a_declared_size_over_the_limit_is_refused_before_storage_is_opened() -> None:
    storage = ChunkedStorage([b"x"])
    decoder = DecodingProcessor()
    service = _service(storage, [decoder], max_file_bytes=10)

    result = await service.run_processing(_input(11), _ctx())

    assert storage.opens == 0 and decoder.decoded == []
    assert result["retryable"] is False and len(result["rejections"]) == 1


@pytest.mark.asyncio
async def test_a_processor_that_swallows_the_refusal_publishes_nothing() -> None:
    storage = ChunkedStorage([b"a" * 11])
    swallowing = DecodingProcessor("swallowing", swallow=True)
    service = _service(storage, [swallowing], max_file_bytes=10)

    result = await service.run_processing(_input(5), _ctx())

    assert storage.put_calls == []
    assert result["artifactsCreated"] == 0 and len(result["rejections"]) == 1


class WrappingProcessor:
    """Reads the source and turns any failure into its own exception type."""

    def __init__(self, chain: str) -> None:
        self.name = f"wrapping-{chain}"
        self.supportedMimeTypes = ["*/*"]
        self.chain = chain

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        try:
            await get_data()
        except Exception as exc:
            if self.chain == "cause":
                raise RuntimeError("processor failed") from exc
            if self.chain == "context":
                raise RuntimeError("processor failed")  # noqa: B904 - the implicit context chain is under test
            raise RuntimeError("processor failed") from None
        raise AssertionError("the source should have been refused")


@pytest.mark.asyncio
@pytest.mark.parametrize("chain", ["cause", "context", "suppressed"])
async def test_a_processor_that_wraps_the_refusal_is_still_a_terminal_rejection(chain: str) -> None:
    storage = ChunkedStorage([b"a" * 11])
    service = _service(storage, [WrappingProcessor(chain)], max_file_bytes=10)

    result = await service.run_processing(_input(5), _ctx())

    assert storage.put_calls == []
    assert result["errors"] == []
    assert result["rejections"] == [f"wrapping-{chain}: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the bytes limit (over 10)"]
    assert result["retryable"] is False
    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


@pytest.mark.asyncio
async def test_a_refused_job_lists_another_processors_failure_but_is_never_retried() -> None:
    storage = ChunkedStorage([b"a" * 11])
    service = _service(storage, [DecodingProcessor(), NoReadProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(5), _ctx())

    assert len(result["rejections"]) == 1
    assert result["errors"] == ["no-read: FILEFN_PROCESSING_OCR_PROVIDER_REQUIRED"]
    assert result["retryable"] is False
    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


@pytest.mark.asyncio
async def test_a_storage_failure_stays_a_retryable_error() -> None:
    storage = ChunkedStorage([b"a"], fail_open=True)
    service = _service(storage, [DecodingProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(1), _ctx())

    assert result["rejections"] == []
    assert result["errors"] == ["decoder: storage unavailable"]
    assert result["retryable"] is True
    assert [event.type for event in service.seen_events] == ["processing.completed"]


def test_the_source_byte_limit_defaults_to_50_mib_and_rejects_invalid_values() -> None:
    assert DEFAULT_MAX_SOURCE_BYTES == 50 * 1024 * 1024
    events = create_event_emitter()
    assert ProcessingServiceConfig(db=None, storage=None, events=events).max_file_bytes == DEFAULT_MAX_SOURCE_BYTES
    assert ProcessingConfig().max_file_bytes == DEFAULT_MAX_SOURCE_BYTES
    assert ProcessingConfig(maxFileBytes=1024).max_file_bytes == 1024
    for invalid in (0, -1, True, "1024", 1.5, None):
        with pytest.raises(ValidationError):
            ProcessingServiceConfig(db=None, storage=None, events=events, max_file_bytes=invalid)
        with pytest.raises(ValidationError):
            ProcessingConfig(max_file_bytes=invalid)


def test_create_file_fn_passes_the_configured_byte_limit_to_the_processing_service() -> None:
    from filefn.server import FileFnConfig, create_file_fn

    filefn = create_file_fn(
        FileFnConfig(
            db=FakeDB(),
            storage=ChunkedStorage([]),
            processing=ProcessingConfig(maxFileBytes=2048),
        )
    )
    assert filefn.processing_service.max_file_bytes == 2048


# --- Image pixels -------------------------------------------------------------


def _png_chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def _png_header_only(width: int, height: int) -> bytes:
    """A grayscale PNG that declares its size but carries almost no pixel data."""
    return b"".join(
        [
            b"\x89PNG\r\n\x1a\n",
            _png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)),
            _png_chunk(b"IDAT", zlib.compress(b"\x00" * 4)),
            _png_chunk(b"IEND", b""),
        ]
    )


def _png(width: int = 8, height: int = 8) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (width, height), (10, 120, 200)).save(out, format="PNG")
    return out.getvalue()


@pytest.fixture
def decoder_spy(monkeypatch: pytest.MonkeyPatch) -> Dict[str, Any]:
    """Records every full Pillow decode; header-only fixtures are not decoded for real."""
    original = ImageFile.ImageFile.load
    spy: Dict[str, Any] = {"sizes": []}

    def load(self: Any) -> Any:
        spy["sizes"].append(self.size)
        if self.size[0] * self.size[1] > 1_000_000:
            raise OSError("decoder spy: large fixture is not decoded")
        return original(self)

    monkeypatch.setattr(ImageFile.ImageFile, "load", load)
    return spy


async def _thumbnail(data: bytes) -> Any:
    async def get_data() -> bytes:
        return data

    processor = create_thumbnail_processor(ThumbnailConfig(sizes=[ThumbnailSize(name="s", width=4, height=4)]))
    return await processor.process(_input(len(data), "image/png"), get_data)


async def _transform(data: bytes) -> Any:
    async def get_data() -> bytes:
        return data

    processor = create_image_transform_processor(
        ImageTransformConfig(operations=[ImageTransformOperation(operation="resize", options=ResizeOptions(width=4, height=4))])
    )
    return await processor.process(_input(len(data), "image/png"), get_data)


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
async def test_an_image_over_the_pixel_ceiling_is_refused_from_its_header(run: Any, decoder_spy: Dict[str, Any]) -> None:
    assert MAX_INPUT_PIXELS == 100_000_000
    result = await run(_png_header_only(10_001, 10_000))

    assert result.success is False
    assert result.error == INPUT_TOO_LARGE_ERROR
    assert result.artifacts == []
    assert decoder_spy["sizes"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
async def test_an_image_past_pillows_bomb_threshold_is_the_same_terminal_refusal(
    run: Any, decoder_spy: Dict[str, Any]
) -> None:
    result = await run(_png_header_only(20_000, 20_000))

    assert (result.success, result.error, decoder_spy["sizes"]) == (False, INPUT_TOO_LARGE_ERROR, [])


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
async def test_an_image_of_exactly_the_pixel_ceiling_reaches_the_decoder(run: Any, decoder_spy: Dict[str, Any]) -> None:
    result = await run(_png_header_only(10_000, 10_000))

    assert decoder_spy["sizes"][:1] == [(10_000, 10_000)]
    assert result.error != INPUT_TOO_LARGE_ERROR


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
async def test_a_small_valid_image_is_still_processed(run: Any, decoder_spy: Dict[str, Any]) -> None:
    result = await run(_png())

    assert result.success is True and len(result.artifacts) == 1
    if run is _thumbnail:
        assert result.artifacts[0].metadata["renderMode"] == "image-rasterized"


@pytest.mark.asyncio
async def test_a_service_job_over_the_pixel_ceiling_is_terminal_and_publishes_nothing(decoder_spy: Dict[str, Any]) -> None:
    data = _png_header_only(10_001, 10_000)
    storage = ChunkedStorage([data])
    service = _service(storage, [create_thumbnail_processor()])

    result = await service.run_processing(_input(len(data), "image/png"), _ctx())

    assert storage.put_calls == []
    assert result["rejections"] == [f"thumbnail: {INPUT_TOO_LARGE_ERROR}"]
    assert result["retryable"] is False
    assert [event.type for event in service.seen_events] == ["processing.failed"]


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
async def test_a_host_that_makes_pillows_bomb_warning_an_error_gets_the_same_terminal_refusal(
    run: Any, decoder_spy: Dict[str, Any]
) -> None:
    # 90 million pixels: within the FileFn ceiling, above Pillow's warning
    # threshold. The host's warning policy is kept as it is, so where it makes
    # the warning an error the image is refused, as the pixel limit and never
    # as a decoder failure.
    assert Image.MAX_IMAGE_PIXELS is not None and 10_000 * 9_000 > Image.MAX_IMAGE_PIXELS
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        host_filters = list(warnings.filters)
        within = await run(_png_header_only(10_000, 9_000))
        over = await run(_png_header_only(10_001, 10_000))
        assert warnings.filters == host_filters

    assert (within.success, within.error, within.artifacts) == (False, INPUT_TOO_LARGE_ERROR, [])
    assert (over.success, over.error, over.artifacts) == (False, INPUT_TOO_LARGE_ERROR, [])
    assert decoder_spy["sizes"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
async def test_an_image_in_an_unsupported_format_never_reaches_its_pillow_loader(
    run: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from PIL import IcoImagePlugin

    ico = io.BytesIO()
    Image.new("RGB", (16, 16), (1, 2, 3)).save(ico, format="ICO")
    opened: List[Any] = []
    original = IcoImagePlugin.IcoImageFile._open

    def spy_open(self: Any) -> None:
        opened.append(True)
        original(self)

    monkeypatch.setattr(IcoImagePlugin.IcoImageFile, "_open", spy_open)
    # Declared as PNG; Pillow alone would pick the ICO loader from the bytes.
    result = await run(ico.getvalue())

    assert opened == []
    assert not any(artifact.metadata.get("renderMode") == "image-rasterized" for artifact in result.artifacts)


def _webp_header_only(width: int, height: int) -> bytes:
    """A VP8X WebP header that declares a canvas size and nothing else."""
    chunk = b"\x00\x00\x00\x00" + (width - 1).to_bytes(3, "little") + (height - 1).to_bytes(3, "little")
    body = b"WEBP" + b"VP8X" + struct.pack("<I", len(chunk)) + chunk
    return b"RIFF" + struct.pack("<I", len(body)) + body


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
async def test_a_webp_canvas_over_the_ceiling_is_refused_before_pillow_allocates_it(
    run: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from PIL import WebPImagePlugin

    opened: List[Any] = []
    original = WebPImagePlugin.WebPImageFile._open

    def spy_open(self: Any) -> None:
        opened.append(True)
        original(self)

    monkeypatch.setattr(WebPImagePlugin.WebPImageFile, "_open", spy_open)
    over = await run(_webp_header_only(10_001, 10_000))
    assert (over.success, over.error, over.artifacts, opened) == (False, INPUT_TOO_LARGE_ERROR, [], [])

    at_limit = await run(_webp_header_only(10_000, 10_000))
    assert at_limit.error != INPUT_TOO_LARGE_ERROR
    assert opened == [True]


# --- PDF pages ----------------------------------------------------------------


def _pillow_pdf(pages: int) -> bytes:
    out = io.BytesIO()
    blank = [Image.new("L", (1, 1), 255) for _ in range(pages)]
    blank[0].save(out, format="PDF", save_all=True, append_images=blank[1:])
    return out.getvalue()


def _held(objects: List[Any]) -> Any:
    """An object stream's content, its /First, and the objects it holds."""
    header = b""
    body = b""
    for number, text in objects:
        header += b"%d %d " % (number, len(body))
        body += text + b"\n"
    return header + body, len(header), [number for number, _ in objects]


def _up_rows(rows: bytes, width: int) -> bytes:
    """Rows encoded with the PNG "Up" predictor, as cross-reference streams usually are."""
    out = b""
    previous = bytes(width)
    for at in range(0, len(rows), width):
        row = rows[at : at + width]
        out += b"\x02" + bytes((value - above) & 0xFF for value, above in zip(row, previous, strict=True))
        previous = row
    return out


def _xref_stream_pdf(
    objects: Any = (),
    streams: Optional[Dict[int, Any]] = None,
    root: int = 1,
    predictor: bool = False,
    compress_xref: bool = True,
) -> bytes:
    """A PDF 1.5 document indexed by a cross-reference stream.

    `streams` maps an object stream's number to (content, first, held object
    numbers, filter name or b"" for none, extra dictionary entries). A held
    number's entry gives its position in that list as its index; a None
    position has no entry, and a (number, index) pair gives that index.
    """
    out = b"%PDF-1.5\n"
    entries: Dict[int, Any] = {}
    for number, body in objects:
        entries[number] = (1, len(out), 0)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    for number, (content, first, held, filter_name, extra) in (streams or {}).items():
        for index, inner in enumerate(held):
            if isinstance(inner, tuple):
                inner, index = inner
            if inner is not None:
                entries[inner] = (2, number, index)
        payload = zlib.compress(content) if b"/FlateDecode" in filter_name else content
        filter_entry = b"/Filter %s " % filter_name if filter_name else b""
        entries[number] = (1, len(out), 0)
        out += (
            b"%d 0 obj\n<< /Type /ObjStm /N %d /First %d %s%s/Length %d >>\nstream\n"
            % (number, len(held), first, filter_entry, extra, len(payload))
            + payload
            + b"\nendstream\nendobj\n"
        )
    xref_number = max(entries, default=0) + 1
    entries[xref_number] = (1, len(out), 0)
    rows = b"".join(struct.pack(">BII", *entries.get(number, (0, 0, 0))) for number in range(xref_number + 1))
    entries_data = _up_rows(rows, 9) if predictor else rows
    data = zlib.compress(entries_data) if compress_xref else entries_data
    parms = b"/DecodeParms << /Columns 9 /Predictor 12 >> " if predictor else b""
    flate = b"/Filter /FlateDecode " if compress_xref else b""
    xref_at = len(out)
    return (
        out
        + b"%d 0 obj\n<< /Type /XRef /Size %d /W [ 1 4 4 ] /Root %d 0 R %s%s/Length %d >>\nstream\n"
        % (xref_number, xref_number + 1, root, flate, parms, len(data))
        + data
        + b"\nendstream\nendobj\nstartxref\n%d\n%%%%EOF\n" % xref_at
    )


def _object_stream_pdf(
    page_count: int, declared_count: int, filter_name: bytes = b"/FlateDecode", predictor: bool = False, extra: bytes = b""
) -> bytes:
    """Catalog, page tree and pages all live in one compressed object stream."""
    kids = b" ".join(b"%d 0 R" % (3 + index) for index in range(page_count))
    objects = [
        (1, b"<< /Type /Catalog /Pages 2 0 R >>"),
        (2, b"<< /Type /Pages /Count %d /Kids [ %s ] >>" % (declared_count, kids)),
    ] + [(3 + index, b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>") for index in range(page_count)]
    content, first, held = _held(objects)
    return _xref_stream_pdf(streams={10_000: (content, first, held, filter_name, extra)}, predictor=predictor)


def test_pdf_pages_are_counted_from_the_page_tree_and_page_objects() -> None:
    assert count_pdf_pages(_pillow_pdf(3)) == 3
    assert count_pdf_pages(_object_stream_pdf(4, 4)) == 4
    # Neither an understated /Count nor hidden leaves let a document pass.
    assert count_pdf_pages(_object_stream_pdf(4, 1)) == 4
    assert count_pdf_pages(_object_stream_pdf(1, 7)) == 7
    # An incremental update that rewrites a page object counts it once.
    original = _pillow_pdf(2)
    updated = original + b"\n1 0 obj<<\n/Type /Page\n/Parent 8 0 R\n>>endobj\n%%EOF\n"
    assert count_pdf_pages(updated) == 2
    # Unknown: no page tree, or an object stream it cannot inflate.
    assert count_pdf_pages(b"%PDF-bad-but-usable-for-placeholder") is None
    assert count_pdf_pages(_object_stream_pdf(2, 2, b"/LZWDecode")) is None


@pytest.fixture
def render_spy(monkeypatch: pytest.MonkeyPatch) -> List[Any]:
    calls: List[Any] = []
    original = PdfPreviewProcessor._render_preview

    def render(self: Any, pdf_data: bytes, size: Any) -> Any:
        calls.append(size.name)
        return original(self, pdf_data, size)

    monkeypatch.setattr(PdfPreviewProcessor, "_render_preview", render)
    return calls


async def _pdf_preview(data: bytes, config: Optional[PdfPreviewConfig] = None) -> Any:
    async def get_data() -> bytes:
        return data

    processor = create_pdf_preview_processor(config)
    return await processor.process(_input(len(data), "application/pdf"), get_data)


@pytest.mark.asyncio
async def test_a_pdf_of_exactly_the_default_page_ceiling_is_previewed(render_spy: List[Any]) -> None:
    assert DEFAULT_MAX_PDF_PAGES == 100
    result = await _pdf_preview(_pillow_pdf(100))

    assert result.success is True and len(result.artifacts) == 3
    assert render_spy == ["small", "medium", "large"]


@pytest.mark.asyncio
async def test_a_pdf_one_page_over_the_default_ceiling_is_refused_before_rasterization(render_spy: List[Any]) -> None:
    result = await _pdf_preview(_pillow_pdf(101))

    assert (result.success, result.error, result.artifacts) == (False, INPUT_TOO_LARGE_ERROR, [])
    assert render_spy == []


@pytest.mark.asyncio
async def test_the_page_ceiling_is_configurable_and_counts_pages_hidden_in_object_streams(render_spy: List[Any]) -> None:
    config = PdfPreviewConfig(maxPages=3)

    assert (await _pdf_preview(_pillow_pdf(3), config)).success is True
    assert (await _pdf_preview(_pillow_pdf(4), config)).error == INPUT_TOO_LARGE_ERROR
    assert (await _pdf_preview(_object_stream_pdf(4, 1), config)).error == INPUT_TOO_LARGE_ERROR
    assert render_spy == ["small", "medium", "large"]


@pytest.mark.asyncio
async def test_a_pdf_whose_pages_cannot_be_counted_gets_a_placeholder_without_rasterization(render_spy: List[Any]) -> None:
    for data in (b"%PDF-bad-but-usable-for-placeholder", _object_stream_pdf(2, 2, b"/LZWDecode")):
        result = await _pdf_preview(data)
        assert result.success is True
        assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"placeholder"}
    assert render_spy == []


@pytest.mark.asyncio
async def test_a_service_job_over_the_page_ceiling_is_terminal_and_publishes_nothing(render_spy: List[Any]) -> None:
    data = _pillow_pdf(101)
    storage = ChunkedStorage([data[:1000], data[1000:]])
    service = _service(storage, [create_pdf_preview_processor()])

    result = await service.run_processing(_input(len(data), "application/pdf"), _ctx())

    assert storage.put_calls == [] and render_spy == []
    assert result["rejections"] == [f"pdf-preview: {INPUT_TOO_LARGE_ERROR}"]
    assert result["retryable"] is False


def test_the_page_ceiling_rejects_invalid_values() -> None:
    assert PdfPreviewConfig().maxPages == 100
    for invalid in (0, -1, True, "5", 2.5, None):
        with pytest.raises(ValidationError):
            PdfPreviewConfig(maxPages=invalid)


# --- PDF page counting: structure, bounded work ---------------------------------


def _xref_table(offsets: Dict[int, int]) -> bytes:
    size = max(offsets, default=0) + 1
    rows = [b"0000000000 65535 f \n"] + [
        b"%010d 00000 n \n" % offsets[number] if number in offsets else b"0000000000 00000 f \n" for number in range(1, size)
    ]
    return b"xref\n0 %d\n" % size + b"".join(rows)


def _classic_pdf(objects: List[Any], trailer: bytes = b"<< /Root 1 0 R >>") -> bytes:
    """A PDF from (number, body) objects, with a cross-reference table; a body
    may carry its own stream, and a later object of the same number is the
    one the table lists."""
    out = b"%PDF-1.4\n"
    offsets: Dict[int, int] = {}
    for number, body in objects:
        offsets[number] = len(out)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    return out + _xref_table(offsets) + b"trailer\n" + trailer + b"\nstartxref\n%d\n%%%%EOF\n" % len(out)


def _append_revision(document: bytes, objects: List[Any], root: int = 1) -> bytes:
    """An incremental update: new object revisions, their cross-reference
    section, and a trailer naming the catalog and the previous section."""
    previous = int(document[document.rfind(b"startxref") + len(b"startxref") :].split()[0])
    out = document
    offsets: Dict[int, int] = {}
    for number, body in objects:
        offsets[number] = len(out)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    rows = b"".join(b"%d 1\n%010d 00000 n \n" % (number, offset) for number, offset in sorted(offsets.items()))
    return out + b"xref\n" + rows + b"trailer\n<< /Root %d 0 R /Prev %d >>\nstartxref\n%d\n%%%%EOF\n" % (root, previous, len(out))


def _raw_object_pdf(raw: bytes) -> bytes:
    """A PDF whose catalog entry points at `raw`, whatever it holds."""
    out = b"%PDF-1.4\n"
    offset = len(out)
    out += raw + b"\nendobj\n"
    return out + _xref_table({1: offset}) + b"trailer\n<< /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % len(out)


def _tree(pages: int, page_type: bytes = b"/Type /Page", declared: Optional[int] = None) -> List[Any]:
    kids = b" ".join(b"%d 0 R" % (10 + index) for index in range(pages))
    return [
        (1, b"<< /Type /Catalog /Pages 2 0 R >>"),
        (2, b"<< /Type /Pages /Count %d /Kids [ %s ] >>" % (pages if declared is None else declared, kids)),
    ] + [(10 + index, b"<< %s /Parent 2 0 R >>" % page_type) for index in range(pages)]


def test_page_tree_syntax_in_strings_comments_and_stream_bodies_is_not_counted() -> None:
    fake_tree = b"/Type /Pages /Count 101 /Type /Page "
    content = b"BT (" + fake_tree + b") Tj ET " + fake_tree * 50
    objects = _tree(1) + [
        (3, b"<< /Title (" + fake_tree + b"\\) (nested " + fake_tree + b") ) /Subject <2F54797065> >>"),
        (4, b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content)),
        # A stream whose /Length is not a direct number is skipped to its end marker.
        (5, b"<< /Length 6 0 R >>\nstream\n%s\nendstream" % content),
        (6, b"%d" % len(content)),
    ]
    document = _classic_pdf(objects).replace(b"trailer", b"% 9 0 obj << /Type /Pages /Count 500 >>\ntrailer")

    assert count_pdf_pages(document) == 1
    out = io.BytesIO()
    Image.new("L", (1, 1), 255).save(out, format="PDF", title="/Type /Pages /Count 101")
    assert count_pdf_pages(out.getvalue()) == 1


def test_escaped_names_and_an_understated_count_cannot_hide_pages() -> None:
    escaped = _classic_pdf(_tree(101, page_type=b"/T#79pe /P#61ge", declared=1))

    assert count_pdf_pages(escaped) == 101


def test_only_pages_in_the_active_tree_are_counted() -> None:
    orphans = [(200 + index, b"<< /Type /Page >>") for index in range(150)]
    assert count_pdf_pages(_classic_pdf(_tree(1) + orphans)) == 1
    # An incremental update that replaces the page tree counts its new revision.
    original = _classic_pdf(_tree(150))
    update = _append_revision(original, [(2, b"<< /Type /Pages /Count 1 /Kids [ 10 0 R ] >>")])
    assert count_pdf_pages(update) == 1
    # Objects appended without a cross-reference section are no revision.
    unindexed = original + b"2 0 obj\n<< /Type /Pages /Count 1 /Kids [ 10 0 R ] >>\nendobj\n%%EOF\n"
    assert count_pdf_pages(unindexed) == 150
    # A tree that cannot be walked is an unknown count, never a guess.
    cyclic = _tree(1) + [(2, b"<< /Type /Pages /Count 1 /Kids [ 2 0 R ] >>")]
    assert count_pdf_pages(_classic_pdf(cyclic)) is None
    assert count_pdf_pages(_classic_pdf(_tree(1)[1:])) is None


@pytest.mark.asyncio
async def test_an_escaped_page_tree_over_the_ceiling_is_refused_before_rasterization(render_spy: List[Any]) -> None:
    result = await _pdf_preview(_classic_pdf(_tree(101, page_type=b"/Type /P#61ge", declared=1)))

    assert (result.success, result.error, result.artifacts, render_spy) == (False, INPUT_TOO_LARGE_ERROR, [], [])


def test_numbers_too_long_to_read_never_raise() -> None:
    long_number = b"9" * 5000
    understated = _tree(2)
    understated[1] = (2, b"<< /Type /Pages /Count %s /Kids [ 10 0 R 11 0 R ] >>" % long_number)
    assert count_pdf_pages(_classic_pdf(understated)) == 2
    stream = b"1 0 << /Type /Catalog >>"
    objstm = b"<< /Type /ObjStm /N 1 /First %s /Length %d >>\nstream\n%s\nendstream" % (long_number, len(stream), stream)
    assert count_pdf_pages(_classic_pdf([(100, objstm)])) is None


def _count_or_refusal(data: bytes) -> Any:
    """The page count, None, or the limit a work-budget refusal names."""
    try:
        return count_pdf_pages(data)
    except ProcessingLimitError as exc:
        return exc.limit


def test_page_counting_work_is_linear_on_adversarial_input() -> None:
    size = 4 * 1024 * 1024
    inputs = [
        _raw_object_pdf(b"1 0 obj " + b"7" * size),
        _raw_object_pdf(b"1" + b" " * size + b"0 obj 1"),
        _raw_object_pdf(b"1 0 obj << /Count " + b"\n" * size + b"1 >>"),
        _raw_object_pdf(b"1 0 obj " + b"(" * size),
        _raw_object_pdf(b"1 0 obj " + b"<<" * (size // 2)),
        b"%PDF-1.4\n" + b"7" * size,
        b"%PDF-1.4\nxref\n" + b"0 0\n" * (size // 4) + b"startxref\n9\n",
        b"%PDF-1.4\n" + b"startxref " * (size // 10),
    ]
    started = time.monotonic()
    results = [_count_or_refusal(data) for data in inputs]

    # Millions of nested string openers spend the token budget, so that PDF is
    # over a limit; the others are structurally unreadable.
    assert results == [None, None, None, "pdf-tokens", None, None, None, None]
    # A quadratic scan takes hours on these; a linear one takes about a second.
    assert time.monotonic() - started < 15


class _InflateSpy:
    """Stands in for the zlib module and records every output cap requested."""

    error = zlib.error

    def __init__(self) -> None:
        self.caps: List[int] = []
        self.outputs: List[int] = []

    def decompressobj(self) -> Any:
        spy = self
        real = zlib.decompressobj()

        class Inflater:
            def decompress(self, data: bytes, max_length: int = 0) -> bytes:
                spy.caps.append(max_length)
                out = real.decompress(data, max_length)
                spy.outputs.append(len(out))
                return out

        return Inflater()


async def _service_pdf_job(document: bytes) -> Any:
    storage = ChunkedStorage([document])
    service = _service(storage, [create_pdf_preview_processor()])
    result = await service.run_processing(_input(len(document), "application/pdf"), _ctx())
    return storage, service, result


def _assert_terminal_pdf_refusal(storage: ChunkedStorage, service: Any, result: Any) -> None:
    assert storage.put_calls == []
    assert result["rejections"] == [f"pdf-preview: {INPUT_TOO_LARGE_ERROR}"]
    assert result["errors"] == [] and result["retryable"] is False
    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


@pytest.mark.asyncio
async def test_unfiltered_object_streams_are_charged_to_the_object_stream_budget(
    monkeypatch: pytest.MonkeyPatch, render_spy: List[Any]
) -> None:
    import filefn.processing.limits as limits

    budget = 4096
    spy = _InflateSpy()
    monkeypatch.setattr(limits, "_PDF_OBJECT_STREAM_BUDGET", budget)
    monkeypatch.setattr(limits, "zlib", spy)
    header = b"1 0 "
    catalog = header + b"<< /Type /Catalog /Pages 2 0 R >>"
    # The page tree's root node is held in an object stream that inflates
    # past any budget; the catalog in a stored one.
    bomb = (b"2 0 " + b" " * (8 * 1024 * 1024), 4, [2], b"/FlateDecode", b"")
    page = [(10, b"<< /Type /Page /Parent 2 0 R >>")]

    # A stored stream within the budget leaves the rest of it to inflation, and
    # inflating past what is left is over the shared limit.
    small = (catalog, len(header), [1], b"", b"")
    shared = _xref_stream_pdf(page, {100: small, 101: bomb}, compress_xref=False)
    assert _count_or_refusal(shared) == "pdf-object-streams"
    assert len(spy.caps) == 1 and 0 < spy.caps[0] <= budget - len(catalog) + 1
    assert max(spy.outputs) <= spy.caps[0]

    # One bigger than the whole budget is refused before anything else is read.
    spy.caps.clear()
    unfiltered = (catalog + b" " * (budget * 2), len(header), [1], b"", b"")
    document = _xref_stream_pdf(page, {100: unfiltered, 101: bomb}, compress_xref=False)
    assert _count_or_refusal(document) == "pdf-object-streams"
    assert spy.caps == []

    # Through the service, every budget exhaustion is a terminal refusal.
    for data in (document, shared):
        _assert_terminal_pdf_refusal(*await _service_pdf_job(data))
    assert render_spy == []


@pytest.mark.asyncio
async def test_a_flate_object_stream_past_the_budget_is_a_terminal_refusal(render_spy: List[Any]) -> None:
    # A small file: a one-page tree, and an object stream that inflates past
    # the whole 16 MiB budget.
    inflating = (b"2 0 " + b" " * (17 * 1024 * 1024), 4, [2], b"/FlateDecode", b"")
    tree = _tree(1)
    document = _xref_stream_pdf([tree[0], tree[2]], {100: inflating})
    assert len(document) < 64 * 1024
    assert _count_or_refusal(document) == "pdf-object-streams"
    _assert_terminal_pdf_refusal(*await _service_pdf_job(document))
    assert render_spy == []


@pytest.mark.asyncio
async def test_a_pdf_past_the_token_budget_is_a_terminal_refusal(
    monkeypatch: pytest.MonkeyPatch, render_spy: List[Any]
) -> None:
    import filefn.processing.limits as limits

    monkeypatch.setattr(limits, "_PDF_TOKEN_BUDGET", 400)
    tree = _tree(2)
    within = _classic_pdf(tree)
    assert count_pdf_pages(within) == 2
    # Unread objects cost nothing; the ones the page tree needs are read.
    assert count_pdf_pages(_classic_pdf(tree + [(90, b"[ " + b"0 " * 400 + b"]")])) == 2
    padded = _classic_pdf([(1, b"<< /Type /Catalog /Pages 2 0 R /Pad [ " + b"0 " * 400 + b"] >>")] + tree[1:])
    assert _count_or_refusal(padded) == "pdf-tokens"
    _assert_terminal_pdf_refusal(*await _service_pdf_job(padded))
    assert render_spy == []


@pytest.mark.asyncio
async def test_a_structurally_unreadable_pdf_within_budget_keeps_its_placeholder(render_spy: List[Any]) -> None:
    for broken in (
        _classic_pdf(_tree(1)[1:]),  # no catalog
        _classic_pdf([(1, b"<< /Type /Catalog /Pages 2 0 R >>"), (2, b"<< /Type /Pages /Count 1 /Kids [ 2 0 R ] >>")]),
        _classic_pdf([(1, b"<< /Type /Catalog /Pages 2 0 R /Deep " + b"[" * 64 + b"]" * 64 + b" >>")] + _tree(1)[1:]),
    ):
        assert count_pdf_pages(broken) is None
        storage, service, result = await _service_pdf_job(broken)
        assert result["rejections"] == [] and result["errors"] == []
        assert {key.rsplit("-", 1)[-1] for key in storage.put_calls} == {"small.png", "medium.png", "large.png"}
    assert render_spy == []


def _peak_allocation(data: bytes) -> int:
    tracemalloc.start()
    try:
        assert count_pdf_pages(data) is None
        return tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def test_object_stream_headers_are_read_without_materializing_them() -> None:
    # A multi-MiB header of short numbers: every pair names an object at the
    # same offset, so it is all header and nothing to count.
    header = b"10 " * (1024 * 1024)
    for flate in (False, True):
        held = (header + b"<< /Type /Page >>", len(header), [1], b"/FlateDecode" if flate else b"", b"")
        document = _xref_stream_pdf(streams={100: held})
        # Bounded by the decoded stream itself (zlib holds its output blocks
        # once while inflating) and 8 bytes of kept header per pair, at most
        # twice the header, not by a list of its millions of tokens.
        assert _peak_allocation(document) < (5 if flate else 3) * len(header)


def test_deeply_nested_containers_are_not_followed() -> None:
    for opener in (b"[", b"<<"):
        document = _raw_object_pdf(b"1 0 obj\n" + opener * (1024 * 1024))
        assert _peak_allocation(document) < 1024 * 1024
    nested = b"<< /Type /Catalog /Pages 2 0 R /Deep " + b"[" * 64 + b"]" * 64 + b" >>"
    assert count_pdf_pages(_classic_pdf([(1, nested)] + _tree(1)[1:])) is None
    within = b"<< /Type /Catalog /Pages 2 0 R /Deep " + b"[" * 63 + b"]" * 63 + b" >>"
    assert count_pdf_pages(_classic_pdf([(1, within)] + _tree(1)[1:])) == 1


def _indirect_kids_tree(pages: int) -> List[Any]:
    tree = _tree(pages)
    tree[1] = (2, b"<< /Type /Pages /Count 1 /Kids 5 0 R >>")
    return tree + [(5, b"[ %s ]" % b" ".join(b"%d 0 R" % (10 + index) for index in range(pages)))]


@pytest.mark.asyncio
async def test_a_page_tree_with_indirect_kids_is_counted_and_refused_over_the_ceiling(render_spy: List[Any]) -> None:
    document = _classic_pdf(_indirect_kids_tree(2))
    assert count_pdf_pages(document) == 2
    # A /Kids array object that is not all references is not a tree.
    broken = _indirect_kids_tree(2)
    broken[-1] = (5, b"[ 10 0 R 11 ]")
    assert count_pdf_pages(_classic_pdf(broken)) is None

    storage = ChunkedStorage([document])
    service = _service(storage, [create_pdf_preview_processor(PdfPreviewConfig(maxPages=1))])
    result = await service.run_processing(_input(len(document), "application/pdf"), _ctx())

    assert storage.put_calls == [] and render_spy == []
    assert result["rejections"] == [f"pdf-preview: {INPUT_TOO_LARGE_ERROR}"]
    assert result["retryable"] is False


def test_only_the_newest_trailer_or_cross_reference_stream_names_the_catalog() -> None:
    decoy = [(50, b"<< /Type /Catalog /Pages 51 0 R >>"), (51, b"<< /Type /Pages /Count 1 /Kids [ 52 0 R ] >>"), (52, b"<< /Type /Page >>")]
    classic = _classic_pdf(_tree(2) + decoy + [(80, b"<< /Root 50 0 R >>")])
    # A /Root in an ordinary object, or in a trailer no startxref leads to,
    # changes nothing.
    assert count_pdf_pages(classic) == 2
    assert count_pdf_pages(classic + b"trailer\n<< /Root 50 0 R >>\n%%EOF\n") == 2
    # A cross-reference stream names the catalog the same way.
    assert count_pdf_pages(_xref_stream_pdf(_tree(2) + decoy)) == 2
    assert count_pdf_pages(_xref_stream_pdf(_tree(2) + decoy, root=50)) == 1


def test_the_newest_revision_decides_the_catalog_and_its_tree() -> None:
    small_tree = [
        (500, b"<< /Type /Catalog /Pages 501 0 R >>"),
        (501, b"<< /Type /Pages /Count 1 /Kids [ 502 0 R ] >>"),
        (502, b"<< /Type /Page /Parent 501 0 R >>"),
    ]
    # A valid update to a one-page catalog: the superseded 101-page catalog
    # still in the file does not count.
    assert count_pdf_pages(_append_revision(_classic_pdf(_tree(101)), small_tree, root=500)) == 1
    assert count_pdf_pages(_append_revision(_pillow_pdf(101), small_tree, root=500)) == 1
    # An update to a 101-page catalog is counted, whatever the old one held,
    # and so is one that reuses the old catalog's number for something else.
    grown = _append_revision(_classic_pdf(small_tree, trailer=b"<< /Root 500 0 R >>"), _tree(101), root=1)
    assert count_pdf_pages(grown) == 101
    reused = _append_revision(_classic_pdf(_tree(1)), [(1, b"<< /Type /Font >>"), *_shifted_tree(101, 600)], root=600)
    assert count_pdf_pages(reused) == 101
    # A named catalog that does not resolve leaves the count unknown.
    assert count_pdf_pages(_append_revision(_classic_pdf(_tree(2)), [(7, b"<< /Type /Font >>")], root=600)) is None


def _shifted_tree(pages: int, base: int) -> List[Any]:
    """A catalog at `base`, its page tree at base+1 and its pages after it."""
    kids = b" ".join(b"%d 0 R" % (base + 2 + index) for index in range(pages))
    return [
        (base, b"<< /Type /Catalog /Pages %d 0 R >>" % (base + 1)),
        (base + 1, b"<< /Type /Pages /Count %d /Kids [ %s ] >>" % (pages, kids)),
    ] + [(base + 2 + index, b"<< /Type /Page /Parent %d 0 R >>" % (base + 1)) for index in range(pages)]


def test_hybrid_files_and_short_cross_reference_entries_are_read() -> None:
    # A classic table whose trailer points at a cross-reference stream that
    # locates the page tree held in an object stream (a hybrid file).
    content, first, held = _held(_tree(3)[1:])
    out = b"%PDF-1.5\n"
    catalog_at = len(out)
    out += b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"
    stream_at = len(out)
    payload = zlib.compress(content)
    out += b"100 0 obj\n<< /Type /ObjStm /N %d /First %d /Filter /FlateDecode /Length %d >>\nstream\n" % (len(held), first, len(payload))
    out += payload + b"\nendstream\nendobj\n"
    rows = b"".join(struct.pack(">BIH", 2, 100, index) for index in range(len(held)))
    index = b" ".join(b"%d 1" % number for number in held)
    xref_stream_at = len(out)
    out += b"101 0 obj\n<< /Type /XRef /Size 102 /W [ 1 4 2 ] /Index [ %s ] /Length %d >>\nstream\n" % (index, len(rows))
    out += rows + b"\nendstream\nendobj\n"
    table_at = len(out)
    out += _xref_table({1: catalog_at, 100: stream_at})
    hybrid = out + b"trailer\n<< /Root 1 0 R /XRefStm %d >>\nstartxref\n%d\n%%%%EOF\n" % (xref_stream_at, table_at)
    assert count_pdf_pages(hybrid) == 3
    # Entries written with one end-of-line byte (19 bytes) are read as well.
    short = _classic_pdf(_tree(4)).replace(b" n \n", b" n\n").replace(b" f \n", b" f\n")
    short = short[: short.rfind(b"startxref")] + b"startxref\n%d\n%%%%EOF\n" % short.index(b"xref\n")
    assert count_pdf_pages(short) == 4
    # A chain of more incremental sections than allowed is over a limit.
    chained = _classic_pdf(_tree(1))
    for _ in range(1025):
        chained = _append_revision(chained, [(10, b"<< /Type /Page /Parent 2 0 R >>")])
    assert _count_or_refusal(chained) == "pdf-xref-sections"


class _BlockingCloseStream:
    """A download stream whose close never finishes, so its caller must time out."""

    def __init__(self, chunks: List[bytes]) -> None:
        self.chunks = list(chunks)
        self.close_started = False

    def __aiter__(self) -> Any:
        return self

    async def __anext__(self) -> bytes:
        if not self.chunks:
            raise StopAsyncIteration
        return self.chunks.pop(0)

    async def aclose(self) -> None:
        self.close_started = True
        await asyncio.Event().wait()


class RecoveringProcessor(DecodingProcessor):
    """Gives up on a slow read and publishes a fallback instead."""

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        async def fallback() -> bytes:
            try:
                return await asyncio.wait_for(get_data(), timeout=0.05)
            except (asyncio.TimeoutError, Exception):
                return b"fallback"

        return await super().process(input, fallback)


@pytest.mark.asyncio
async def test_a_refusal_survives_an_interrupted_stream_close() -> None:
    stream = _BlockingCloseStream([b"a" * 6, b"a" * 6])
    storage = ChunkedStorage([])

    async def open_stream(key: str, target: Optional[str] = None) -> Any:
        return stream

    storage.open_download_stream = open_stream  # type: ignore[method-assign]
    processor = RecoveringProcessor("recovering")
    service = _service(storage, [processor], max_file_bytes=10)

    result = await service.run_processing(_input(5), _ctx())

    assert stream.close_started is True and processor.decoded == [len(b"fallback")]
    assert storage.put_calls == []
    assert result["rejections"] == [f"recovering: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the bytes limit (over 10)"]
    assert result["errors"] == [] and result["retryable"] is False


# Set as the fake opener's n_frames to leave the attribute out entirely.
_NO_PAGE_COUNT = object()


@pytest.fixture
def pdf_opener(monkeypatch: pytest.MonkeyPatch) -> Dict[str, Any]:
    """Registers a stand-in PDF decoder with Pillow, as a host would."""
    state: Dict[str, Any] = {"opened": [], "loaded": [], "size": (40, 60)}

    class FakePdfImageFile(ImageFile.ImageFile):
        format = "PDF"
        format_description = "test PDF opener"

        def _open(self) -> None:
            if self.fp.read(5) != b"%PDF-":
                raise SyntaxError("not a PDF")
            state["opened"].append(True)
            self._mode = "RGB"
            self._size = state["size"]
            frames = state.get("n_frames", 1)
            if frames is not _NO_PAGE_COUNT:
                self.n_frames = frames

        def load(self) -> Any:
            state["loaded"].append(True)
            if self._im is None:
                self.im = Image.new("RGB", self.size, (200, 10, 10)).im
            return Image.Image.load(self)

    monkeypatch.setitem(Image.OPEN, "PDF", (FakePdfImageFile, lambda prefix: prefix[:5] == b"%PDF-"))
    monkeypatch.setattr(Image, "ID", [*Image.ID, "PDF"])
    return state


@pytest.mark.asyncio
async def test_a_counted_pdf_reaches_a_registered_pdf_decoder(pdf_opener: Dict[str, Any]) -> None:
    within = await _pdf_preview(_pillow_pdf(2))
    assert within.success is True and len(pdf_opener["opened"]) == 3
    assert {artifact.metadata["renderMode"] for artifact in within.artifacts} == {"page-rasterized"}

    pdf_opener["opened"].clear()
    over = await _pdf_preview(_pillow_pdf(101))
    assert (over.success, over.error, pdf_opener["opened"]) == (False, INPUT_TOO_LARGE_ERROR, [])

    # The decoder's result is still held to the pixel ceiling.
    pdf_opener["size"] = (10_001, 10_000)
    huge = await _pdf_preview(_pillow_pdf(1))
    assert (huge.success, huge.error, huge.artifacts) == (False, INPUT_TOO_LARGE_ERROR, [])


@pytest.mark.asyncio
async def test_without_a_registered_pdf_decoder_no_image_loader_renders_a_pdf() -> None:
    # Bytes an image loader would accept, declared and counted as a PDF.
    document = _classic_pdf(_tree(1)) + b"\n" + _png(8, 8)
    result = await _pdf_preview(document)
    assert result.success is True
    assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"placeholder"}


@pytest.mark.asyncio
async def test_a_pdf_appended_with_an_unindexed_smaller_catalog_is_refused_before_rasterization(
    render_spy: List[Any],
) -> None:
    # A trailer and a one-page catalog appended without a cross-reference
    # section: no reader follows them, so the 101-page tree still counts, and
    # no PDF decoder is needed to refuse it.
    appended = b"500 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\ntrailer\n<< /Root 500 0 R >>\n%%EOF\n"
    one_page_revision = b"2 0 obj\n<< /Type /Pages /Count 1 /Kids [ 10 0 R ] >>\nendobj\n"
    document = _classic_pdf(_tree(101)) + one_page_revision + appended
    assert count_pdf_pages(document) == 101
    _assert_terminal_pdf_refusal(*await _service_pdf_job(document))
    assert render_spy == []


@pytest.mark.asyncio
async def test_a_decoder_reporting_exactly_the_page_ceiling_still_renders(pdf_opener: Dict[str, Any]) -> None:
    pdf_opener["n_frames"] = 100
    result = await _pdf_preview(_pillow_pdf(1))
    assert result.success is True and len(pdf_opener["opened"]) == 3
    assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"page-rasterized"}

    # A configured ceiling is applied to the decoder's count as well.
    pdf_opener["opened"].clear()
    lower = await _pdf_preview(_pillow_pdf(1), PdfPreviewConfig(maxPages=99))
    assert (lower.success, lower.error, lower.artifacts, len(pdf_opener["opened"])) == (
        False,
        INPUT_TOO_LARGE_ERROR,
        [],
        1,
    )


def _gif_header_only(screen: Any, frame: Any, before_frame: bytes = b"") -> bytes:
    """A GIF with a logical screen and one frame descriptor, and no pixel data."""
    return (
        b"GIF89a"
        + struct.pack("<HHBBB", screen[0], screen[1], 0, 0, 0)
        + b"\x21\xfe\x03abc\x00"  # a comment extension, skipped on the way to the frame
        + b"\x21\xf9\x04\x08\x00\x00\x00\x00"  # graphic control: restore to background
        + before_frame
        + b"\x2c"
        + struct.pack("<HHHHB", 0, 0, frame[0], frame[1], 0)
        + b"\x02\x02\x44\x01\x00\x3b"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
@pytest.mark.parametrize(
    "screen,frame,before_frame",
    [
        ((10_001, 10_000), (1, 1), b""),
        ((1, 1), (10_001, 10_000), b""),
        # Bytes that start no block are skipped, by Pillow and by the check.
        ((1, 1), (10_001, 10_000), b"\x00\x07"),
        # A frame placed beyond a small logical screen grows the canvas.
        ((1, 1), (1, 1), b"\x2c" + struct.pack("<HHHHB", 9_999, 9_999, 2, 2, 0) + b"\x02\x02\x44\x01\x00"),
    ],
)
async def test_a_gif_canvas_over_the_ceiling_is_refused_before_pillow_opens_it(
    run: Any, screen: Any, frame: Any, before_frame: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    from PIL import GifImagePlugin

    opened: List[Any] = []
    original = GifImagePlugin.GifImageFile._open

    def spy_open(self: Any) -> None:
        # Pillow's GIF loader proper, not the size check's dry run of its parser.
        if type(self) is GifImagePlugin.GifImageFile:
            opened.append(True)
        original(self)

    monkeypatch.setattr(GifImagePlugin.GifImageFile, "_open", spy_open)
    result = await run(_gif_header_only(screen, frame, before_frame))
    assert (result.success, result.error, result.artifacts, opened) == (False, INPUT_TOO_LARGE_ERROR, [], [])

    small = io.BytesIO()
    Image.new("P", (8, 8)).save(small, format="GIF")
    control = await run(small.getvalue())
    assert control.success is True and opened == [True]


# --- Round 4: decoder page count fails closed, GIF bomb threshold, groups -------


@pytest.mark.asyncio
@pytest.mark.parametrize("reported", [_NO_PAGE_COUNT, None, "101", 2.0, True, 0])
async def test_a_pdf_decoder_without_an_integer_page_count_never_rasterizes(
    pdf_opener: Dict[str, Any], reported: Any
) -> None:
    pdf_opener["n_frames"] = reported
    result = await _pdf_preview(_pillow_pdf(1))

    assert result.success is True and len(pdf_opener["opened"]) == 3
    assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"placeholder"}
    assert pdf_opener["loaded"] == []


def _embedded_endstream_pdf(pages: int) -> bytes:
    """A valid PDF whose stream (with an indirect /Length) carries a decoy page tree.

    A reader that honors /Length skips the decoy; a text scan that stops at the
    first "endstream" reads it as a later one-page revision of object 2.
    """
    decoy = b"endstream\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [ 10 0 R ] >>\nendobj\n"
    stream = (900, b"<< /Length 901 0 R >>\nstream\n" + decoy + b"\nendstream")
    return _classic_pdf(_tree(pages) + [stream, (901, b"%d" % len(decoy))])


@pytest.mark.asyncio
async def test_a_stream_with_an_indirect_length_hides_no_pages_without_a_pdf_decoder(render_spy: List[Any]) -> None:
    document = _embedded_endstream_pdf(101)
    assert count_pdf_pages(document) == 101
    _assert_terminal_pdf_refusal(*await _service_pdf_job(document))
    assert render_spy == []
    assert count_pdf_pages(_embedded_endstream_pdf(100)) == 100


def _unresolvable(document: bytes) -> bytes:
    """The same document with no startxref: the preflight cannot resolve it,
    though a reader that rebuilds the cross-reference data could."""
    return document.replace(b"startxref", b"%tartxref")


@pytest.mark.asyncio
async def test_a_pdf_the_decoder_counts_over_the_ceiling_is_refused_whatever_the_preflight_counted(
    pdf_opener: Dict[str, Any], render_spy: List[Any]
) -> None:
    document = _classic_pdf(_tree(1))
    assert count_pdf_pages(document) == 1
    pdf_opener["n_frames"] = 101
    storage, service, result = await _service_pdf_job(document)

    _assert_terminal_pdf_refusal(storage, service, result)
    assert len(pdf_opener["opened"]) == 1 and pdf_opener["loaded"] == []

    # The decoder's count within the ceiling still renders the page.
    pdf_opener["n_frames"] = 100
    pdf_opener["opened"].clear()
    control = await _pdf_preview(document)
    assert control.success is True and len(pdf_opener["loaded"]) == 3
    assert {artifact.metadata["renderMode"] for artifact in control.artifacts} == {"page-rasterized"}

    # A document the preflight cannot resolve is never handed to the decoder.
    pdf_opener["opened"].clear()
    unresolved = await _pdf_preview(_unresolvable(_classic_pdf(_tree(101))))
    assert unresolved.success is True and pdf_opener["opened"] == []
    assert {artifact.metadata["renderMode"] for artifact in unresolved.artifacts} == {"placeholder"}


_DECOY_FRAME = b"\x2c" + struct.pack("<HHHHB", 0, 0, 1, 1, 0) + b"\x02\x02\x44\x01\x00"


def _gif_behind_a_skipped_decoy(extension: bytes, frame: Any) -> bytes:
    """A GIF whose extension ends in a way that makes Pillow skip a decoy 1x1 frame.

    Pillow 13 reads one more sub-block after an empty first one (and after an
    empty NETSCAPE loop block), so it reads the decoy's 0x2C introducer as a
    44-byte sub-block and goes on to the real, large frame behind it.
    """
    skipped = _DECOY_FRAME[1:].ljust(44, b"\x00")
    return (
        b"GIF89a"
        + struct.pack("<HHBBB", 1, 1, 0, 0, 0)
        + extension
        + b"\x2c"
        + skipped
        + b"\x00"
        + b"\x21\xf9\x04\x08\x00\x00\x00\x00"  # graphic control: restore to background
        + b"\x2c"
        + struct.pack("<HHHHB", 0, 0, frame[0], frame[1], 0)
        + b"\x02\x02\x44\x01\x00\x3b"
    )


_DECOY_EXTENSIONS = {
    "empty-first-sub-block": b"\x21\x01\x00",
    "empty-netscape-loop-block": b"\x21\xff\x0bNETSCAPE2.0\x00",
}


@pytest.fixture
def canvas_fill_spy(monkeypatch: pytest.MonkeyPatch) -> List[Any]:
    """Records every canvas Pillow fills (the GIF disposal canvas among them)."""
    sizes: List[Any] = []
    original = Image.core.fill

    def fill(mode: str, size: Any, *args: Any) -> Any:
        sizes.append(tuple(size))
        return original(mode, size, *args)

    monkeypatch.setattr(Image.core, "fill", fill)
    return sizes


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
@pytest.mark.parametrize("extension", sorted(_DECOY_EXTENSIONS))
@pytest.mark.parametrize("host_limit", ["default", None])
async def test_a_gif_frame_pillow_reaches_past_a_decoy_is_refused_before_its_canvas_is_filled(
    run: Any,
    extension: str,
    host_limit: Any,
    canvas_fill_spy: List[Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if host_limit is None:
        monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", None)
    expected_limit = Image.MAX_IMAGE_PIXELS
    data = _gif_behind_a_skipped_decoy(_DECOY_EXTENSIONS[extension], (13_000, 13_000))
    with Image.open(io.BytesIO(_gif_behind_a_skipped_decoy(_DECOY_EXTENSIONS[extension], (2, 3)))) as probe:
        assert probe.size == (2, 3)  # Pillow does reach the frame behind the decoy

    canvas_fill_spy.clear()
    result = await run(data)

    assert (result.success, result.error, result.artifacts) == (False, INPUT_TOO_LARGE_ERROR, [])
    assert all(width * height <= MAX_INPUT_PIXELS for width, height in canvas_fill_spy)
    assert Image.MAX_IMAGE_PIXELS == expected_limit


@pytest.mark.asyncio
@pytest.mark.parametrize("run", [_thumbnail, _transform])
async def test_a_gif_logical_screen_over_the_ceiling_is_refused_whatever_follows_it(run: Any) -> None:
    # The screen alone is over the ceiling; the frame descriptor after it is cut short.
    truncated = b"GIF89a" + struct.pack("<HHBBB", 10_001, 10_000, 0, 0, 0) + b"\x2c\x00\x00"
    result = await run(truncated)
    assert (result.success, result.error, result.artifacts) == (False, INPUT_TOO_LARGE_ERROR, [])


@pytest.mark.parametrize("host_limit", ["default", None, 30_000_000])
def test_pillows_process_wide_policy_is_read_never_changed(host_limit: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    from PIL import GifImagePlugin, PngImagePlugin

    from filefn.processing.limits import open_image_within_limits

    if host_limit != "default":
        monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", host_limit)
    before = Image.MAX_IMAGE_PIXELS
    # What unrelated host code would see while FileFn's open is under way:
    # the threshold, and the host's own warning filter list, unchanged.
    host: Dict[str, Any] = {}
    seen: List[Any] = []
    for plugin in (PngImagePlugin.PngImageFile, GifImagePlugin.GifImageFile):
        original = plugin._open

        def spy(self: Any, original: Any = original) -> None:
            seen.append((Image.MAX_IMAGE_PIXELS, warnings.filters is host["filters"], list(warnings.filters) == host["entries"]))
            original(self)

        monkeypatch.setattr(plugin, "_open", spy)

    def open_as_host(data: bytes) -> Any:
        host["filters"], host["entries"] = warnings.filters, list(warnings.filters)
        return open_image_within_limits(io.BytesIO(data))

    small_gif = io.BytesIO()
    Image.new("P", (8, 8)).save(small_gif, format="GIF")
    with open_as_host(small_gif.getvalue()) as gif:
        assert gif.size == (8, 8)
    if host_limit == 30_000_000:
        # A stricter host threshold is kept, so it refuses below the ceiling.
        with pytest.raises(ProcessingLimitError):
            open_as_host(_png_header_only(10_000, 10_000))
    else:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")  # the host's own choice for this check
            with open_as_host(_png_header_only(10_000, 10_000)) as exact:
                assert exact.size == (10_000, 10_000)
    with pytest.raises(ProcessingLimitError):
        open_as_host(_png_header_only(10_001, 10_000))

    assert len(seen) >= 3 and all(entry == (before, True, True) for entry in seen)
    assert Image.MAX_IMAGE_PIXELS == before


class TaskGroupProcessor:
    """Fails inside an asyncio.TaskGroup, so its failure is an exception group."""

    name = "grouped"
    supportedMimeTypes = ["*/*"]

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        async def refuse() -> None:
            raise ProcessingLimitError("pages", 100, 101)

        async with asyncio.TaskGroup() as group:
            group.create_task(refuse())
        raise AssertionError("the task group should have failed")


class GroupProcessor:
    """Builds an exception group while it runs and raises it inside a wrapping exception."""

    supportedMimeTypes = ["*/*"]

    def __init__(self, name: str, make_group: Any) -> None:
        self.name = name
        self.make_group = make_group

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        raise RuntimeError("processor failed") from self.make_group()


def _refusal() -> ProcessingLimitError:
    return ProcessingLimitError("pages", 100, 101)


@pytest.mark.asyncio
async def test_a_group_of_only_limit_refusals_is_a_terminal_rejection() -> None:
    # A nested group whose every leaf is, or was raised from, a refusal.
    def nested() -> BaseException:
        wrapped = RuntimeError("wrapped")
        wrapped.__cause__ = _refusal()
        return ExceptionGroup("outer", [_refusal(), ExceptionGroup("inner", [wrapped])])

    storage = ChunkedStorage([b"a"])
    service = _service(storage, [TaskGroupProcessor(), GroupProcessor("nested", nested)])

    result = await service.run_processing(_input(1), _ctx())

    refusal = f"{INPUT_TOO_LARGE_ERROR}: processing input exceeds the pages limit (101 > 100)"
    assert storage.put_calls == [] and result["errors"] == []
    assert result["rejections"] == [f"grouped: {refusal}", f"nested: {refusal}"]
    assert result["retryable"] is False


@pytest.mark.asyncio
@pytest.mark.parametrize("sibling_first", [True, False])
async def test_a_group_holding_a_refusal_and_another_failure_is_refused_and_keeps_that_failure_listed(
    sibling_first: bool,
) -> None:
    def mixed() -> BaseException:
        return ExceptionGroup("mixed", [_refusal(), ExceptionGroup("inner", [ConnectionError("storage unavailable")])])

    storage = ChunkedStorage([b"a"])
    processors: List[Any] = [MetadataProcessor(), GroupProcessor("mixed", mixed)]
    service = _service(storage, processors if sibling_first else processors[::-1])

    result = await service.run_processing(_input(1), _ctx())

    refusal = f"{INPUT_TOO_LARGE_ERROR}: processing input exceeds the pages limit (101 > 100)"
    assert result["rejections"] == [f"mixed: {refusal}"]
    assert result["errors"] == ["mixed: storage unavailable"]
    # The refused input is refused again on every attempt, so nothing is
    # published and no retry is asked for.
    _assert_refused_job_published_nothing(storage, service, result)


@pytest.mark.asyncio
async def test_a_refused_read_beside_a_storage_failure_in_one_group_keeps_both() -> None:
    class ReadingGroupProcessor:
        name = "reading-group"
        supportedMimeTypes = ["*/*"]

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            async def fail() -> None:
                raise ConnectionError("cache unavailable")

            async with asyncio.TaskGroup() as group:
                group.create_task(get_data())
                group.create_task(fail())
            raise AssertionError("the task group should have failed")

    storage = ChunkedStorage([b"a" * 11])
    service = _service(storage, [ReadingGroupProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(5), _ctx())

    assert result["rejections"] == [f"reading-group: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the bytes limit (over 10)"]
    assert result["errors"] == ["reading-group: cache unavailable"]
    assert storage.put_calls == [] and result["retryable"] is False


# --- Job-level refusal: nothing is published for an over-limit input ---------


class MetadataProcessor:
    """Publishes an artifact without reading the source."""

    name = "metadata"
    supportedMimeTypes = ["*/*"]

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        return ProcessorResult(
            success=True,
            artifacts=[
                ProcessorOutputArtifact(
                    kind="metadata",
                    data=b"{}",
                    mimeType="application/json",
                    storageKey=f"{input.storageKey}.metadata",
                )
            ],
        )


def _assert_refused_job_published_nothing(storage: ChunkedStorage, service: Any, result: Any) -> None:
    assert storage.put_calls == []
    assert service.db.rows.get("fileArtifacts", []) == []
    assert result["artifactsCreated"] == 0 and result["rejections"]
    assert result["retryable"] is False
    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


@pytest.mark.asyncio
@pytest.mark.parametrize("compression_first", [True, False])
async def test_an_image_over_the_pixel_ceiling_publishes_no_sibling_artifact(
    compression_first: bool, decoder_spy: Dict[str, Any]
) -> None:
    data = _png_header_only(10_001, 10_000)
    storage = ChunkedStorage([data])
    processors = [create_compression_processor(), create_thumbnail_processor()]
    service = _service(storage, processors if compression_first else processors[::-1])

    result = await service.run_processing(_input(len(data), "image/png"), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert result["rejections"] == [f"thumbnail: {INPUT_TOO_LARGE_ERROR}"]


@pytest.mark.asyncio
@pytest.mark.parametrize("compression_first", [True, False])
async def test_a_pdf_over_the_page_ceiling_publishes_no_sibling_artifact(compression_first: bool, render_spy: List[Any]) -> None:
    data = _pillow_pdf(101)
    storage = ChunkedStorage([data])
    processors = [create_compression_processor(), create_pdf_preview_processor()]
    service = _service(storage, processors if compression_first else processors[::-1])

    result = await service.run_processing(_input(len(data), "application/pdf"), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert render_spy == []


@pytest.mark.asyncio
@pytest.mark.parametrize("declared_over", [True, False])
@pytest.mark.parametrize("metadata_first", [True, False])
async def test_a_processor_that_never_reads_publishes_nothing_for_a_refused_source(declared_over: bool, metadata_first: bool) -> None:
    storage = ChunkedStorage([b"a" * 6, b"a" * 6])
    processors: List[Any] = [MetadataProcessor(), DecodingProcessor()]
    service = _service(storage, processors if metadata_first else processors[::-1], max_file_bytes=10)

    result = await service.run_processing(_input(11 if declared_over else 5), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert storage.opens == (0 if declared_over else 1)
    assert result["errors"] == []


@pytest.mark.asyncio
async def test_a_declared_size_over_the_limit_refuses_a_job_no_processor_reads() -> None:
    storage = ChunkedStorage([b"a"])
    service = _service(storage, [MetadataProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(11), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert storage.opens == 0
    assert result["rejections"] == [f"metadata: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the bytes limit (11 > 10)"]


class UnreachableDB(FakeDB):
    """A files lookup that fails as a transient database outage would."""

    def __init__(self) -> None:
        super().__init__()
        self.lookups = 0

    async def find_one(self, model: str, where: Any = None, namespace: Any = None) -> Optional[Dict[str, Any]]:
        self.lookups += 1
        raise ConnectionError("database unreachable")


class UnreachablePolicies:
    """A policy registry whose lookup fails, for a file whose record names a policy."""

    def __init__(self) -> None:
        self.lookups = 0

    def get(self, name: Any, default: Any = None) -> Any:
        self.lookups += 1
        raise ConnectionError("policy store unreachable")


def _failing_lookup_service(storage: ChunkedStorage, processors: List[Any], failing: str) -> Any:
    service = _service(storage, processors, max_file_bytes=10)
    if failing == "db":
        service.db = UnreachableDB()
    else:
        service.db.rows["files"] = [{"fileId": "file_1", "policy": "private"}]
        service.policies = UnreachablePolicies()
    return service


def _lookups(service: Any) -> int:
    return service.db.lookups if isinstance(service.db, UnreachableDB) else service.policies.lookups


@pytest.mark.asyncio
@pytest.mark.parametrize("failing", ["db", "policy"])
async def test_a_declared_size_over_the_limit_is_refused_before_a_failing_file_lookup(failing: str) -> None:
    storage = ChunkedStorage([b"a" * 11])
    decoder = DecodingProcessor()
    service = _failing_lookup_service(storage, [MetadataProcessor(), decoder], failing)

    result = await service.run_processing(_input(11), _ctx())

    assert _lookups(service) == 0
    assert storage.opens == 0 and storage.put_calls == [] and decoder.decoded == []
    assert result["retryable"] is False and result["errors"] == [] and result["artifactsCreated"] == 0
    assert [r.split(":")[0] for r in result["rejections"]] == ["metadata", "decoder"]
    assert all(INPUT_TOO_LARGE_ERROR in r for r in result["rejections"])
    assert [(e.type, e.error, e.fileId, e.versionId) for e in service.seen_events] == [
        ("processing.failed", INPUT_TOO_LARGE_ERROR, "file_1", "ver_1")
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("failing", ["db", "policy"])
async def test_a_queued_job_declared_over_the_limit_fails_with_the_limit_code_despite_a_failing_lookup(failing: str) -> None:
    storage = ChunkedStorage([b"a" * 11])
    service = _failing_lookup_service(storage, [DecodingProcessor()], failing)

    await service._safe_run_processing(_input(11), _ctx())

    assert _lookups(service) == 0 and storage.opens == 0 and storage.put_calls == []
    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


class ConfiguredNameProcessor:
    """Reads its name from host configuration that a listener can change."""

    supportedMimeTypes = ["*/*"]

    def __init__(self, config: Dict[str, Any]) -> None:
        self.config = config

    @property
    def name(self) -> str:
        return str(self.config["name"])

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        raise AssertionError("a declared over-limit job runs no processor")


def _service_whose_failed_listener_clears_the_name() -> Any:
    config: Dict[str, Any] = {"name": "configured"}
    service = _service(ChunkedStorage([b"a" * 11]), [ConfiguredNameProcessor(config)], max_file_bytes=10)
    service.events.on("processing.failed", lambda event: config.clear())
    return service


@pytest.mark.asyncio
async def test_a_declared_refusal_is_built_before_a_failed_listener_changes_processor_names() -> None:
    service = _service_whose_failed_listener_clears_the_name()

    result = await service.run_processing(_input(11), _ctx())

    assert result["retryable"] is False and result["errors"] == []
    assert result["rejections"] == [f"configured: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the bytes limit (11 > 10)"]
    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


@pytest.mark.asyncio
async def test_a_queued_declared_refusal_emits_one_failure_when_a_listener_changes_processor_names() -> None:
    service = _service_whose_failed_listener_clears_the_name()

    await service._safe_run_processing(_input(11), _ctx())

    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


@pytest.mark.asyncio
@pytest.mark.parametrize("failing", ["db", "policy"])
async def test_a_job_within_the_declared_limit_still_surfaces_a_failing_file_lookup(failing: str) -> None:
    storage = ChunkedStorage([b"a" * 10])
    service = _failing_lookup_service(storage, [DecodingProcessor()], failing)

    with pytest.raises(ConnectionError, match="unreachable"):
        await service.run_processing(_input(10), _ctx())

    assert _lookups(service) == 1 and storage.opens == 0 and storage.put_calls == []
    assert service.seen_events == []


@pytest.mark.asyncio
async def test_a_job_within_every_limit_still_publishes_every_artifact(decoder_spy: Dict[str, Any]) -> None:
    data = _png()
    storage = ChunkedStorage([data])
    service = _service(storage, [create_compression_processor(), MetadataProcessor(), create_thumbnail_processor()])

    result = await service.run_processing(_input(len(data), "image/png"), _ctx())

    assert result["rejections"] == [] and result["errors"] == [] and result["retryable"] is False
    assert result["artifactsCreated"] == len(storage.put_calls) == len(service.db.rows["fileArtifacts"]) >= 3
    assert [event.type for event in service.seen_events] == ["processing.completed"]


class FailingPutStorage(ChunkedStorage):
    async def put_object(self, key: str, data: Any, metadata: Any = None, target: Any = None) -> Dict[str, Any]:
        if key.endswith(".gz"):
            raise ConnectionError("artifact storage unavailable")
        return await super().put_object(key, data, metadata, target)


@pytest.mark.asyncio
async def test_a_transient_publication_failure_without_a_refusal_stays_retryable() -> None:
    storage = FailingPutStorage([b"a" * 5])
    service = _service(storage, [create_compression_processor(), MetadataProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(5), _ctx())

    assert result["errors"] == ["compression: artifact storage unavailable"]
    assert result["rejections"] == [] and result["retryable"] is True
    assert storage.put_calls == [f"{SOURCE_KEY}.metadata"] and result["artifactsCreated"] == 1
    assert [event.type for event in service.seen_events] == ["processing.completed"]


# --- A refused download whose close never finishes ----------------------------


async def _closes_settled() -> None:
    # A close past its deadline is cancelled and dropped once it finishes.
    for _ in range(10):
        if not processing_service._pending_closes:
            return
        await asyncio.sleep(0)
    assert processing_service._pending_closes == set()


def _blocking_close_service(stream: _BlockingCloseStream, processors: List[Any]) -> Any:
    storage = ChunkedStorage([])

    async def open_stream(key: str, target: Optional[str] = None) -> Any:
        return stream

    storage.open_download_stream = open_stream  # type: ignore[method-assign]
    return storage, _service(storage, processors, max_file_bytes=10)


@pytest.mark.asyncio
async def test_a_refusal_settles_promptly_when_the_stream_never_finishes_closing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(processing_service, "_STREAM_CLOSE_TIMEOUT_SECONDS", 0.05)
    stream = _BlockingCloseStream([b"a" * 6, b"a" * 6])
    # Built-in processors simply await the read, with no deadline of their own.
    storage, service = _blocking_close_service(stream, [create_compression_processor(), DecodingProcessor()])

    started = time.monotonic()
    result = await asyncio.wait_for(service.run_processing(_input(5), _ctx()), timeout=5)

    assert time.monotonic() - started < 2
    assert stream.close_started is True
    _assert_refused_job_published_nothing(storage, service, result)
    assert result["errors"] == []
    await _closes_settled()


def test_the_stream_close_deadline_is_a_few_seconds() -> None:
    assert 0 < processing_service._STREAM_CLOSE_TIMEOUT_SECONDS <= 5


@pytest.mark.asyncio
async def test_cancelling_a_job_while_its_refused_stream_closes_propagates() -> None:
    stream = _BlockingCloseStream([b"a" * 6, b"a" * 6])
    storage, service = _blocking_close_service(stream, [DecodingProcessor()])

    job = asyncio.ensure_future(service.run_processing(_input(5), _ctx()))
    while not stream.close_started:
        await asyncio.sleep(0)
    job.cancel()

    with pytest.raises(asyncio.CancelledError):
        await job
    assert storage.put_calls == [] and service.seen_events == []
    await _closes_settled()


def test_a_null_decode_parms_is_the_same_as_none_for_an_object_stream() -> None:
    def with_parms(pages: int, parms: bytes) -> bytes:
        return _object_stream_pdf(pages, pages, extra=b"/DecodeParms " + parms + b" ")

    # A null entry is an absent one (ISO 32000-1 7.3.9), so the stream is read
    # and charged to the object-stream budget like any other.
    assert count_pdf_pages(with_parms(3, b"null")) == 3
    assert count_pdf_pages(with_parms(60, b"null")) == 60
    # So is a null in a one-filter parameter array, or an array of one filter.
    assert count_pdf_pages(with_parms(4, b"[ null ]")) == 4
    one_filter = _object_stream_pdf(5, 5, filter_name=b"[ /FlateDecode ]", extra=b"/DecodeParms [ null ] ")
    assert count_pdf_pages(one_filter) == 5
    # The PNG "Up" predictor cross-reference streams use is read; parameters
    # that do not match the data leave the count unknown.
    assert count_pdf_pages(_object_stream_pdf(6, 6, predictor=True)) == 6
    assert count_pdf_pages(with_parms(3, b"<< /Predictor 12 >>")) is None


@pytest.mark.asyncio
async def test_a_null_decode_parms_array_cannot_skip_the_stream_budget(render_spy: List[Any]) -> None:
    held = (b"2 0 " + b" " * (17 * 1024 * 1024), 4, [2], b"[ /FlateDecode ]", b"/DecodeParms [ null ] ")
    tree = _tree(1)
    document = _xref_stream_pdf([tree[0], tree[2]], {100: held})
    assert _count_or_refusal(document) == "pdf-object-streams"
    _assert_terminal_pdf_refusal(*await _service_pdf_job(document))
    assert render_spy == []


# --- Refusals are recorded where they are detected ---------------------------


def _pixel_check() -> None:
    from filefn.processing.limits import ensure_pixels_within

    ensure_pixels_within((10_001, 10_000))


def _swallowed_pixel_check() -> None:
    try:
        _pixel_check()
    except ProcessingLimitError:
        pass


_PIXEL_REFUSAL = f"{INPUT_TOO_LARGE_ERROR}: processing input exceeds the pixels limit (100010000 > {MAX_INPUT_PIXELS})"


def _artifact(name: str, input: ProcessorInput) -> ProcessorResult:
    return ProcessorResult(
        success=True,
        artifacts=[
            ProcessorOutputArtifact(
                kind=f"{name}-out", data=b"out", mimeType="application/octet-stream", storageKey=f"{input.storageKey}.{name}"
            )
        ],
    )


async def _group_while_handling(name: str, input: ProcessorInput) -> ProcessorResult:
    try:
        _pixel_check()
    except ProcessingLimitError:
        raise ExceptionGroup("cache", [ConnectionError("cache unavailable")])  # noqa: B904 - the implicit context is under test
    raise AssertionError("unreachable")


async def _replaced_from_none(name: str, input: ProcessorInput) -> ProcessorResult:
    try:
        _pixel_check()
    except ProcessingLimitError:
        raise RuntimeError("decoder failed") from None
    raise AssertionError("unreachable")


async def _replaced_without_context(name: str, input: ProcessorInput) -> ProcessorResult:
    _swallowed_pixel_check()
    raise RuntimeError("decoder failed")


async def _swallowed_then_success(name: str, input: ProcessorInput) -> ProcessorResult:
    _swallowed_pixel_check()
    return _artifact(name, input)


async def _swallowed_in_task_group_child(name: str, input: ProcessorInput) -> ProcessorResult:
    async def child() -> None:
        _swallowed_pixel_check()

    async with asyncio.TaskGroup() as group:
        group.create_task(child())
    return _artifact(name, input)


async def _swallowed_in_to_thread(name: str, input: ProcessorInput) -> ProcessorResult:
    await asyncio.to_thread(_swallowed_pixel_check)
    return _artifact(name, input)


async def _swallowed_in_executor_with_copied_context(name: str, input: ProcessorInput) -> ProcessorResult:
    import contextvars

    await asyncio.get_running_loop().run_in_executor(None, contextvars.copy_context().run, _swallowed_pixel_check)
    return _artifact(name, input)


class ScenarioProcessor:
    supportedMimeTypes = ["*/*"]

    def __init__(self, name: str, scenario: Any) -> None:
        self.name = name
        self.scenario = scenario

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        await get_data()
        return await self.scenario(self.name, input)  # type: ignore[no-any-return]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("scenario", "errors"),
    [
        (_group_while_handling, ["cache unavailable"]),
        (_replaced_from_none, []),
        (_replaced_without_context, ["decoder failed"]),
        (_swallowed_then_success, []),
        (_swallowed_in_task_group_child, []),
        (_swallowed_in_to_thread, []),
        (_swallowed_in_executor_with_copied_context, []),
    ],
)
@pytest.mark.parametrize("scenario_first", [True, False])
async def test_a_refusal_is_terminal_whatever_the_processor_does_with_it(
    scenario: Any, errors: List[str], scenario_first: bool
) -> None:
    storage = ChunkedStorage([b"a"])
    sibling = DecodingProcessor()
    processors: List[Any] = [ScenarioProcessor("scenario", scenario), sibling]
    service = _service(storage, processors if scenario_first else processors[::-1])

    result = await service.run_processing(_input(1), _ctx())

    # Only the processor that met the refusal is named, and the sibling ran
    # but nothing of either is published.
    assert sibling.decoded == [1]
    assert result["rejections"] == [f"scenario: {_PIXEL_REFUSAL}"]
    assert result["errors"] == [f"scenario: {error}" for error in errors]
    _assert_refused_job_published_nothing(storage, service, result)


@pytest.mark.asyncio
async def test_a_refusal_raised_as_is_counts_even_when_created_outside_the_job() -> None:
    made_earlier = ProcessingLimitError("pages", 100, 101)

    class RaisingProcessor:
        name = "raising"
        supportedMimeTypes = ["*/*"]

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            raise made_earlier

    storage = ChunkedStorage([b"a"])
    service = _service(storage, [RaisingProcessor(), MetadataProcessor()])

    result = await service.run_processing(_input(1), _ctx())

    assert result["rejections"] == [f"raising: {made_earlier}"] and result["errors"] == []
    _assert_refused_job_published_nothing(storage, service, result)


@pytest.mark.asyncio
async def test_refusal_recorders_do_not_leak_between_concurrent_jobs() -> None:
    from filefn.processing import limits

    class Interleaving:
        supportedMimeTypes = ["*/*"]

        def __init__(self, name: str, refuse: bool) -> None:
            self.name = name
            self.refuse = refuse

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            for _ in range(5):
                await asyncio.sleep(0)
                if self.refuse:
                    _swallowed_pixel_check()
            return _artifact(self.name, input)

    refused_storage, clean_storage = ChunkedStorage([b"a"]), ChunkedStorage([b"a"])
    refused_service = _service(refused_storage, [Interleaving("refused", True)])
    clean_service = _service(clean_storage, [Interleaving("clean", False), MetadataProcessor()])

    refused, clean = await asyncio.gather(
        refused_service.run_processing(_input(1), _ctx()),
        clean_service.run_processing(_input(1), _ctx()),
    )

    assert refused["rejections"] == [f"refused: {_PIXEL_REFUSAL}"]
    _assert_refused_job_published_nothing(refused_storage, refused_service, refused)
    assert clean == {"artifactsCreated": 2, "errors": [], "rejections": [], "retryable": False}
    assert [event.type for event in clean_service.seen_events] == ["processing.completed"]
    assert limits._REFUSALS.get() is None


@pytest.mark.asyncio
async def test_a_transient_failure_without_a_refusal_stays_retryable_beside_a_published_sibling() -> None:
    class Flaky:
        name = "flaky"
        supportedMimeTypes = ["*/*"]

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            await get_data()
            raise ExceptionGroup("io", [ConnectionError("cache unavailable")])

    storage = ChunkedStorage([b"a"])
    service = _service(storage, [Flaky(), MetadataProcessor()])

    result = await service.run_processing(_input(1), _ctx())

    assert result["rejections"] == [] and result["retryable"] is True
    assert result["artifactsCreated"] == 1 and len(result["errors"]) == 1
    assert [event.type for event in service.seen_events] == ["processing.completed"]


# --- PDF preflight work is linear in the source --------------------------------


def _overlapping_kids_pdf(kids: int, pad: int, opener: bytes, closer: bytes) -> bytes:
    """Page objects whose headers all sit inside one span (a hex string or a
    comment) that the first of them opens and that ends after the last."""
    out = b"%PDF-1.4\n"
    offsets: Dict[int, int] = {}
    numbers = [10 + index for index in range(kids)]
    offsets[1] = len(out)
    out += b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"
    offsets[2] = len(out)
    out += b"2 0 obj\n<< /Type /Pages /Count 1 /Kids [ %s ] >>\nendobj\n" % b" ".join(b"%d 0 R" % n for n in numbers)
    for number in numbers:
        offsets[number] = len(out)
        out += b"%d 0 obj << /Type /Page /X %s" % (number, opener) + b"0" * pad
    out += closer + b" >>\nendobj\n"
    return out + _xref_table(offsets) + b"trailer\n<< /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % len(out)


@pytest.mark.asyncio
@pytest.mark.parametrize(("opener", "closer"), [(b"<", b">"), (b"1 %", b"\n")])
async def test_page_objects_sharing_one_long_span_are_refused_in_linear_time(
    opener: bytes, closer: bytes, render_spy: List[Any]
) -> None:
    document = _overlapping_kids_pdf(2_000, 4 * 1024, opener, closer)
    started = time.monotonic()
    assert _count_or_refusal(document) == "pdf-work"
    # Rescanning the shared span for every page would read about 8 GiB.
    assert time.monotonic() - started < 5
    _assert_terminal_pdf_refusal(*await _service_pdf_job(document))
    assert render_spy == []
    # The same pages without the shared span are counted.
    assert count_pdf_pages(_overlapping_kids_pdf(3, 4 * 1024, b"<", b">")) == 3


def _shared_indirect_length_pdf(pages: int, padding: int) -> bytes:
    """Page objects that are streams, all with one whitespace-padded indirect /Length."""
    out = b"%PDF-1.4\n"
    offsets: Dict[int, int] = {}
    numbers = [10 + index for index in range(pages)]
    for number, body in _tree(pages)[:2]:
        offsets[number] = len(out)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    offsets[5] = len(out)
    out += b"5 0 obj" + b" " * padding + b"4\nendobj\n"
    for number in numbers:
        offsets[number] = len(out)
        out += b"%d 0 obj\n<< /Type /Page /Parent 2 0 R /Length 5 0 R >>\nstream\nbody\nendstream\nendobj\n" % number
    return out + _xref_table(offsets) + b"trailer\n<< /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % len(out)


def test_an_indirect_length_shared_by_many_streams_is_read_once() -> None:
    document = _shared_indirect_length_pdf(2_000, 4 * 1024 * 1024)
    started = time.monotonic()
    assert count_pdf_pages(document) == 2_000
    # Reading the 4 MiB /Length object again for each stream would read about 8 GiB.
    assert time.monotonic() - started < 5


def test_page_counting_stops_once_the_ceiling_is_passed() -> None:
    # An understated /Count: the leaves are walked, and the walk stops at the 101st.
    document = _classic_pdf(_tree(150, declared=1))
    assert count_pdf_pages(document) == 150
    assert count_pdf_pages(document, stop_after=100) == 101
    assert count_pdf_pages(_classic_pdf(_tree(3, declared=500)), stop_after=100) == 500
    assert count_pdf_pages(_classic_pdf(_tree(100)), stop_after=100) == 100


def _count_with_peak(data: bytes) -> Any:
    tracemalloc.start()
    try:
        return _count_or_refusal(data), tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def test_predictor_rows_are_undone_without_a_list_of_every_run() -> None:
    # A cross-reference stream of 400,000 "None" rows (one run per row).
    tree = _tree(1)
    out = b"%PDF-1.5\n"
    entries: Dict[int, Any] = {}
    for number, body in tree:
        entries[number] = (1, len(out), 0)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    size = 400_000
    xref_number = size - 1
    entries[xref_number] = (1, len(out), 0)
    rows = b"".join(b"\x00" + struct.pack(">BIH", *entries.get(number, (0, 0, 0))) for number in range(size))
    data = zlib.compress(rows)
    document = (
        out
        + b"%d 0 obj\n<< /Type /XRef /Size %d /W [ 1 4 2 ] /Root 1 0 R /Filter /FlateDecode"
        b" /DecodeParms << /Columns 7 /Predictor 12 >> /Length %d >>\nstream\n" % (xref_number, size, len(data))
        + data
        + b"\nendstream\nendobj\nstartxref\n%d\n%%%%EOF\n" % len(out)
    )
    del rows
    result, peak = _count_with_peak(document)
    assert result == 1
    # The decoded rows, their tags and the undone rows: a few times 3 MiB, not
    # a tuple for each of the 400,000 runs (about 45 MiB).
    assert peak < 24 * 1024 * 1024


def test_empty_cross_reference_subsections_are_not_kept() -> None:
    document = _classic_pdf(_tree(1))
    at = document.index(b"xref\n") + len(b"xref\n")
    padded = document[:at] + b"7 0\n" * 500_000 + document[at:]
    padded = padded[: padded.rindex(b"startxref")] + b"startxref\n%d\n%%%%EOF\n" % (at - len(b"xref\n"))
    result, peak = _count_with_peak(padded)
    assert result == 1
    # Not a tuple for each of the 500,000 empty subsections (about 50 MiB).
    assert peak < 8 * 1024 * 1024


def test_kept_cross_reference_subsections_are_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    from filefn.processing import limits

    monkeypatch.setattr(limits, "_PDF_MAX_XREF_SUBSECTIONS", 2)
    document = _classic_pdf(_tree(1))
    assert count_pdf_pages(document) == 1
    revised = _append_revision(document, [(10, b"<< /Type /Page >>"), (20, b"<< /Type /Page >>")])
    assert _count_or_refusal(revised) == "pdf-xref-subsections"


# --- Round 7: encoded spans, long names, malformed results, nested jobs --------


def _patch_lengths(out: bytes, starts: List[int], end: int) -> bytes:
    """Fills each zero-padded /Length so its stream body runs to `end`."""
    buf = bytearray(out)
    for at in starts:
        after = at + len(b"0000000000 >>\nstream\n")
        buf[at : at + 10] = b"%010d" % (end - after)
    return bytes(buf)


def _object_streams_sharing_a_tail(streams: int, tail: int) -> bytes:
    """Each page in its own object stream; every stream body runs on, past its
    compressed data and the later streams, to one shared endstream."""
    out = b"%PDF-1.5\n"
    entries: Dict[int, Any] = {}
    kids = b" ".join(b"%d 0 R" % (200 + index) for index in range(streams))
    for number, body in [(1, b"<< /Type /Catalog /Pages 2 0 R >>"), (2, b"<< /Type /Pages /Count %d /Kids [ %s ] >>" % (streams, kids))]:
        entries[number] = (1, len(out), 0)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    starts = []
    for index in range(streams):
        content, first, _ = _held([(200 + index, b"<< /Type /Page /Parent 2 0 R >>")])
        entries[100 + index] = (1, len(out), 0)
        entries[200 + index] = (2, 100 + index, 0)
        out += b"%d 0 obj\n<< /Type /ObjStm /N 1 /First %d /Filter /FlateDecode /Length " % (100 + index, first)
        starts.append(len(out))
        out += b"0000000000 >>\nstream\n" + zlib.compress(content)
    out += b" " * tail
    out = _patch_lengths(out, starts, len(out)) + b"\nendstream\nendobj\n"
    xref_number = max(entries) + 1
    rows = zlib.compress(b"".join(struct.pack(">BIH", *entries.get(n, (0, 0, 0))) for n in range(xref_number)))
    xref_at = len(out)
    return (
        out
        + b"%d 0 obj\n<< /Type /XRef /Size %d /W [ 1 4 2 ] /Root 1 0 R /Filter /FlateDecode /Length %d >>\nstream\n"
        % (xref_number, xref_number, len(rows))
        + rows
        + b"\nendstream\nendobj\nstartxref\n%d\n%%%%EOF\n" % xref_at
    )


def _xref_streams_sharing_a_tail(sections: int, tail: int) -> bytes:
    """A /Prev chain of cross-reference streams whose bodies all run to one shared endstream."""
    out = b"%PDF-1.5\n"
    offsets: Dict[int, int] = {}
    for number, body in _tree(1):
        offsets[number] = len(out)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    rows = zlib.compress(b"".join(struct.pack(">BIH", 1 if n in offsets else 0, offsets.get(n, 0), 0) for n in range(11)))
    starts: List[int] = []
    previous: Optional[int] = None
    for index in range(sections):
        section_at = len(out)
        prev = b"/Prev %d " % previous if previous is not None else b""
        out += b"%d 0 obj\n<< /Type /XRef /Size 11 /W [ 1 4 2 ] /Root 1 0 R %s/Filter /FlateDecode /Length " % (20 + index, prev)
        starts.append(len(out))
        out += b"0000000000 >>\nstream\n" + rows
        previous = section_at
    out += b" " * tail
    return _patch_lengths(out, starts, len(out)) + b"\nendstream\nendobj\nstartxref\n%d\n%%%%EOF\n" % previous


def test_stream_bodies_sharing_one_long_tail_are_charged_for_every_encoded_byte() -> None:
    tail = 4 * 1024 * 1024
    # Controls: without the shared tail, the same documents are counted.
    assert _count_or_refusal(_object_streams_sharing_a_tail(50, 0)) == 50
    assert _count_or_refusal(_xref_streams_sharing_a_tail(50, 0)) == 1

    started = time.monotonic()
    # zlib copies everything past a Flate stream's end, so each decode reads
    # the shared tail again: the encoded spans, not the decoded bytes, run out
    # the work budget.
    assert _count_or_refusal(_object_streams_sharing_a_tail(50, tail)) == "pdf-work"
    assert _count_or_refusal(_xref_streams_sharing_a_tail(50, tail)) == "pdf-work"
    assert time.monotonic() - started < 5


@pytest.mark.asyncio
async def test_object_streams_sharing_one_long_tail_are_a_terminal_refusal_in_the_service(render_spy: List[Any]) -> None:
    started = time.monotonic()
    storage, service, result = await _service_pdf_job(_object_streams_sharing_a_tail(50, 4 * 1024 * 1024))

    assert time.monotonic() - started < 5
    assert render_spy == []
    _assert_terminal_pdf_refusal(storage, service, result)


def test_a_huge_escaped_name_is_neither_copied_nor_unescaped() -> None:
    huge = b"/" + b"#41" * (16 * 1024 * 1024)  # 48 MiB
    tree = _tree(1)
    document = _classic_pdf([(1, b"<< %s 1 /Type /Catalog /Pages 2 0 R >>" % huge)] + tree[1:])
    started = time.monotonic()
    count, peak = _count_with_peak(document)

    # The over-long name keeps its place as a key, so the catalog still reads.
    assert count == 1
    assert time.monotonic() - started < 5
    assert peak < 64 * 1024 * 1024
    # A name of ordinary length is still unescaped.
    escaped = [(1, b"<< /Ty#70e /Catalog /Pag#65s 2 0 R >>")] + _tree(3)[1:]
    assert _count_or_refusal(_classic_pdf(escaped)) == 3


class CatchingProcessor:
    """Reads the source, catches its refusal, and returns `returned`."""

    supportedMimeTypes = ["*/*"]

    def __init__(self, name: str, returned: Any) -> None:
        self.name = name
        self.returned = returned

    async def process(self, input: ProcessorInput, get_data: Any) -> Any:
        try:
            await get_data()
        except ProcessingLimitError:
            pass
        return self.returned


@pytest.mark.asyncio
async def test_a_refusal_decides_the_outcome_whatever_malformed_result_follows_it() -> None:
    storage = ChunkedStorage([b"a" * 11])
    service = _service(storage, [CatchingProcessor("catching", {"success": True}), DecodingProcessor("decoder", swallow=True)], max_file_bytes=10)

    result = await service.run_processing(_input(5), _ctx())

    assert [r.split(":")[0] for r in result["rejections"]] == ["catching", "decoder"]
    # The unreadable result is still listed, as any failure beside a refusal is.
    assert [e.split(":")[0] for e in result["errors"]] == ["catching"]
    _assert_refused_job_published_nothing(storage, service, result)


@pytest.mark.asyncio
async def test_a_malformed_result_without_a_refusal_fails_only_its_processor() -> None:
    storage = ChunkedStorage([b"a" * 4])
    decoder = DecodingProcessor()
    service = _service(storage, [CatchingProcessor("malformed", {"success": True}), CatchingProcessor("empty", None), decoder])

    result = await service.run_processing(_input(4), _ctx())

    assert [e.split(":")[0] for e in result["errors"]] == ["malformed", "empty"]
    assert result["rejections"] == [] and result["retryable"] is True
    assert storage.put_calls == [f"{SOURCE_KEY}.decoder"] and result["artifactsCreated"] == 1
    assert [event.type for event in service.seen_events] == ["processing.completed"]


@pytest.mark.asyncio
async def test_a_job_run_inside_a_processor_cannot_refuse_that_processors_job() -> None:
    from filefn.processing import limits

    inner_results: List[Any] = []

    class NestingProcessor:
        name = "nesting"
        supportedMimeTypes = ["*/*"]

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            await get_data()
            # Another file, declared over the limit, refused before any read.
            inner_results.append(await service.run_processing(_input(11), _ctx()))
            return _artifact(self.name, input)

    storage = ChunkedStorage([b"a" * 4])
    service = _service(storage, [NestingProcessor()], max_file_bytes=10)

    outer = await service.run_processing(_input(4), _ctx())

    assert inner_results[0]["retryable"] is False and len(inner_results[0]["rejections"]) == 1
    assert outer == {"artifactsCreated": 1, "errors": [], "rejections": [], "retryable": False}
    assert storage.put_calls == [f"{SOURCE_KEY}.nesting"]
    assert [event.type for event in service.seen_events] == ["processing.failed", "processing.completed"]
    assert limits._REFUSALS.get() is None


def _padded_object_stream_pdf(padding: int, padding_body: bytes, real: List[Any]) -> bytes:
    """One object stream whose header lists `padding` distinct numbers before
    the page-tree objects in `real`, each padding entry `padding_body` long."""
    body = padding_body * padding
    pairs = [b"%d %d" % (100_000 + index, index * len(padding_body)) for index in range(padding)]
    for number, text in real:
        pairs.append(b"%d %d" % (number, len(body)))
        body += text + b"\n"
    header = b" ".join(pairs) + b" "
    held = [None] * padding + [number for number, _ in real]
    return _xref_stream_pdf(streams={10: (header + body, len(header), held, b"/FlateDecode", b"")})


_REAL_TREE = [
    (1, b"<< /Type /Catalog /Pages 2 0 R >>"),
    (2, b"<< /Type /Pages /Count 1 /Kids [ 3 0 R ] >>"),
    (3, b"<< /Type /Page /Parent 2 0 R >>"),
]


@pytest.mark.parametrize("padding,padding_body", [(1_400_000, b""), (900_000, b"[]")])
def test_object_stream_bookkeeping_does_not_grow_with_its_entry_count(padding: int, padding_body: bytes) -> None:
    document = _padded_object_stream_pdf(padding, padding_body, _REAL_TREE)
    started = time.monotonic()
    # The page tree is found past every padding entry, and the entries the
    # walk never asks for are never parsed or kept as objects.
    assert _count_or_refusal(document) == 1
    assert time.monotonic() - started < 5
    count, peak = _count_with_peak(document)  # tracing slows the count, so it is timed apart
    assert count == 1
    assert peak < 64 * 1024 * 1024


def test_an_object_stream_entry_is_read_at_the_index_its_cross_reference_entry_gives() -> None:
    assert _count_or_refusal(_object_stream_pdf(3, 3)) == 3
    two_pages = [
        (1, b"<< /Type /Catalog /Pages 2 0 R >>"),
        (2, b"<< /Type /Pages /Count 2 /Kids [ 3 0 R 4 0 R ] >>"),
        (3, b"<< /Type /Page >>"),
        (4, b"<< /Type /Page >>"),
    ]
    later = (2, b"<< /Type /Pages /Count 1 /Kids [ 3 0 R ] >>")
    content, first, _ = _held(two_pages + [later])
    # Object 2 is listed twice; the entry's index decides which copy is read,
    # whichever comes first in the header.
    for index, pages in ((1, 2), (4, 1)):
        held = [1, (2, index), 3, 4]
        document = _xref_stream_pdf(streams={10: (content, first, held, b"/FlateDecode", b"")})
        assert _count_or_refusal(document) == pages
    # An index whose header entry lists another object, or past the header,
    # resolves nothing.
    for index in (0, 5):
        document = _xref_stream_pdf(streams={10: (content, first, [1, (2, index), 3, 4], b"/FlateDecode", b"")})
        assert _count_or_refusal(document) is None


class LazyRefusalResult:
    """A result whose `success` hits a limit only when it is read."""

    artifacts: List[Any] = []
    error = None

    @property
    def success(self) -> bool:
        _pixel_check()
        return True


@pytest.mark.asyncio
@pytest.mark.parametrize("lazy_first", [True, False])
async def test_a_refusal_raised_while_a_result_is_read_is_terminal(lazy_first: bool) -> None:
    storage = ChunkedStorage([b"a" * 4])
    processors: List[Any] = [CatchingProcessor("lazy", LazyRefusalResult()), DecodingProcessor()]
    service = _service(storage, processors if lazy_first else processors[::-1])

    result = await service.run_processing(_input(4), _ctx())

    assert [r.split(":")[0] for r in result["rejections"]] == ["lazy"]
    assert result["errors"] == []
    _assert_refused_job_published_nothing(storage, service, result)


# --- Round 9: failures beside a refusal raised while a result is read ---------


class GroupedRefusalResult:
    """A result whose `success` fails with a refusal beside a storage error."""

    artifacts: List[Any] = []
    error = None

    @property
    def success(self) -> bool:
        try:
            _pixel_check()
        except ProcessingLimitError as refusal:
            raise ExceptionGroup("read", [refusal, ConnectionError("storage went away")]) from None
        return True


@pytest.mark.asyncio
async def test_a_failure_beside_a_refusal_raised_while_a_result_is_read_stays_listed() -> None:
    storage = ChunkedStorage([b"a" * 4])
    service = _service(storage, [CatchingProcessor("grouped", GroupedRefusalResult()), DecodingProcessor()])

    result = await service.run_processing(_input(4), _ctx())

    assert [r.split(":")[0] for r in result["rejections"]] == ["grouped"]
    assert result["errors"] == ["grouped: storage went away"]
    _assert_refused_job_published_nothing(storage, service, result)


class LazyDataArtifact:
    """An artifact whose `data` hits a limit only when it is read."""

    kind = "lazy"
    mimeType = "application/octet-stream"
    storageKey = f"{SOURCE_KEY}.lazy"
    metadata = None

    @property
    def data(self) -> bytes:
        _pixel_check()
        return b"never"


@pytest.mark.asyncio
@pytest.mark.parametrize("lazy_first", [True, False])
async def test_a_refusal_raised_while_an_artifact_is_read_is_terminal(lazy_first: bool) -> None:
    storage = ChunkedStorage([b"a" * 4])
    lazy = SimpleNamespace(success=True, artifacts=[LazyDataArtifact()], error=None)
    processors: List[Any] = [CatchingProcessor("lazy", lazy), DecodingProcessor()]
    service = _service(storage, processors if lazy_first else processors[::-1])

    result = await service.run_processing(_input(4), _ctx())

    assert [r.split(":")[0] for r in result["rejections"]] == ["lazy"]
    assert result["errors"] == []
    _assert_refused_job_published_nothing(storage, service, result)


# --- Round 9: overlapping cross-reference subsections, truncated GIFs, artifacts


def _tree_update(document: bytes, pages: int, table: Any) -> bytes:
    """An incremental update rewriting the catalog and a `pages`-page tree,
    indexed by the section `table(offsets, xref_at)` returns, with /Prev."""
    previous = int(document[document.rfind(b"startxref") + len(b"startxref") :].split()[0])
    out = document
    offsets: Dict[int, int] = {}
    for number, body in _tree(pages):
        offsets[number] = len(out)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    xref_at = len(out)
    return out + table(offsets, xref_at, previous) + b"\nstartxref\n%d\n%%%%EOF\n" % xref_at


def _classic_update(document: bytes, pages: int, extra: bytes, extra_first: bool = False) -> bytes:
    def table(offsets: Dict[int, int], xref_at: int, previous: int) -> bytes:
        full = _xref_table(offsets)
        body = full[len(b"xref\n") :]
        subsections = extra + body if extra_first else body + extra
        return b"xref\n" + subsections + b"trailer\n<< /Root 1 0 R /Prev %d >>" % previous

    return _tree_update(document, pages, table)


def _stream_update(document: bytes, pages: int, index_extra: List[int]) -> bytes:
    """The same update indexed by a cross-reference stream whose /Index
    lists every object, then the (start, count) ranges in `index_extra`."""

    def table(offsets: Dict[int, int], xref_at: int, previous: int) -> bytes:
        entries = {number: (1, offset, 0) for number, offset in offsets.items()}
        xref_number = max(entries) + 1
        entries[xref_number] = (1, xref_at, 0)
        numbers = list(range(xref_number + 1))
        for position in range(0, len(index_extra), 2):
            start, count = index_extra[position : position + 2]
            numbers += range(start, start + count)
        rows = b"".join(struct.pack(">BII", *entries.get(number, (0, 0, 0))) for number in numbers)
        index = b" ".join(b"%d" % value for value in [0, xref_number + 1, *index_extra])
        return (
            b"%d 0 obj\n<< /Type /XRef /Size %d /W [ 1 4 4 ] /Index [ %s ] /Root 1 0 R /Prev %d /Length %d >>\nstream\n"
            % (xref_number, xref_number + 1, index, previous, len(rows))
            + rows
            + b"\nendstream\nendobj"
        )

    return _tree_update(document, pages, table)


@pytest.mark.parametrize(
    "build",
    [
        # The newest table lists the catalog twice: in its full subsection and
        # in a second one, after it or before it in the file.
        lambda base: _classic_update(base, 101, b"1 1\n%010d 00000 n \n" % 9),
        lambda base: _classic_update(base, 101, b"1 1\n%010d 00000 n \n" % 9, extra_first=True),
        lambda base: _classic_update(base, 101, b"2 1\n0000000000 00000 f \n"),
        # A cross-reference stream whose /Index ranges overlap.
        lambda base: _stream_update(base, 101, [1, 1]),
        lambda base: _stream_update(base, 101, [5, 10]),
    ],
)
def test_overlapping_subsections_never_resolve_an_object_from_an_older_section(build: Any) -> None:
    # The superseded revision's one-page tree must not be counted for the
    # 101-page tree the newest section lists, whatever subsection the bisect lands on.
    base = _classic_pdf(_tree(1))
    assert _count_or_refusal(build(base)) is None


def test_adjacent_subsections_and_a_tree_at_the_ceiling_still_count() -> None:
    base = _classic_pdf(_tree(1))
    assert count_pdf_pages(_classic_update(base, 100, b"")) == 100
    assert count_pdf_pages(_classic_update(base, 101, b"")) == 101
    # A subsection that starts where the full one ends does not overlap it.
    adjacent = _classic_update(base, 100, b"111 1\n0000000000 00000 f \n")
    assert count_pdf_pages(adjacent) == 100
    assert count_pdf_pages(_classic_update(base, 100, b"111 1\n0000000000 00000 f \n", extra_first=True)) == 100
    assert count_pdf_pages(_stream_update(base, 100, [])) == 100
    assert count_pdf_pages(_stream_update(base, 101, [])) == 101
    assert count_pdf_pages(_stream_update(base, 100, [500, 2])) == 100


@pytest.mark.asyncio
async def test_a_pdf_with_overlapping_subsections_never_reaches_the_decoder(pdf_opener: Dict[str, Any]) -> None:
    base = _classic_pdf(_tree(1))
    for document in (_classic_update(base, 101, b"1 1\n%010d 00000 n \n" % 9), _stream_update(base, 101, [1, 1])):
        pdf_opener["opened"].clear()
        result = await _pdf_preview(document)
        assert result.success is True and pdf_opener["opened"] == [] and pdf_opener["loaded"] == []
        assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"placeholder"}


_SMALL_SCREEN = b"GIF89a" + struct.pack("<HHBBB", 1, 1, 0, 0, 0)
_HUGE_FRAME_ONLY = _SMALL_SCREEN + b"\x2c" + struct.pack("<HHHHB", 0, 0, 60_000, 60_000, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("processor_name", ["thumbnail", "image-transform"])
@pytest.mark.parametrize(
    "data",
    [
        # A frame descriptor over the ceiling, cut off before its pixel data.
        _HUGE_FRAME_ONLY,
        # Only the descriptor's extent (8 bytes, no packed flags byte): Pillow
        # sizes its canvas from these before it reads the ninth byte.
        _HUGE_FRAME_ONLY[:-1],
        # Only the logical screen's dimensions (10 to 12 bytes of header).
        b"GIF89a" + struct.pack("<HH", 60_000, 60_000),
        b"GIF89a" + struct.pack("<HHB", 60_000, 60_000, 0),
    ],
)
async def test_a_truncated_gif_is_refused_by_the_dimensions_read_before_it_ends(
    processor_name: str, data: bytes, decoder_spy: Dict[str, Any]
) -> None:
    processor = (
        create_thumbnail_processor()
        if processor_name == "thumbnail"
        else create_image_transform_processor(
            ImageTransformConfig(operations=[ImageTransformOperation(operation="resize", options=ResizeOptions(width=4, height=4))])
        )
    )
    storage = ChunkedStorage([data])
    service = _service(storage, [processor])

    result = await service.run_processing(_input(len(data), "image/gif"), _ctx())

    assert result["rejections"] == [f"{processor.name}: {INPUT_TOO_LARGE_ERROR}"]
    assert storage.put_calls == [] and result["retryable"] is False
    assert [event.type for event in service.seen_events] == ["processing.failed"]


@pytest.mark.parametrize(
    "data",
    [
        _SMALL_SCREEN + b"\x2c" + struct.pack("<HHHHB", 0, 0, 8, 8, 0),
        _SMALL_SCREEN + b"\x2c" + struct.pack("<HHHH", 0, 0, 8, 8),
        # Seven descriptor bytes: the extent is incomplete, so nothing is sized.
        _HUGE_FRAME_ONLY[:-2],
        b"GIF89a" + struct.pack("<HH", 8, 8),
    ],
)
def test_a_truncated_gif_within_the_ceiling_is_an_ordinary_unreadable_image(data: bytes) -> None:
    with pytest.raises(ValueError, match="unreadable GIF"):
        open_image_within_limits(io.BytesIO(data))


@pytest.mark.asyncio
async def test_artifact_fields_are_validated_before_they_are_published() -> None:
    storage = ChunkedStorage([b"a" * 4])
    bad = SimpleNamespace(kind="bad", data=12_345, mimeType="application/octet-stream", storageKey=f"{SOURCE_KEY}.bad", metadata=None)
    text = SimpleNamespace(kind="text", data="ok", mimeType="text/plain", storageKey=f"{SOURCE_KEY}.text", metadata=None)
    processors: List[Any] = [
        CatchingProcessor("bad", SimpleNamespace(success=True, artifacts=[bad], error=None)),
        CatchingProcessor("text", SimpleNamespace(success=True, artifacts=[text], error=None)),
        DecodingProcessor(),
    ]
    service = _service(storage, processors)

    result = await service.run_processing(_input(4), _ctx())

    # Non-bytes data never reaches storage; the processor that returned it fails alone.
    assert [e.split(":")[0] for e in result["errors"]] == ["bad"]
    assert storage.put_calls == [f"{SOURCE_KEY}.text", f"{SOURCE_KEY}.decoder"]
    assert result["rejections"] == [] and result["artifactsCreated"] == 2


# --- Round 10: artifact data is copied into exact bytes inside the refusal scope


class LimitOnLenBytes(bytes):
    """Artifact data whose own size hits a limit when it is measured."""

    def __len__(self) -> int:
        _pixel_check()
        return 0


class LyingLenBytes(bytes):
    def __len__(self) -> int:
        return 1


@pytest.mark.asyncio
@pytest.mark.parametrize("sized_first", [True, False])
async def test_a_refusal_raised_while_artifact_data_is_measured_is_terminal(sized_first: bool) -> None:
    storage = ChunkedStorage([b"a" * 4])
    artifact = SimpleNamespace(
        kind="sized", data=LimitOnLenBytes(b"data"), mimeType="application/octet-stream", storageKey=f"{SOURCE_KEY}.sized", metadata=None
    )
    processors: List[Any] = [CatchingProcessor("sized", SimpleNamespace(success=True, artifacts=[artifact], error=None)), DecodingProcessor()]
    service = _service(storage, processors if sized_first else processors[::-1])

    result = await service.run_processing(_input(4), _ctx())

    assert [r.split(":")[0] for r in result["rejections"]] == ["sized"]
    _assert_refused_job_published_nothing(storage, service, result)


@pytest.mark.asyncio
async def test_published_artifact_data_is_exact_bytes_of_its_reported_size() -> None:
    put_types: List[type] = []

    class RecordingStorage(ChunkedStorage):
        async def put_object(self, key: str, data: Any, metadata: Any = None, target: Any = None) -> Dict[str, Any]:
            put_types.append(type(data))
            return await super().put_object(key, data, metadata, target)

    storage = RecordingStorage([b"a" * 4])
    plain = SimpleNamespace(kind="plain", data=bytearray(b"abc"), mimeType="text/plain", storageKey=f"{SOURCE_KEY}.plain", metadata=None)
    sub = SimpleNamespace(kind="sub", data=type("Sub", (bytes,), {})(b"abcd"), mimeType="text/plain", storageKey=f"{SOURCE_KEY}.sub", metadata=None)
    lying = SimpleNamespace(kind="lying", data=LyingLenBytes(b"abcd"), mimeType="text/plain", storageKey=f"{SOURCE_KEY}.lying", metadata=None)
    processors: List[Any] = [
        CatchingProcessor("ok", SimpleNamespace(success=True, artifacts=[plain, sub], error=None)),
        CatchingProcessor("lying", SimpleNamespace(success=True, artifacts=[lying], error=None)),
    ]
    service = _service(storage, processors)

    result = await service.run_processing(_input(4), _ctx())

    # A size the data contradicts is that processor's failure; the rest publish as plain bytes.
    assert [e.split(":")[0] for e in result["errors"]] == ["lying"]
    assert storage.put_calls == [f"{SOURCE_KEY}.plain", f"{SOURCE_KEY}.sub"]
    assert put_types == [bytes, bytes]


# --- Round 11: a hybrid table and its /XRefStm stream locating an object differently


def _hybrid_conflict(table_entry: str, stream_entry: str) -> bytes:
    """One hybrid section whose table lists object 2 as the one-page `decoy`,
    the 101-page `real` tree, or `free`, and whose /XRefStm stream gives it a
    type-1 entry (`real` or `decoy`), a type-2 entry into an object stream
    (`held`), or a free entry (`free`). Pages 10-110 are in the table."""
    out = b"%PDF-1.5\n"
    offsets: Dict[int, int] = {}

    def write(number: int, body: bytes) -> int:
        nonlocal out
        at = len(out)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
        return at

    real_body = _tree(101)[1][1]
    offsets[1] = write(1, b"<< /Type /Catalog /Pages 2 0 R >>")
    for number in range(10, 111):
        offsets[number] = write(number, b"<< /Type /Page /Parent 2 0 R >>")
    at = {"decoy": write(2, b"<< /Type /Pages /Count 1 /Kids [ 10 0 R ] >>"), "real": write(2, real_body)}
    content, first, _ = _held([(2, real_body)])
    offsets[200] = write(200, b"<< /Type /ObjStm /N 1 /First %d /Length %d >>\nstream\n%s\nendstream" % (first, len(content), content))
    if table_entry != "free":
        offsets[2] = at[table_entry]
    row = {"held": (2, 200, 0), "free": (0, 0, 0)}.get(stream_entry) or (1, at.get(stream_entry, 0), 0)
    rows = struct.pack(">BII", *row)
    stream_at = write(201, b"<< /Type /XRef /Size 202 /W [ 1 4 4 ] /Index [ 2 1 ] /Length %d >>\nstream\n%s\nendstream" % (len(rows), rows))
    table_at = len(out)
    trailer = b"trailer\n<< /Root 1 0 R /XRefStm %d >>\nstartxref\n%d\n%%%%EOF\n" % (stream_at, table_at)
    return out + _xref_table(offsets) + trailer


@pytest.mark.parametrize("stream_entry", ["real", "held"])
def test_a_table_entry_its_hybrid_stream_contradicts_is_indeterminate(stream_entry: str) -> None:
    # The table points the page tree at a one-page decoy and the stream at the
    # 101-page tree: readers disagree, so neither is counted.
    assert _count_or_refusal(_hybrid_conflict("decoy", stream_entry)) is None


@pytest.mark.parametrize(
    ("table_entry", "stream_entry", "pages"),
    [
        # Agreeing duplicates resolve.
        ("real", "real", 101),
        ("decoy", "decoy", 1),
        # A free or absent table entry falls back to the stream, and a free
        # stream entry contradicts nothing.
        ("free", "held", 101),
        ("free", "real", 101),
        ("real", "free", 101),
    ],
)
def test_agreeing_or_free_hybrid_entries_still_count(table_entry: str, stream_entry: str, pages: int) -> None:
    assert count_pdf_pages(_hybrid_conflict(table_entry, stream_entry)) == pages


@pytest.mark.asyncio
async def test_a_contradicted_hybrid_entry_never_reaches_the_decoder(pdf_opener: Dict[str, Any]) -> None:
    for stream_entry in ("real", "held"):
        pdf_opener["opened"].clear()
        result = await _pdf_preview(_hybrid_conflict("decoy", stream_entry))
        assert result.success is True and pdf_opener["opened"] == [] and pdf_opener["loaded"] == []
        assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"placeholder"}


# --- Round 12: publication stores detached metadata against the job's own identity


class LimitOnItemsDict(dict):
    """Nested metadata that hits a limit when its entries are read."""

    def items(self) -> Any:
        _pixel_check()
        return super().items()


class LimitOnIterList(list):
    def __iter__(self) -> Any:
        _pixel_check()
        return super().__iter__()


def _metadata_artifact(name: str, metadata: Any) -> SimpleNamespace:
    return SimpleNamespace(kind=name, data=b"m", mimeType="application/json", storageKey=f"{SOURCE_KEY}.{name}", metadata=metadata)


@pytest.mark.asyncio
@pytest.mark.parametrize("nested", [LimitOnItemsDict(a=1), LimitOnIterList([1])], ids=["dict", "list"])
@pytest.mark.parametrize("nested_first", [True, False])
async def test_a_refusal_raised_while_nested_metadata_is_read_is_terminal(nested: Any, nested_first: bool) -> None:
    storage = ChunkedStorage([b"a" * 4])
    returned = SimpleNamespace(success=True, artifacts=[_metadata_artifact("nested", {"outer": nested})], error=None)
    processors: List[Any] = [CatchingProcessor("nested", returned), DecodingProcessor()]
    service = _service(storage, processors if nested_first else processors[::-1])

    result = await service.run_processing(_input(4), _ctx())

    assert [r.split(":")[0] for r in result["rejections"]] == ["nested"]
    assert result["errors"] == []
    _assert_refused_job_published_nothing(storage, service, result)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad",
    [object(), float("nan"), {1: "int key"}, datetime(2026, 1, 1), Decimal("1.5"), {"a"}, b"bytes"],
    ids=["object", "nan", "int-key", "datetime", "decimal", "set", "bytes"],
)
async def test_metadata_that_is_not_plain_json_fails_only_its_processor(bad: Any) -> None:
    # The Python 0.3.0 contract: such metadata, stored as given before, is the
    # processor's failure (retryable like any other), never a refusal.
    storage = ChunkedStorage([b"a" * 4])
    returned = SimpleNamespace(success=True, artifacts=[_metadata_artifact("bad", {"outer": [bad]})], error=None)
    service = _service(storage, [CatchingProcessor("bad", returned), DecodingProcessor()])

    result = await service.run_processing(_input(4), _ctx())

    assert [e.split(":")[0] for e in result["errors"]] == ["bad"]
    assert result["rejections"] == [] and result["retryable"] is True
    assert storage.put_calls == [f"{SOURCE_KEY}.decoder"] and result["artifactsCreated"] == 1


@pytest.mark.asyncio
async def test_metadata_that_is_not_plain_json_beside_a_refusal_leaves_the_job_terminal() -> None:
    # Declared within the limit, so every processor runs; the read finds more.
    storage = ChunkedStorage([b"a" * 6, b"a" * 6])
    returned = SimpleNamespace(success=True, artifacts=[_metadata_artifact("bad", {"at": datetime(2026, 1, 1)})], error=None)
    service = _service(storage, [CatchingProcessor("bad", returned), DecodingProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(10), _ctx())

    assert [e.split(":")[0] for e in result["errors"]] == ["bad"]
    # A refused source refuses every processor; the metadata failure stays listed.
    assert [r.split(":")[0] for r in result["rejections"]] == ["bad", "decoder"]
    assert result["retryable"] is False and storage.put_calls == []


def _shared_reference_dag(levels: int) -> List[Any]:
    """A list whose two items are the same list, nested `levels` deep: few
    objects, but 2**(levels+1) values when visited."""
    node: List[Any] = [0]
    for _ in range(levels):
        node = [node, node]
    return node


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad",
    [10**5000, _shared_reference_dag(20), {"k": [0] * 9998}],
    ids=["int-too-long-to-encode", "shared-reference-dag", "one-value-over-the-ceiling"],
)
async def test_metadata_the_row_cannot_store_fails_only_its_processor_before_publication(bad: Any) -> None:
    storage = ChunkedStorage([b"a" * 4])
    returned = SimpleNamespace(success=True, artifacts=[_metadata_artifact("bad", {"outer": bad})], error=None)
    service = _service(storage, [CatchingProcessor("bad", returned), DecodingProcessor()])

    result = await service.run_processing(_input(4), _ctx())

    assert [e.split(":")[0] for e in result["errors"]] == ["bad"]
    assert result["rejections"] == [] and result["retryable"] is True
    assert storage.put_calls == [f"{SOURCE_KEY}.decoder"] and result["artifactsCreated"] == 1


@pytest.mark.asyncio
async def test_metadata_at_the_value_ceiling_is_published_unchanged() -> None:
    storage = ChunkedStorage([b"a" * 4])
    # The outer dict, the "outer" dict, its list and 9,997 items: 10,000 values.
    metadata = {"outer": {"k": [0] * 9997}}
    returned = SimpleNamespace(success=True, artifacts=[_metadata_artifact("full", metadata)], error=None)
    service = _service(storage, [CatchingProcessor("full", returned)])

    result = await service.run_processing(_input(4), _ctx())

    assert result["errors"] == [] and result["artifactsCreated"] == 1
    [row] = service.db.rows["fileArtifacts"]
    assert row["metadata"] == metadata


# --- Round 14: the metadata copy is bounded in work and memory, not just in visits

METADATA_CHARS = 1_048_576


def _self_referential_list(length: int) -> List[Any]:
    items: List[Any] = [0] * length
    items[0] = items
    return items


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad",
    [
        {"metadata": {"k": ["s" * 1_000_000] * 9_000}},
        {"metadata": {"k": [0] * 1_000_000}},
        {"metadata": {"k": _self_referential_list(1_000_000)}},
        {"metadata": {str(i): 0 for i in range(1_000_000)}},
        {"metadata": {"s": "x" * (METADATA_CHARS - 5), "n": 1000}},
        {"metadata": ["s" * 1_000_000] * 9_000},
        {"kind": ["s" * 1_000_000] * 9_000},
    ],
    ids=[
        "shared-long-string",
        "long-list",
        "self-referential-long-list",
        "long-dict",
        "int-digits-over-the-ceiling",
        "metadata-not-a-dict",
        "invalid-field-not-rendered",
    ],
)
async def test_metadata_over_the_work_ceilings_fails_its_processor_quickly(bad: Dict[str, Any]) -> None:
    storage = ChunkedStorage([b"a" * 4])
    artifact = _metadata_artifact("bad", None)
    for field, value in bad.items():
        setattr(artifact, field, value)
    returned = SimpleNamespace(success=True, artifacts=[artifact], error=None)
    service = _service(storage, [CatchingProcessor("bad", returned), DecodingProcessor()])

    tracemalloc.start()
    started = time.perf_counter()
    try:
        result = await service.run_processing(_input(4), _ctx())
        elapsed = time.perf_counter() - started
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert [e.split(":")[0] for e in result["errors"]] == ["bad"]
    assert result["rejections"] == [] and result["retryable"] is True
    assert storage.put_calls == [f"{SOURCE_KEY}.decoder"] and result["artifactsCreated"] == 1
    # Each ceiling is checked before the work it bounds: no copy of the long
    # list, and the shared string is copied at most once (about 1 MB).
    assert elapsed < 2.0 and peak < 16 * 1024 * 1024


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "metadata",
    [
        # Keys "s" and "n" (2), the string, and "999" (3): exactly the ceiling.
        {"s": "x" * (METADATA_CHARS - 5), "n": 999},
        {"a": "x" * ((METADATA_CHARS - 2) // 2), "b": "y" * ((METADATA_CHARS - 2) // 2)},
        {"n": 10**4299, "m": -(10**4299)},
    ],
    ids=["string-and-int-digits", "two-strings", "ints-at-the-digit-cap"],
)
async def test_metadata_at_the_character_ceiling_is_published_unchanged(metadata: Dict[str, Any]) -> None:
    storage = ChunkedStorage([b"a" * 4])
    returned = SimpleNamespace(success=True, artifacts=[_metadata_artifact("full", metadata)], error=None)
    service = _service(storage, [CatchingProcessor("full", returned)])

    result = await service.run_processing(_input(4), _ctx())

    assert result["errors"] == [] and result["artifactsCreated"] == 1
    [row] = service.db.rows["fileArtifacts"]
    assert row["metadata"] == metadata


@pytest.mark.asyncio
async def test_a_metadata_int_over_the_digit_cap_fails_even_with_the_interpreter_limit_off() -> None:
    storage = ChunkedStorage([b"a" * 4])
    returned = SimpleNamespace(success=True, artifacts=[_metadata_artifact("bad", {"k": 10**4300})], error=None)
    service = _service(storage, [CatchingProcessor("bad", returned), DecodingProcessor()])
    previous = sys.get_int_max_str_digits()
    sys.set_int_max_str_digits(0)
    try:
        result = await service.run_processing(_input(4), _ctx())
    finally:
        sys.set_int_max_str_digits(previous)

    assert [e.split(":")[0] for e in result["errors"]] == ["bad"] and "4300 digits" in result["errors"][0]
    assert storage.put_calls == [f"{SOURCE_KEY}.decoder"] and result["artifactsCreated"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("opaque", [memoryview(b"opaque"), threading.Lock()], ids=["memoryview", "lock"])
async def test_opaque_input_metadata_reaches_processors_without_a_copy(opaque: Any) -> None:
    storage = ChunkedStorage([b"a" * 4])
    seen: List[Any] = []

    class SeeingProcessor:
        name = "seeing"
        supportedMimeTypes = ["*/*"]

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            seen.append(input.metadata["opaque"] if input.metadata else None)
            input.metadata["added"] = True  # type: ignore[index]
            return ProcessorResult(success=True, artifacts=[])

    service = _service(storage, [SeeingProcessor(), DecodingProcessor(), SeeingProcessor()])
    job_input = _input(4)
    job_input.metadata = {"opaque": opaque}

    result = await service.run_processing(job_input, _ctx())

    assert result["errors"] == [] and result["artifactsCreated"] == 1
    assert storage.put_calls == [f"{SOURCE_KEY}.decoder"]
    assert seen == [opaque, opaque] and all(item is opaque for item in seen)
    assert job_input.metadata == {"opaque": opaque}


class _Text(str):
    pass


class _Number(int):
    pass


@pytest.mark.asyncio
async def test_plain_nested_metadata_is_published_as_returned() -> None:
    storage = ChunkedStorage([b"a" * 4])
    metadata = {"size": {"w": 3, "h": 4.5}, "ops": ["resize", _Text("crop")], "pair": (1, _Number(2)), "on": True, "none": None}
    returned = SimpleNamespace(success=True, artifacts=[_metadata_artifact("plain", metadata)], error=None)
    service = _service(storage, [CatchingProcessor("plain", returned)])

    result = await service.run_processing(_input(4), _ctx())

    assert result["errors"] == [] and result["artifactsCreated"] == 1
    [row] = service.db.rows["fileArtifacts"]
    assert row["metadata"] == {"size": {"w": 3, "h": 4.5}, "ops": ["resize", "crop"], "pair": [1, 2], "on": True, "none": None}
    assert type(row["metadata"]["ops"][1]) is str and type(row["metadata"]["pair"][1]) is int


class TamperingProcessor:
    """Runs after another processor and changes that processor's metadata and
    its own input, as a misbehaving processor could."""

    name = "tampering"
    supportedMimeTypes = ["*/*"]

    def __init__(self, earlier_metadata: Dict[str, Any]) -> None:
        self.earlier_metadata = earlier_metadata

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        self.earlier_metadata["nested"]["page"] = 999
        self.earlier_metadata["nested"]["ops"].append("injected")
        input.fileId = "file_other"
        input.versionId = "ver_other"
        input.storageKey = "tenant-b/other-source.bin"
        await get_data()
        return ProcessorResult(success=True, artifacts=[])


@pytest.mark.asyncio
async def test_a_later_processor_cannot_change_what_an_earlier_one_publishes() -> None:
    storage = ChunkedStorage([b"a" * 4])
    opened: List[str] = []
    original_open = storage.open_download_stream

    async def recording_open(key: str, target: Optional[str] = None) -> Any:
        opened.append(key)
        return await original_open(key, target)

    storage.open_download_stream = recording_open  # type: ignore[method-assign]
    metadata: Dict[str, Any] = {"nested": {"page": 1, "ops": ["resize"]}}
    returned = SimpleNamespace(success=True, artifacts=[_metadata_artifact("earlier", metadata)], error=None)
    service = _service(storage, [CatchingProcessor("earlier", returned), TamperingProcessor(metadata)])

    result = await service.run_processing(_input(4), _ctx())

    assert result["errors"] == [] and result["artifactsCreated"] == 1
    [row] = service.db.rows["fileArtifacts"]
    assert (row["fileId"], row["versionId"]) == ("file_1", "ver_1")
    assert row["metadata"] == {"nested": {"page": 1, "ops": ["resize"]}}
    assert opened == [SOURCE_KEY]
    assert [(e.type, e.fileId, e.versionId) for e in service.seen_events] == [("processing.completed", "file_1", "ver_1")]


# --- Source read lifetime ---------------------------------------------------


class YieldingStorage(ChunkedStorage):
    """Serves each chunk after a yield to the event loop, as a network stream would."""

    async def open_download_stream(self, key: str, target: Optional[str] = None) -> Any:
        self.opens += 1
        storage = self

        async def stream() -> Any:
            try:
                for chunk in storage.chunks:
                    await asyncio.sleep(0)
                    storage.chunks_served += 1
                    yield chunk
            finally:
                storage.closed = True

        return stream()


class DetachedReader:
    """Starts a source read it does not await, keeps the reader, and returns an artifact."""

    name = "detached"
    supportedMimeTypes = ["*/*"]

    def __init__(self) -> None:
        self.kept: Any = None
        self.reads: List[Any] = []

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        self.kept = get_data
        self.reads.append(asyncio.ensure_future(get_data()))
        await asyncio.sleep(0)
        return ProcessorResult(
            success=True,
            artifacts=[
                ProcessorOutputArtifact(
                    kind="detached-out",
                    data=b"out",
                    mimeType="application/octet-stream",
                    storageKey=f"{input.storageKey}.detached",
                )
            ],
        )


class KeepingReader(DetachedReader):
    """Keeps its reader without ever calling it."""

    name = "keeper"

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        self.kept = get_data
        return ProcessorResult(success=True, artifacts=[])


async def _settle_detached(reader: DetachedReader) -> List[Any]:
    # A read the job found over the limit may still be closing its stream
    # when the job settles (a refused source decides the job at once); it
    # finishes on its own.
    await asyncio.wait_for(asyncio.gather(*reader.reads, return_exceptions=True), 5)
    return [read.exception() for read in reader.reads]


@pytest.mark.asyncio
@pytest.mark.parametrize("with_decoder_first", [False, True])
async def test_a_detached_over_limit_read_refuses_the_job_before_anything_is_published(with_decoder_first: bool) -> None:
    # Declared within the limit, actually over it, found only on the second chunk.
    storage = YieldingStorage([b"a" * 6, b"b" * 6])
    reader = DetachedReader()
    processors: List[Any] = [reader]
    if with_decoder_first:
        processors = [MetadataProcessor(), reader]
    service = _service(storage, processors, max_file_bytes=10)

    result = await service.run_processing(_input(10), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert result["retryable"] is False and result["errors"] == []
    assert result["rejections"] == ["detached: FILEFN_PROCESSING_INPUT_TOO_LARGE: processing input exceeds the bytes limit (over 10)"]
    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", "FILEFN_PROCESSING_INPUT_TOO_LARGE")]
    [error] = await _settle_detached(reader)
    assert isinstance(error, ProcessingLimitError)


@pytest.mark.asyncio
async def test_a_detached_over_limit_read_beside_a_decoder_publishes_neither() -> None:
    storage = YieldingStorage([b"a" * 6, b"b" * 6])
    reader = DetachedReader()
    decoder = DecodingProcessor()
    service = _service(storage, [reader, decoder], max_file_bytes=10)

    result = await service.run_processing(_input(10), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert decoder.decoded == []
    assert result["retryable"] is False and result["errors"] == []
    assert sorted(r.split(":")[0] for r in result["rejections"]) == ["decoder", "detached"]
    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", "FILEFN_PROCESSING_INPUT_TOO_LARGE")]
    assert [type(error) for error in await _settle_detached(reader)] == [ProcessingLimitError]


@pytest.mark.asyncio
async def test_the_job_waits_for_a_detached_in_limit_read_and_publishes() -> None:
    storage = YieldingStorage([b"a" * 4, b"b" * 4, b"c" * 2])
    reader = DetachedReader()
    service = _service(storage, [reader], max_file_bytes=10)

    result = await service.run_processing(_input(10), _ctx())

    assert result == {"artifactsCreated": 1, "errors": [], "rejections": [], "retryable": False}
    assert storage.put_calls == [f"{SOURCE_KEY}.detached"]
    assert storage.chunks_served == 3
    # The job waited for the in-limit read, so it was done when the job returned.
    assert all(read.done() for read in reader.reads)
    assert await _settle_detached(reader) == [None]
    assert reader.reads[0].result() == b"a" * 4 + b"b" * 4 + b"c" * 2
    assert [e.type for e in service.seen_events] == ["processing.completed"]


@pytest.mark.asyncio
@pytest.mark.parametrize("reader_class", [DetachedReader, KeepingReader])
async def test_a_reader_kept_past_the_job_neither_opens_storage_nor_returns_bytes(reader_class: Any) -> None:
    storage = YieldingStorage([b"a" * 4])
    reader = reader_class()
    service = _service(storage, [reader], max_file_bytes=10)

    result = await service.run_processing(_input(4), _ctx())
    assert result["retryable"] is False and result["rejections"] == []
    opens = storage.opens

    with pytest.raises(RuntimeError, match="job has ended") as raised:
        await reader.kept()

    assert not isinstance(raised.value, ProcessingLimitError)
    assert storage.opens == opens


# --- Failure text never decides a refused job ---------------------------------


class UnrenderableError(Exception):
    """A processor's exception whose text cannot be rendered."""

    def __str__(self) -> str:
        raise RuntimeError("this exception cannot be rendered")


class SwallowThenRaise:
    """Reads the source, swallows its refusal, then raises something unrenderable."""

    name = "swallower"
    supportedMimeTypes = ["*/*"]

    def __init__(self, shape: str) -> None:
        self.shape = shape

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        try:
            await get_data()
        except ProcessingLimitError:
            pass
        if self.shape == "group":
            raise ExceptionGroup("several", [UnrenderableError(), ValueError("other")])
        if self.shape == "task-group":

            async def fail() -> None:
                raise UnrenderableError()

            async with asyncio.TaskGroup() as group:
                group.create_task(fail())
        raise UnrenderableError()


class RaisingProcessor:
    """Fails without reading, with a given exception."""

    supportedMimeTypes = ["*/*"]

    def __init__(self, name: str, error: BaseException) -> None:
        self.name = name
        self.error = error

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        raise self.error


@pytest.mark.asyncio
@pytest.mark.parametrize("shape", ["plain", "group", "task-group"])
async def test_a_swallowed_refusal_followed_by_an_unrenderable_failure_is_still_terminal(shape: str) -> None:
    storage = ChunkedStorage([b"a" * 11])
    service = _service(storage, [SwallowThenRaise(shape), MetadataProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(10), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert result["rejections"] == ["swallower: FILEFN_PROCESSING_INPUT_TOO_LARGE: processing input exceeds the bytes limit (over 10)"]
    assert "swallower: UnrenderableError" in result["errors"]


@pytest.mark.asyncio
async def test_an_unrenderable_failure_after_another_processors_refusal_is_still_terminal() -> None:
    storage = ChunkedStorage([b"a" * 11])
    decoder = DecodingProcessor()
    service = _service(storage, [decoder, RaisingProcessor("broken", UnrenderableError())], max_file_bytes=10)

    result = await service.run_processing(_input(10), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert decoder.decoded == []
    assert result["errors"] == ["broken: UnrenderableError"]


@pytest.mark.asyncio
async def test_a_queued_refused_job_with_an_unrenderable_failure_emits_only_the_limit_failure() -> None:
    storage = ChunkedStorage([b"a" * 11])
    service = _service(storage, [SwallowThenRaise("plain")], max_file_bytes=10)

    await service._safe_run_processing(_input(10), _ctx())

    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


@pytest.mark.asyncio
async def test_an_unrenderable_failure_without_a_refusal_is_listed_by_its_type_and_retryable() -> None:
    storage = ChunkedStorage([b"a" * 4])
    long_text = "x" * 5000
    service = _service(
        storage,
        [RaisingProcessor("broken", UnrenderableError()), RaisingProcessor("verbose", ValueError(long_text)), MetadataProcessor()],
        max_file_bytes=10,
    )

    result = await service.run_processing(_input(4), _ctx())

    assert result["errors"][0] == "broken: UnrenderableError"
    # Failure text is cut to a bounded length.
    assert result["errors"][1] == "verbose: " + "x" * 1024 + "..."
    assert result["rejections"] == [] and result["retryable"] is True
    assert storage.put_calls == [f"{SOURCE_KEY}.metadata"]
    assert [e.type for e in service.seen_events] == ["processing.completed"]


class UnrenderablePutStorage(ChunkedStorage):
    async def put_object(self, key: str, data: Any, metadata: Any = None, target: Any = None) -> Dict[str, Any]:
        raise UnrenderableError()


@pytest.mark.asyncio
async def test_an_unrenderable_publication_failure_is_listed_and_retryable() -> None:
    storage = UnrenderablePutStorage([b"a" * 4])
    service = _service(storage, [MetadataProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(4), _ctx())

    assert result == {"artifactsCreated": 0, "errors": ["metadata: UnrenderableError"], "rejections": [], "retryable": True}


# --- Refusals recorded after a processor returned ------------------------------


class LatePixelGuard:
    """Leaves a task that reads the in-limit source, then finds the image over
    the pixel ceiling and swallows the refusal, after the processor returned."""

    name = "late"
    supportedMimeTypes = ["*/*"]

    def __init__(self) -> None:
        self.task: Any = None

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        async def child() -> None:
            await get_data()
            try:
                ensure_pixels_within((20_000, 20_000))
            except ProcessingLimitError:
                pass

        self.task = asyncio.ensure_future(child())
        await asyncio.sleep(0)
        return ProcessorResult(
            success=True,
            artifacts=[
                ProcessorOutputArtifact(
                    kind="late-out", data=b"out", mimeType="application/octet-stream", storageKey=f"{input.storageKey}.late"
                )
            ],
        )


@pytest.mark.asyncio
async def test_a_refusal_recorded_by_detached_work_after_its_read_refuses_the_job() -> None:
    storage = YieldingStorage([b"a" * 4, b"b" * 4])
    guard = LatePixelGuard()
    service = _service(storage, [guard, MetadataProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(8), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert guard.task.done()
    assert result["errors"] == []
    assert result["rejections"] == ["late: FILEFN_PROCESSING_INPUT_TOO_LARGE: processing input exceeds the pixels limit (400000000 > 100000000)"]


class StallingThenOverLimitStorage(ChunkedStorage):
    """The first download never yields a chunk; every later one is over the limit."""

    def __init__(self, chunks: List[bytes]) -> None:
        super().__init__(chunks)
        self.never = asyncio.Event()

    async def open_download_stream(self, key: str, target: Optional[str] = None) -> Any:
        self.opens += 1
        if self.opens == 1:
            never = self.never

            async def stalled() -> Any:
                await never.wait()
                yield b""

            return stalled()
        return await super().open_download_stream(key, target)


@pytest.mark.asyncio
async def test_a_refused_source_settles_the_job_while_another_read_is_stalled() -> None:
    storage = StallingThenOverLimitStorage([b"a" * 11])
    stalled = DetachedReader()
    service = _service(storage, [stalled, MetadataProcessor(), DecodingProcessor()], max_file_bytes=10)

    try:
        result = await asyncio.wait_for(service.run_processing(_input(10), _ctx()), 5)

        _assert_refused_job_published_nothing(storage, service, result)
        assert result["rejections"] == ["decoder: FILEFN_PROCESSING_INPUT_TOO_LARGE: processing input exceeds the bytes limit (over 10)"]
        # The stalled read was never cancelled by the job.
        assert not stalled.reads[0].done()
    finally:
        for read in stalled.reads:
            read.cancel()
        await asyncio.gather(*stalled.reads, return_exceptions=True)


class StallingStorage(ChunkedStorage):
    """The download never yields a chunk."""

    def __init__(self) -> None:
        super().__init__([])
        self.never = asyncio.Event()

    async def open_download_stream(self, key: str, target: Optional[str] = None) -> Any:
        self.opens += 1
        never = self.never

        async def stalled() -> Any:
            await never.wait()
            yield b""

        return stalled()


class StallingCount(int):
    """A pixel count whose own rendering stalls until it is released."""

    released = threading.Event()

    def __format__(self, spec: str) -> str:
        StallingCount.released.wait(5)
        return "rendered by its type"

    def __str__(self) -> str:
        return self.__format__("")

    def __repr__(self) -> str:
        return self.__format__("")


class PixelRefuser:
    """Refuses the image over the pixel ceiling, in its call or in work it
    leaves running (on the loop or in a worker thread) after it returned.
    "late-thread-stalling-count" refuses it with counts whose type renders
    them by stalling (FILE-105)."""

    name = "pixels"
    supportedMimeTypes = ["*/*"]

    def __init__(self, when: str) -> None:
        self.when = when
        self.task: Any = None

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        if self.when == "in-call":
            ensure_pixels_within((20_000, 20_000))

        def check() -> None:
            try:
                if self.when == "late-thread-stalling-count":
                    raise ProcessingLimitError("pixels", StallingCount(MAX_INPUT_PIXELS), StallingCount(400_000_000))
                ensure_pixels_within((20_000, 20_000))
            except ProcessingLimitError:
                pass

        async def child() -> None:
            await asyncio.sleep(0.01)
            if self.when.startswith("late-thread"):
                await asyncio.to_thread(check)
            else:
                check()

        self.task = asyncio.ensure_future(child())
        return ProcessorResult(
            success=True,
            artifacts=[
                ProcessorOutputArtifact(
                    kind="pixels-out", data=b"out", mimeType="application/octet-stream", storageKey=f"{input.storageKey}.pixels"
                )
            ],
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "when, refuser_first",
    [("in-call", True), ("in-call", False), ("late", False), ("late-thread", False), ("late-thread-stalling-count", False)],
)
async def test_a_known_refusal_settles_the_job_while_a_detached_read_is_stalled(
    when: str, refuser_first: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    storage = StallingStorage()
    stalled = DetachedReader()
    refuser = PixelRefuser(when)
    processors: List[Any] = [refuser, stalled] if refuser_first else [stalled, refuser]
    service = _service(storage, processors + [MetadataProcessor()], max_file_bytes=10)
    # FILE-105: a refusal recorded in a worker thread wakes the job at once, so
    # the job may render it before that thread runs again. The thread is held
    # right after it records until the job returned, on every run. It is marked
    # before it records, since recording may let the job finish first.
    held = threading.Event()
    released = threading.Event()
    StallingCount.released.clear()
    if when.startswith("late-thread"):
        record = RefusalRecorder.record

        def record_then_hold(recorder: RefusalRecorder, refusal: ProcessingLimitError) -> None:
            in_worker = threading.current_thread() is not threading.main_thread()
            if in_worker:
                held.set()
            record(recorder, refusal)
            if in_worker:
                released.wait(5)

        monkeypatch.setattr(RefusalRecorder, "record", record_then_hold)

    try:
        result = await asyncio.wait_for(service.run_processing(_input(10), _ctx()), 5)

        _assert_refused_job_published_nothing(storage, service, result)
        assert result["errors"] == []
        assert result["rejections"] == ["pixels: FILEFN_PROCESSING_INPUT_TOO_LARGE: processing input exceeds the pixels limit (400000000 > 100000000)"]
        assert held.is_set() is when.startswith("late-thread")
        # The stalled read was never cancelled by the job.
        assert not stalled.reads[0].done()
    finally:
        released.set()
        StallingCount.released.set()
        for read in stalled.reads:
            read.cancel()
        await asyncio.gather(*stalled.reads, return_exceptions=True)
        if refuser.task is not None:
            await refuser.task


# --- Returned error text is copied while the result is read ------------------------


class HostileText(str):
    """A str subclass whose text survives str() and whose comparison and
    formatting raise."""

    def __str__(self) -> str:
        return self

    def __eq__(self, other: object) -> bool:
        raise RuntimeError("compared")

    def __ne__(self, other: object) -> bool:
        raise RuntimeError("compared")

    __hash__ = str.__hash__

    def __format__(self, spec: str) -> str:
        raise RuntimeError("formatted")


class HostileErrorProcessor:
    """Fails with an error replaced, after the result was built, by a HostileText."""

    name = "returner"
    supportedMimeTypes = ["*/*"]

    def __init__(self, text: str) -> None:
        self.text = text

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        result = ProcessorResult(success=False, artifacts=[], error="plain")
        result.error = HostileText(self.text)
        return result


@pytest.mark.asyncio
async def test_a_returned_error_str_subclass_after_a_refusal_keeps_the_job_terminal() -> None:
    storage = ChunkedStorage([b"a" * 11])
    decoder = DecodingProcessor()
    service = _service(storage, [decoder, HostileErrorProcessor("hostile failure")], max_file_bytes=10)

    result = await service.run_processing(_input(10), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert decoder.decoded == []
    assert result["rejections"] == ["decoder: FILEFN_PROCESSING_INPUT_TOO_LARGE: processing input exceeds the bytes limit (over 10)"]
    assert result["errors"] == ["returner: hostile failure"]
    assert all(type(text) is str for text in result["errors"])


@pytest.mark.asyncio
async def test_a_queued_refused_job_with_a_returned_error_str_subclass_emits_only_the_limit_failure() -> None:
    storage = ChunkedStorage([b"a" * 11])
    service = _service(storage, [DecodingProcessor(), HostileErrorProcessor("hostile failure")], max_file_bytes=10)

    await service._safe_run_processing(_input(10), _ctx())

    assert [(e.type, e.error) for e in service.seen_events] == [("processing.failed", INPUT_TOO_LARGE_ERROR)]


@pytest.mark.asyncio
async def test_a_returned_error_str_subclass_without_a_refusal_is_listed_and_retryable() -> None:
    storage = ChunkedStorage([b"a" * 4])
    service = _service(
        storage, [HostileErrorProcessor("hostile failure"), HostileErrorProcessor("y" * 5000), MetadataProcessor()], max_file_bytes=10
    )

    result = await service.run_processing(_input(4), _ctx())

    assert result == {
        "artifactsCreated": 1,
        "errors": ["returner: hostile failure", "returner: " + "y" * 1024 + "..."],
        "rejections": [],
        "retryable": True,
    }
    assert storage.put_calls == [f"{SOURCE_KEY}.metadata"]
    assert [e.type for e in service.seen_events] == ["processing.completed"]


@pytest.mark.asyncio
async def test_a_returned_error_str_subclass_equal_to_the_limit_code_is_a_refusal() -> None:
    storage = ChunkedStorage([b"a" * 4])
    service = _service(storage, [HostileErrorProcessor(INPUT_TOO_LARGE_ERROR), MetadataProcessor()], max_file_bytes=10)

    result = await service.run_processing(_input(4), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert result["rejections"] == [f"returner: {INPUT_TOO_LARGE_ERROR}"]
    assert result["errors"] == [] and result["retryable"] is False


# --- Signed PDF integers (ISO 32000-1 7.3.3) -------------------------------------


def _signed_tree(pages: int) -> List[Any]:
    kids = b" ".join(b"+%d +0 R" % (10 + index) for index in range(pages))
    return [
        (1, b"<< /Type /Catalog /Pages +2 0 R >>"),
        (2, b"<< /Type /Pages /Count +%d /Kids [ %s ] >>" % (pages, kids)),
    ] + [(10 + index, b"<< /Type /Page /Parent +2 +0 R >>") for index in range(pages)]


def _signed_classic_pdf(objects: List[Any]) -> bytes:
    """A classic PDF that writes every integer it can with a "+" sign: object
    headers, the subsection header, the trailer and startxref."""
    out = b"%PDF-1.4\n"
    offsets: Dict[int, int] = {}
    for number, body in objects:
        offsets[number] = len(out)
        out += b"+%d +0 obj\n%s\nendobj\n" % (number, body)
    size = max(offsets) + 1
    rows = [b"0000000000 65535 f \n"] + [
        b"%010d 00000 n \n" % offsets[number] if number in offsets else b"0000000000 00000 f \n" for number in range(1, size)
    ]
    table = b"xref\n+0 +%d\n" % size + b"".join(rows)
    return out + table + b"trailer\n<< /Size +%d /Root +1 0 R >>\nstartxref\n+%d\n%%%%EOF\n" % (size, len(out))


def _signed_object_stream_pdf(pages: int) -> bytes:
    """Catalog, page tree and pages held in an object stream whose header pairs,
    /N, /First and /Length, and the cross-reference stream's /Size, are signed."""
    unsigned = _object_stream_pdf(pages, pages)
    kids = b" ".join(b"+%d 0 R" % (3 + index) for index in range(pages))
    objects = [
        (1, b"<< /Type /Catalog /Pages +2 0 R >>"),
        (2, b"<< /Type /Pages /Count +%d /Kids [ %s ] >>" % (pages, kids)),
    ] + [(3 + index, b"<< /Type /Page /Parent 2 0 R >>") for index in range(pages)]
    header = b""
    body = b""
    for number, text in objects:
        header += b"+%d +%d " % (number, len(body))
        body += text + b"\n"
    content = header + body
    payload = zlib.compress(content)
    entries: Dict[int, Any] = {number: (2, 10_000, index) for index, (number, _) in enumerate(objects)}
    out = b"%PDF-1.5\n"
    entries[10_000] = (1, len(out), 0)
    out += (
        b"+10000 +0 obj\n<< /Type /ObjStm /N +%d /First +%d /Filter /FlateDecode /Length +%d >>\nstream\n"
        % (len(objects), len(header), len(payload))
        + payload
        + b"\nendstream\nendobj\n"
    )
    xref_number = 10_001
    entries[xref_number] = (1, len(out), 0)
    rows = b"".join(struct.pack(">BII", *entries.get(number, (0, 0, 0))) for number in range(xref_number + 1))
    data = zlib.compress(rows)
    xref_at = len(out)
    signed = (
        out
        + b"+%d 0 obj\n<< /Type /XRef /Size +%d /W [ +1 +4 +4 ] /Root +1 0 R /Filter /FlateDecode /Length +%d >>\nstream\n"
        % (xref_number, xref_number + 1, len(data))
        + data
        + b"\nendstream\nendobj\nstartxref\n+%d\n%%%%EOF\n" % xref_at
    )
    assert count_pdf_pages(unsigned) == pages
    return signed


def test_signed_integers_count_like_their_unsigned_equivalents() -> None:
    for pages in (1, 3):
        assert count_pdf_pages(_classic_pdf(_tree(pages))) == pages
        assert count_pdf_pages(_signed_classic_pdf(_signed_tree(pages))) == pages
        assert count_pdf_pages(_signed_object_stream_pdf(pages)) == pages


@pytest.mark.parametrize(
    "replace",
    [
        # A negative page count, object or generation number in a reference,
        # object header or startxref offset is no structure the counter reads.
        (b"/Count +2", b"/Count -2"),
        (b"+10 +0 R", b"-10 +0 R"),
        (b"+11 +0 R", b"+11 -1 R"),
        (b"+1 +0 obj", b"-1 +0 obj"),
        (b"startxref\n+", b"startxref\n-"),
    ],
)
def test_negative_integers_where_a_field_forbids_them_are_indeterminate(replace: Any) -> None:
    document = _signed_classic_pdf(_signed_tree(2))
    old, new = replace
    assert old in document
    # Same length, so every offset stays where the table puts it.
    assert len(old) == len(new)
    assert count_pdf_pages(document.replace(old, new, 1)) is None


@pytest.mark.parametrize("field", [b"/Length", b"/First", b"/Size"])
def test_a_negative_object_stream_or_cross_reference_stream_field_is_indeterminate(field: bytes) -> None:
    document = _signed_object_stream_pdf(2)
    assert field + b" +" in document
    assert count_pdf_pages(document.replace(field + b" +", field + b" -", 1)) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("build", [_signed_classic_pdf, None], ids=["classic", "object-stream"])
async def test_a_signed_pdf_at_the_page_ceiling_is_rasterized_and_one_over_is_terminal(
    build: Any, render_spy: List[Any]
) -> None:
    def document(pages: int) -> bytes:
        return build(_signed_tree(pages)) if build else _signed_object_stream_pdf(pages)

    at_ceiling = await _pdf_preview(document(100))
    assert at_ceiling.success is True
    assert render_spy == ["small", "medium", "large"]

    render_spy.clear()
    storage, service, result = await _service_pdf_job(document(101))
    _assert_terminal_pdf_refusal(storage, service, result)
    assert render_spy == []


# --- PR round 1: encrypted object streams reach the registered PDF opener -------

# Made with pikepdf 10.18.3 (qpdf 12.4.2): blank 72x72 pages saved with
# object_stream_mode=generate, and for the encrypted ones AES-128 (R=4) with an
# empty user password and a test owner password that forbids extraction and
# editing. Their page trees sit in encrypted object streams the preflight cannot
# inflate; the unencrypted control holds the same tree in a plain one. The
# encrypted fixtures' /O and /U password checks were then overwritten with
# zeros of the same length, so they hold no password-derived values, and the
# empty user password no longer opens them. _empty_password_fixture writes,
# at run time, the /U entry the empty password gives for their zero /O, /P
# and /ID; nothing here decrypts them.
_PDF_FIXTURES = Path(__file__).parent / "fixtures" / "pdf"
_FIXTURE_ID = bytes.fromhex("31415926535897932384626433832795")


def _pdf_fixture(name: str) -> bytes:
    return (_PDF_FIXTURES / name).read_bytes()


def _test_rc4(key: bytes, data: bytes) -> bytes:
    box, j, out = list(range(256)), 0, bytearray()
    for i in range(256):
        j = (j + box[i] + key[i % len(key)]) % 256
        box[i], box[j] = box[j], box[i]
    i = j = 0
    for byte in data:
        i = (i + 1) % 256
        j = (j + box[i]) % 256
        box[i], box[j] = box[j], box[i]
        out.append(byte ^ box[(box[i] + box[j]) % 256])
    return bytes(out)


def _user_entry(owner: bytes, permissions: int, first_id: bytes, typed: bytes = b"") -> bytes:
    # A 128-bit revision 3 or 4 handler's /U for the user password `typed`
    # (ISO 32000-1 Algorithms 2 and 5).
    key = hashlib.md5((typed + _STANDARD_PADDING)[:32] + owner + struct.pack("<i", permissions) + first_id).digest()
    for _ in range(50):
        key = hashlib.md5(key).digest()
    check = _test_rc4(key, hashlib.md5(_STANDARD_PADDING + first_id).digest())
    for step in range(1, 20):
        check = _test_rc4(bytes(byte ^ step for byte in key), check)
    return check + bytes(16)


def _empty_password_fixture(name: str) -> bytes:
    zero = b"/U <" + b"0" * 64 + b">"
    entry = b"/U <" + _user_entry(bytes(32), -1052, _FIXTURE_ID).hex().encode() + b">"
    return _pdf_fixture(name).replace(zero, entry, 1)


def test_encrypted_object_streams_leave_the_page_count_to_the_decoder() -> None:
    assert preflight_pdf_pages(_pdf_fixture("object-streams-2-pages.pdf")) == (2, False)
    assert preflight_pdf_pages(_empty_password_fixture("encrypted-object-streams-2-pages.pdf")) == (None, True)
    assert preflight_pdf_pages(_empty_password_fixture("encrypted-object-streams-101-pages.pdf")) == (None, True)
    assert count_pdf_pages(_empty_password_fixture("encrypted-object-streams-2-pages.pdf")) is None
    # A /U the empty user password does not give: only its owner can open it.
    assert preflight_pdf_pages(_pdf_fixture("encrypted-object-streams-2-pages.pdf")) == (None, False)
    # Without /Encrypt, a stream that cannot be decoded is plain indeterminate,
    # as is every other unresolved structure.
    assert preflight_pdf_pages(_object_stream_pdf(2, 2, b"/LZWDecode")) == (None, False)
    assert preflight_pdf_pages(_hybrid_conflict("decoy", "real")) == (None, False)
    assert preflight_pdf_pages(_unresolvable(_classic_pdf(_tree(1)))) == (None, False)


@pytest.mark.asyncio
async def test_a_permission_protected_pdf_with_encrypted_object_streams_is_rasterized(pdf_opener: Dict[str, Any]) -> None:
    control = await _pdf_preview(_pdf_fixture("object-streams-2-pages.pdf"))
    assert control.success is True and len(pdf_opener["loaded"]) == 3
    assert {artifact.metadata["renderMode"] for artifact in control.artifacts} == {"page-rasterized"}

    pdf_opener["n_frames"] = 2
    pdf_opener["loaded"].clear()
    storage, service, result = await _service_pdf_job(_empty_password_fixture("encrypted-object-streams-2-pages.pdf"))
    assert result["rejections"] == [] and result["errors"] == [] and len(pdf_opener["loaded"]) == 3
    assert {key.rsplit("-", 1)[-1] for key in storage.put_calls} == {"small.png", "medium.png", "large.png"}
    assert [e.type for e in service.seen_events] == ["processing.completed"]


@pytest.mark.asyncio
async def test_an_encrypted_pdf_its_decoder_counts_over_the_ceiling_is_terminal_before_any_page_loads(
    pdf_opener: Dict[str, Any],
) -> None:
    pdf_opener["n_frames"] = 101
    _assert_terminal_pdf_refusal(*await _service_pdf_job(_empty_password_fixture("encrypted-object-streams-101-pages.pdf")))
    assert len(pdf_opener["opened"]) == 1 and pdf_opener["loaded"] == []

    # The configured ceiling applies the same way.
    pdf_opener["n_frames"] = 2
    pdf_opener["opened"].clear()
    lower = await _pdf_preview(_empty_password_fixture("encrypted-object-streams-2-pages.pdf"), PdfPreviewConfig(maxPages=1))
    assert (lower.success, lower.error, lower.artifacts, pdf_opener["loaded"]) == (False, INPUT_TOO_LARGE_ERROR, [], [])


@pytest.mark.asyncio
async def test_an_encrypted_pdf_without_a_pdf_decoder_gets_a_placeholder() -> None:
    result = await _pdf_preview(_empty_password_fixture("encrypted-object-streams-2-pages.pdf"))
    assert result.success is True
    assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"placeholder"}


@pytest.mark.asyncio
async def test_a_page_count_too_long_to_render_is_still_a_terminal_refusal(pdf_opener: Dict[str, Any]) -> None:
    # 4,301 digits: over Python's default int-to-str limit.
    pdf_opener["n_frames"] = 10**4300
    _assert_terminal_pdf_refusal(*await _service_pdf_job(_empty_password_fixture("encrypted-object-streams-2-pages.pdf")))
    assert pdf_opener["loaded"] == []


def test_a_refusal_whose_count_cannot_be_rendered_is_still_recorded() -> None:
    seen: List[str] = []
    with recording_refusals(on_record=lambda: seen.append(str(holder[0].refusal))) as recorder:
        holder = [recorder]
        refusal = ProcessingLimitError("pages", 100, 10**5000)
        detailed = ProcessingLimitError("pages", 100, 101)
    assert recorder.refusal is refusal and refusal.actual == 10**5000
    # Whoever sees it as it is recorded reads the code in its text (its final
    # text: see test_processing_refusal_contract.py).
    assert seen == [f"{INPUT_TOO_LARGE_ERROR}: processing input exceeds the pages limit (over the limit)"]
    assert str(detailed) == f"{INPUT_TOO_LARGE_ERROR}: processing input exceeds the pages limit (101 > 100)"
    assert str(refusal) == f"{INPUT_TOO_LARGE_ERROR}: processing input exceeds the pages limit (over the limit)"


_DOCUMENT_ID = b"test-document-id"
_OWNER_ENTRY = b"test-owner-entry" * 2
_ENCRYPT = b"/Encrypt 900 0 R /ID [<%s> <%s>] " % (_DOCUMENT_ID.hex().encode(), _DOCUMENT_ID.hex().encode())


def _handler(fields: bytes = b"/V 2 /R 3 /Length 128", user: Optional[bytes] = None) -> bytes:
    """A /Standard handler the empty user password opens (unless `user` is given)."""
    user = _user_entry(_OWNER_ENTRY, -4, _DOCUMENT_ID) if user is None else user
    return b"<< /Filter /Standard %s /P -4 /O (%s) /U <%s> >>" % (fields, _OWNER_ENTRY, user.hex().encode())


_HANDLER = _handler()
_AES = b"/V 4 /R 4 /CF << /StdCF << /CFM /AESV2 /Length 16 >> >> /StmF /StdCF"


def _under_handler(
    encrypt_entry: bytes, filter_name: bytes, extra: bytes = b"", handler: bytes = _HANDLER, scramble: Any = None
) -> bytes:
    """A one-page tree in an object stream whose bytes look like ciphertext
    (or are changed by `scramble`), with `encrypt_entry` added to the
    cross-reference stream's dictionary."""
    objects = [
        (1, b"<< /Type /Catalog /Pages 2 0 R >>"),
        (2, b"<< /Type /Pages /Count 1 /Kids [ 3 0 R ] >>"),
        (3, b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>"),
    ]
    content, first, held = _held(objects)
    scrambled = scramble(content) if scramble else bytes(byte ^ 0x5A for byte in content)
    document = _xref_stream_pdf(objects=[(900, handler)], streams={10_000: (scrambled, first, held, filter_name, extra)})
    return document.replace(b"/Type /XRef ", b"/Type /XRef " + encrypt_entry, 1)


@pytest.mark.parametrize(
    ("encrypt_entry", "filter_name", "extra", "handler", "expected"),
    [
        # Flate or stored ciphertext under a security handler.
        (_ENCRYPT, b"", b"/Filter /FlateDecode ", _HANDLER, (None, True)),
        (_ENCRYPT, b"", b"", _HANDLER, (None, True)),
        # An unsupported filter is unresolved whatever the trailer says.
        (_ENCRYPT, b"/LZWDecode", b"", _HANDLER, (None, False)),
        # Readable bytes whose parameters or header are malformed are no ciphertext.
        (_ENCRYPT, b"/FlateDecode", b"/DecodeParms << /Predictor 15 /Columns 5 >> ", _HANDLER, (None, False)),
        (_ENCRYPT, b"", b"/DecodeParms << /Predictor 12 /Columns 5 >> ", _HANDLER, (None, False)),
        # No security handler: a scalar, a missing object, one without /Filter, or none at all.
        (b"/Encrypt true ", b"", b"/Filter /FlateDecode ", _HANDLER, (None, False)),
        (b"/Encrypt 950 0 R ", b"", b"/Filter /FlateDecode ", _HANDLER, (None, False)),
        (_ENCRYPT, b"", b"/Filter /FlateDecode ", b"<< /V 4 /R 4 >>", (None, False)),
        (b"", b"", b"/Filter /FlateDecode ", _HANDLER, (None, False)),
        # A handler the empty user password does not open, one not /Standard,
        # or a document without /ID.
        (_ENCRYPT, b"", b"/Filter /FlateDecode ", _handler(user=bytes(32)), (None, False)),
        (_ENCRYPT, b"", b"/Filter /FlateDecode ", _HANDLER.replace(b"/Standard", b"/NotStandard"), (None, False)),
        (_ENCRYPT.split(b"/ID")[0], b"", b"/Filter /FlateDecode ", _HANDLER, (None, False)),
        # Fields of the wrong type: a string for a name, a reference for an integer.
        (_ENCRYPT, b"", b"/Filter /FlateDecode ", _HANDLER.replace(b"/Standard", b"(Standard)"), (None, False)),
        (_ENCRYPT, b"", b"/Filter /FlateDecode ", _HANDLER.replace(b"/R 3", b"/R 3 0 R"), (None, False)),
        # A key named twice, or a reference whose generation is not the object's.
        (_ENCRYPT, b"", b"/Filter /FlateDecode ", _HANDLER[:-2] + b"/Filter null >>", (None, False)),
        (_ENCRYPT.replace(b"900 0 R", b"900 1 R"), b"", b"/Filter /FlateDecode ", _HANDLER, (None, False)),
    ],
    ids=[
        "flate", "stored", "lzw", "flate-bad-parms", "stored-parms", "scalar", "missing", "no-filter", "no-encrypt",
        "wrong-user-entry", "not-standard", "no-id", "string-filter", "reference-revision", "duplicate-key", "generation",
    ],
)
def test_only_an_unreadable_object_stream_under_a_security_handler_is_encrypted(
    encrypt_entry: bytes, filter_name: bytes, extra: bytes, handler: bytes, expected: Any
) -> None:
    plain = (lambda content: content) if b"Predictor" in extra else None
    assert preflight_pdf_pages(_under_handler(encrypt_entry, filter_name, extra, handler, plain)) == expected


def test_a_malformed_plain_header_under_a_security_handler_is_not_encrypted() -> None:
    # Only header bytes, but a sign where a space belongs: a malformed header.
    def widen(content: bytes) -> bytes:
        return content.replace(b" ", b"+", 1)

    assert preflight_pdf_pages(_under_handler(_ENCRYPT, b"", scramble=widen)) == (None, False)
    assert preflight_pdf_pages(_under_handler(_ENCRYPT, b"", scramble=lambda content: content)) == (1, False)


@pytest.mark.asyncio
async def test_a_forged_encrypt_entry_never_reaches_the_decoder(pdf_opener: Dict[str, Any]) -> None:
    for document in (
        _under_handler(b"/Encrypt true ", b"", b"/Filter /FlateDecode "),
        _under_handler(_ENCRYPT, b"/LZWDecode"),
    ):
        result = await _pdf_preview(document)
        assert result.success is True and pdf_opener["opened"] == []
        assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"placeholder"}

    # Stored ciphertext under a real handler is left to the opener.
    pdf_opener["n_frames"] = 101
    over = await _pdf_preview(_under_handler(_ENCRYPT, b""))
    assert (over.success, over.error, pdf_opener["loaded"]) == (False, INPUT_TOO_LARGE_ERROR, [])


# --- PR round 2: only a /Standard handler the empty user password opens -----


def _test_aes(key: bytes, data: bytes, iv: Optional[bytes] = None) -> bytes:
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    encryptor = Cipher(algorithms.AES(key), modes.CBC(bytes(16) if iv is None else iv)).encryptor()
    return encryptor.update(data) + encryptor.finalize()


def _hash_2b(typed: bytes, salt: bytes) -> bytes:
    # ISO 32000-2 Algorithm 2.B for a user password `typed`.
    key, rounds = hashlib.sha256(typed + salt).digest(), 0
    while True:
        block = _test_aes(key[:16], (typed + key) * 64, key[16:32])
        key = hashlib.new(("sha256", "sha384", "sha512")[int.from_bytes(block[:16], "big") % 3], block).digest()
        rounds += 1
        if rounds >= 64 and block[-1] <= rounds - 32:
            return key[:32]


def _r6_entries(typed: bytes = b"", permissions: int = -4, flag: bytes = b"T") -> bytes:
    """/U, /UE and /Perms of a revision 6 handler (ISO 32000-2 Algorithms 8
    and 10) whose file key is a readable test value."""
    file_key = b"test-file-key-for-revision-six!!"
    user = _hash_2b(typed, b"test-val") + b"test-val" + b"test-key"
    user_key = _test_aes(_hash_2b(typed, b"test-key"), file_key)
    perms = _test_aes(file_key, struct.pack("<i", permissions) + b"\xff" * 4 + flag + b"adbtest")
    return b"/U <%s> /UE <%s> /Perms <%s>" % (user.hex().encode(), user_key.hex().encode(), perms.hex().encode())


def _v5_handler(revision: int, entries: bytes) -> bytes:
    fields = b"/V 5 /R %d /CF << /StdCF << /CFM /AESV3 >> >> /StmF /StdCF" % revision
    return b"<< /Filter /Standard %s /P -4 /O (%s) /OE (%s) %s >>" % (fields, b"test-owner-entry" * 3, _OWNER_ENTRY, entries)


def _aes_document(handler: bytes, size: int = 64, extra: bytes = b"/Filter /FlateDecode ") -> bytes:
    # A page tree in an object stream of `size` bytes zlib rejects.
    return _under_handler(_ENCRYPT, b"", extra, handler, lambda content: b"\xff" * size)


def test_aes_ciphertext_is_an_iv_and_whole_blocks() -> None:
    assert preflight_pdf_pages(_aes_document(_handler(_AES), 64)) == (None, True)
    assert preflight_pdf_pages(_aes_document(_handler(_AES), 65)) == (None, False)
    assert preflight_pdf_pages(_aes_document(_handler(_AES), 16)) == (None, False)
    # Streams the handler does not encrypt, and a crypt method given as a string.
    assert preflight_pdf_pages(_aes_document(_handler(_AES.replace(b"/StmF /StdCF", b"/StmF /Identity")))) == (None, False)
    assert preflight_pdf_pages(_aes_document(_handler(_AES.replace(b"/CFM /AESV2", b"/CFM (AESV2)")))) == (None, False)
    # /Identity is reserved: a /CF entry of that name does not make it a cipher.
    assert preflight_pdf_pages(_aes_document(_handler(_AES.replace(b"/StdCF", b"/Identity")))) == (None, False)
    # RC4 ciphertext has the length of its plaintext.
    assert preflight_pdf_pages(_aes_document(_HANDLER, 65)) == (None, True)
    # Decode parameters are never encrypted: unsupported ones are no ciphertext.
    assert preflight_pdf_pages(_aes_document(_HANDLER, 64, b"/Filter /FlateDecode /DecodeParms << /Predictor 2 >> ")) == (None, False)
    assert preflight_pdf_pages(_aes_document(_HANDLER, 64, b"/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 5 >> ")) == (None, True)


def _r5_entries(typed: bytes = b"", permissions: int = -4) -> bytes:
    """/U, /UE and /Perms of a revision 5 handler (SHA-256 alone) whose file
    key is a readable test value."""
    file_key = b"test-file-key-for-revision-five!"
    user = hashlib.sha256(typed + b"test-val").digest() + b"test-val" + b"test-key"
    user_key = _test_aes(hashlib.sha256(typed + b"test-key").digest(), file_key)
    perms = _test_aes(file_key, struct.pack("<i", permissions) + b"\xff" * 4 + b"Tadbtest")
    return b"/U <%s> /UE <%s> /Perms <%s>" % (user.hex().encode(), user_key.hex().encode(), perms.hex().encode())


def test_a_revision_5_handler_is_checked_with_sha_256(monkeypatch: pytest.MonkeyPatch) -> None:
    def entries(user: bytes) -> bytes:
        return b"/U <%s> /UE (test-user-entry!test-user-entry!) /Perms (test-permissions)" % user.hex().encode()

    salt = b"test-val"
    unchecked = _aes_document(_v5_handler(5, entries(hashlib.sha256(salt).digest() + salt + b"test-key")))
    assert preflight_pdf_pages(_aes_document(_v5_handler(5, entries(bytes(32) + salt + b"test-key")))) == (None, False)
    if importlib.util.find_spec("cryptography") is not None:
        # With the extra, /UE must decrypt /Perms to this /P, as in revision 6.
        assert preflight_pdf_pages(_aes_document(_v5_handler(5, _r5_entries()))) == (None, True)
        assert preflight_pdf_pages(_aes_document(_v5_handler(5, _r5_entries(permissions=-8)))) == (None, False)
        assert preflight_pdf_pages(_aes_document(_v5_handler(5, _r5_entries(b"test-typed-text")))) == (None, False)
        assert preflight_pdf_pages(unchecked) == (None, False)
    # Without it, the standard library checks /U alone.
    monkeypatch.setitem(sys.modules, "cryptography.hazmat.primitives.ciphers", None)
    assert preflight_pdf_pages(unchecked) == (None, True)


def test_a_revision_6_handler_needs_the_cryptography_extra(monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("cryptography")
    opened = _aes_document(_v5_handler(6, _r6_entries()))
    assert preflight_pdf_pages(opened) == (None, True)
    # A real user password, a file key whose /Perms names other permissions,
    # or a malformed dictionary keeps the placeholder.
    assert preflight_pdf_pages(_aes_document(_v5_handler(6, _r6_entries(b"test-typed-text")))) == (None, False)
    assert preflight_pdf_pages(_aes_document(_v5_handler(6, _r6_entries(permissions=-8)))) == (None, False)
    # /Perms also records whether metadata is encrypted, and must agree.
    unencrypted_metadata = b" /EncryptMetadata false"
    assert preflight_pdf_pages(_aes_document(_v5_handler(6, _r6_entries() + unencrypted_metadata))) == (None, False)
    assert preflight_pdf_pages(_aes_document(_v5_handler(6, _r6_entries(flag=b"F") + unencrypted_metadata))) == (None, True)
    assert preflight_pdf_pages(_aes_document(_v5_handler(6, _r6_entries().split(b" /Perms")[0]))) == (None, False)
    assert preflight_pdf_pages(_aes_document(_v5_handler(6, _r6_entries().replace(b"/U <", b"/U <00", 1)))) == (None, False)
    monkeypatch.setitem(sys.modules, "cryptography.hazmat.primitives.ciphers", None)
    assert preflight_pdf_pages(opened) == (None, False)


@pytest.mark.asyncio
async def test_only_an_encrypted_pdf_the_empty_password_opens_reaches_the_decoder(
    pdf_opener: Dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    pytest.importorskip("cryptography")
    unopened = [
        _under_handler(_ENCRYPT, b"", b"/Filter /FlateDecode ", _HANDLER.replace(b"/Standard", b"/NotStandard")),
        _under_handler(_ENCRYPT, b"", b"/Filter /FlateDecode ", _handler(user=bytes(32))),
        _aes_document(_handler(_AES.replace(b"/StmF /StdCF", b"/StmF /Identity"))),
        _aes_document(_HANDLER, 64, b"/Filter /FlateDecode /DecodeParms << /Predictor 2 >> "),
        _aes_document(_v5_handler(6, _r6_entries(b"test-typed-text"))),
        _pdf_fixture("encrypted-object-streams-2-pages.pdf"),
    ]
    for document in unopened:
        result = await _pdf_preview(document)
        assert result.success is True and pdf_opener["opened"] == []
        assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"placeholder"}

    revision_6 = _aes_document(_v5_handler(6, _r6_entries()))
    rendered = await _pdf_preview(revision_6)
    assert rendered.success is True and len(pdf_opener["opened"]) == 3 and len(pdf_opener["loaded"]) == 3
    assert {artifact.metadata["renderMode"] for artifact in rendered.artifacts} == {"page-rasterized"}

    # The decoder's page count still decides, before any page loads.
    pdf_opener["n_frames"], pdf_opener["opened"], pdf_opener["loaded"] = 101, [], []
    _assert_terminal_pdf_refusal(*await _service_pdf_job(revision_6))
    assert len(pdf_opener["opened"]) == 1 and pdf_opener["loaded"] == []

    # Without the extra, the same document is never opened.
    monkeypatch.setitem(sys.modules, "cryptography.hazmat.primitives.ciphers", None)
    pdf_opener["opened"] = []
    placeholder = await _pdf_preview(revision_6)
    assert placeholder.success is True and pdf_opener["opened"] == []
    assert {artifact.metadata["renderMode"] for artifact in placeholder.artifacts} == {"placeholder"}


@pytest.mark.asyncio
async def test_an_encrypted_pdf_with_a_readable_page_tree_is_held_to_the_same_check(pdf_opener: Dict[str, Any]) -> None:
    def readable(handler: bytes, pages: int = 1) -> bytes:
        trailer = b"<< /Root 1 0 R " + _ENCRYPT.replace(b"900", b"9") + b">>"
        return _classic_pdf(_tree(pages) + [(9, handler)], trailer)

    assert preflight_pdf_pages(readable(_HANDLER), stop_after=100) == (1, False)
    # A comment between the handler object's header tokens is whitespace.
    commented = readable(_HANDLER).replace(b"9 0 obj", b"9 0 % a comment\nobj")
    at = commented.rindex(b"startxref\n") + len(b"startxref\n")
    moved = b"%d" % (int(commented[at:].split()[0]) + len(b" % a comment\n") - 1)
    commented = commented[:at] + moved + commented[commented.index(b"\n", at) :]
    assert preflight_pdf_pages(commented, stop_after=100) == (1, False)
    assert preflight_pdf_pages(readable(_handler(user=bytes(32))), stop_after=100) == (None, False)
    unopened = await _pdf_preview(readable(_handler(user=bytes(32))))
    assert unopened.success is True and pdf_opener["opened"] == []
    assert {artifact.metadata["renderMode"] for artifact in unopened.artifacts} == {"placeholder"}

    opened = await _pdf_preview(readable(_HANDLER))
    assert {artifact.metadata["renderMode"] for artifact in opened.artifacts} == {"page-rasterized"}

    # A count over the ceiling is refused before any open, whatever the handler.
    pdf_opener["opened"] = []
    _assert_terminal_pdf_refusal(*await _service_pdf_job(readable(_handler(user=bytes(32)), 101)))
    assert pdf_opener["opened"] == []


# --- PR round 3: the string filter is checked too ---------------------------


def _v4(streams: bytes, strings: bytes, filters: bytes = b"/StdCF << /CFM /AESV2 /Length 16 >>") -> bytes:
    return b"/V 4 /R 4 /CF << %s >> /StmF /%s /StrF /%s" % (filters, streams, strings)


_RC4_AND_AES = b"/StdCF << /CFM /V2 /Length 16 >> /StrCF << /CFM /AESV2 /Length 16 >>"


@pytest.mark.parametrize(
    ("fields", "expected"),
    [
        (_v4(b"StdCF", b"StdCF"), (None, True)),
        (_v4(b"StdCF", b"StrCF", _RC4_AND_AES), (None, True)),
        (_v4(b"StdCF", b"Identity"), (None, True)),
        (_AES, (None, True)),  # /StrF absent: /Identity
        # A string filter that is undefined, of the wrong type, or not a supported method.
        (_v4(b"StdCF", b"OtherCF"), (None, False)),
        (_AES + b" /StrF (StdCF)", (None, False)),
        (_v4(b"StdCF", b"StrCF", b"/StdCF << /CFM /AESV2 >> /StrCF << /CFM /None >>"), (None, False)),
        (_v4(b"StdCF", b"StrCF", b"/StdCF << /CFM /AESV2 >> /StrCF << /CFM /AESV3 >>"), (None, False)),
        (_v4(b"StdCF", b"StrCF", b"/StdCF << /CFM /AESV2 >> /StrCF (AESV2)"), (None, False)),
        # A key length of the wrong type, or one the method does not have.
        (_v4(b"StdCF", b"StrCF", b"/StdCF << /CFM /AESV2 >> /StrCF << /CFM /AESV2 /Length (16) >>"), (None, False)),
        (_v4(b"StdCF", b"StrCF", b"/StdCF << /CFM /AESV2 >> /StrCF << /CFM /AESV2 /Length 24 >>"), (None, False)),
        (_v4(b"StdCF", b"StdCF", b"/StdCF << /CFM /AESV2 /Length 128 >>"), (None, True)),
        # /AuthEvent is ignored for /StmF and /StrF (ISO 32000-1 Table 25).
        (_v4(b"StdCF", b"StdCF", b"/StdCF << /CFM /AESV2 /AuthEvent /DocOpen >>"), (None, True)),
        (_v4(b"StdCF", b"StrCF", b"/StdCF << /CFM /AESV2 >> /StrCF << /CFM /AESV2 /AuthEvent (DocOpen) >>"), (None, True)),
        (_v4(b"StdCF", b"StdCF", b"/StdCF << /CFM /AESV2 /AuthEvent /EFOpen >>"), (None, True)),
        # An indirect /Length is not followed: it cannot choose the key.
        (_v4(b"StdCF", b"StdCF", b"/StdCF << /CFM /AESV2 /Length 20 0 R >>"), (None, True)),
        # Still kept from the opener: an unknown method, or /CF redefining /Identity.
        (_v4(b"StdCF", b"StdCF", b"/StdCF << /CFM /TestUnknownMethod >>"), (None, False)),
        (_v4(b"StdCF", b"Identity", b"/StdCF << /CFM /AESV2 >> /Identity << /CFM /AESV2 >>"), (None, False)),
        # Only strings encrypted: the object stream holds no ciphertext.
        (_v4(b"Identity", b"StdCF"), (None, False)),
    ],
    ids=[
        "aes-both", "rc4-streams-aes-strings", "identity-strings", "no-strf", "undefined", "string-name",
        "none-method", "wrong-version", "malformed-entry", "length-type", "length-value", "length-bits",
        "auth-doc-open", "auth-string", "auth-ef-open", "length-indirect", "unknown-method", "identity-redefined",
        "strings-only",
    ],
)
def test_the_string_filter_must_be_supported_too(fields: bytes, expected: Any) -> None:
    assert preflight_pdf_pages(_aes_document(_handler(fields))) == expected


def _readable(handler: bytes, pages: int = 1) -> bytes:
    trailer = b"<< /Root 1 0 R " + _ENCRYPT.replace(b"900", b"9") + b">>"
    return _classic_pdf(_tree(pages) + [(9, handler)], trailer)


@pytest.mark.asyncio
async def test_a_readable_pdf_that_encrypts_only_strings_reaches_the_decoder(pdf_opener: Dict[str, Any]) -> None:
    for strings in (b"StdCF", b"StrCF"):
        pdf_opener["opened"], pdf_opener["loaded"] = [], []
        document = _readable(_handler(_v4(b"Identity", strings, _RC4_AND_AES)))
        assert preflight_pdf_pages(document, stop_after=100) == (1, False)
        rendered = await _pdf_preview(document)
        assert {artifact.metadata["renderMode"] for artifact in rendered.artifacts} == {"page-rasterized"}
        assert len(pdf_opener["opened"]) == 3

    # An undefined or unsupported string filter is never opened.
    for fields in (
        _v4(b"Identity", b"OtherCF"),
        _v4(b"Identity", b"StrCF", b"/StrCF << /CFM /None >>"),
        _v4(b"Identity", b"StrCF", b"/StrCF << /CFM /AESV2 /Length (16) >>"),
    ):
        pdf_opener["opened"] = []
        assert preflight_pdf_pages(_readable(_handler(fields)), stop_after=100) == (None, False)
        placeholder = await _pdf_preview(_readable(_handler(fields)))
        assert {artifact.metadata["renderMode"] for artifact in placeholder.artifacts} == {"placeholder"}
        assert pdf_opener["opened"] == []

    # Over the ceiling it is refused before any open.
    pdf_opener["opened"] = []
    _assert_terminal_pdf_refusal(*await _service_pdf_job(_readable(_handler(_v4(b"Identity", b"StdCF")), 101)))
    assert pdf_opener["opened"] == []


# --- PR round 3: the artifacts a job holds are bounded -----------------------


class SizedProcessor:
    """Returns `count` artifacts of `size` bytes each, without reading the source."""

    supportedMimeTypes = ["*/*"]

    def __init__(self, name: str, size: int, count: int = 1) -> None:
        self.name, self.size, self.count, self.calls = name, size, count, 0

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        self.calls += 1
        artifacts = [
            ProcessorOutputArtifact(
                kind=f"{self.name}-{index}",
                data=b"a" * self.size,
                mimeType="application/octet-stream",
                storageKey=f"{input.storageKey}.{self.name}-{index}",
            )
            for index in range(self.count)
        ]
        return ProcessorResult(success=True, artifacts=artifacts)


@pytest.mark.asyncio
async def test_a_job_whose_artifacts_reach_exactly_the_ceiling_publishes_them_all() -> None:
    storage = ChunkedStorage([b"source"])
    processors = [SizedProcessor("a", 4), SizedProcessor("b", 3, 2), SizedProcessor("c", 4)]
    service = _service(storage, processors, max_artifact_bytes=14)

    result = await service.run_processing(_input(6), _ctx())

    assert result == {"artifactsCreated": 4, "errors": [], "rejections": [], "retryable": False}
    assert len(storage.put_calls) == 4
    assert [event.type for event in service.seen_events] == ["processing.completed"]


@pytest.mark.asyncio
async def test_a_job_whose_artifacts_exceed_the_ceiling_publishes_nothing_and_is_terminal() -> None:
    storage = ChunkedStorage([b"source"])
    processors = [SizedProcessor("a", 4), SizedProcessor("b", 3, 2), SizedProcessor("c", 5), SizedProcessor("d", 1)]
    service = _service(storage, processors, max_artifact_bytes=14)

    result = await service.run_processing(_input(6), _ctx())

    _assert_refused_job_published_nothing(storage, service, result)
    assert result["rejections"] == [f"c: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the artifact bytes limit (15 > 14)"]
    assert result["errors"] == []
    # Every processor still runs, as after any other refusal.
    assert [processor.calls for processor in processors] == [1, 1, 1, 1]


@pytest.mark.asyncio
async def test_a_refused_job_holds_no_artifacts() -> None:
    # Over the ceiling, what was held is released, and nothing is held after
    # any refusal: the peak stays near one processor's output.
    mib = 1024 * 1024
    storage = ChunkedStorage([b"source"])
    processors = [SizedProcessor(f"p{index}", mib) for index in range(8)]
    service = _service(storage, processors, max_artifact_bytes=2 * mib)
    tracemalloc.start()
    try:
        result = await service.run_processing(_input(6), _ctx())
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    _assert_refused_job_published_nothing(storage, service, result)
    assert len(result["rejections"]) == 1 and peak < 5 * mib

    # A source refusal is not followed by an artifact refusal: nothing is held.
    storage = ChunkedStorage([b"a" * 4, b"b" * 8])
    service = _service(storage, [DecodingProcessor(), SizedProcessor("big", 64)], max_file_bytes=10, max_artifact_bytes=8)
    result = await service.run_processing(_input(10), _ctx())
    _assert_refused_job_published_nothing(storage, service, result)
    assert result["rejections"] == [f"decoder: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the bytes limit (over 10)"]


def test_the_artifact_ceiling_defaults_to_200_mib_and_rejects_invalid_values() -> None:
    from filefn.server import FileFnConfig, create_file_fn

    assert DEFAULT_MAX_ARTIFACT_BYTES == 200 * 1024 * 1024
    events = create_event_emitter()
    assert ProcessingServiceConfig(db=None, storage=None, events=events).max_artifact_bytes == DEFAULT_MAX_ARTIFACT_BYTES
    assert ProcessingConfig().max_artifact_bytes == DEFAULT_MAX_ARTIFACT_BYTES
    for invalid in (0, -1, True, "1024", 1.5, None):
        with pytest.raises(ValidationError):
            ProcessingServiceConfig(db=None, storage=None, events=events, max_artifact_bytes=invalid)
        with pytest.raises(ValidationError):
            ProcessingConfig(max_artifact_bytes=invalid)
    filefn = create_file_fn(
        FileFnConfig(db=FakeDB(), storage=ChunkedStorage([]), processing=ProcessingConfig(maxArtifactBytes=4096))
    )
    assert filefn.processing_service.max_artifact_bytes == 4096


class RawProcessor:
    """Returns artifacts built without validation, as a custom processor may."""

    supportedMimeTypes = ["*/*"]

    def __init__(self, name: str, *data: Any) -> None:
        self.name, self.data = name, data

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        artifacts = [
            ProcessorOutputArtifact.model_construct(
                kind=f"{self.name}-{index}", data=data, mimeType="application/octet-stream", storageKey=f"k-{index}"
            )
            for index, data in enumerate(self.data)
        ]
        return ProcessorResult.model_construct(success=True, artifacts=artifacts, error=None)


class LyingBytes(bytes):
    def __len__(self) -> int:
        return 1


@pytest.mark.asyncio
async def test_artifact_data_is_charged_before_it_is_validated_or_copied() -> None:
    # Over the ceiling at the first artifact: the malformed one after it is
    # never read, and the job is refused, not retried.
    for first in (bytearray(b"a" * 9), memoryview(b"a" * 9), LyingBytes(b"a" * 9), "a" * 9):
        storage = ChunkedStorage([b"source"])
        service = _service(storage, [SizedProcessor("a", 4), RawProcessor("raw", first, None)], max_artifact_bytes=12)
        result = await service.run_processing(_input(6), _ctx())
        _assert_refused_job_published_nothing(storage, service, result)
        assert result["rejections"] == [f"raw: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the artifact bytes limit (13 > 12)"]
        assert result["errors"] == []

    # Within the ceiling, data that validates is published.
    storage = ChunkedStorage([b"source"])
    service = _service(storage, [RawProcessor("raw", "a" * 6, b"b" * 6)], max_artifact_bytes=12)
    assert (await service.run_processing(_input(6), _ctx()))["artifactsCreated"] == 2


@pytest.mark.asyncio
async def test_refused_artifacts_are_released_before_the_next_processor_runs() -> None:
    mib = 1024 * 1024
    seen: List[int] = []

    class Measuring:
        name = "measuring"
        supportedMimeTypes = ["*/*"]

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            await asyncio.sleep(0)
            seen.append(tracemalloc.get_traced_memory()[0])
            return ProcessorResult(success=True, artifacts=[])

    for processors in (
        # Held, then over the ceiling; or over it at once, in one result.
        [SizedProcessor("held", 2 * mib), SizedProcessor("over", 2 * mib), Measuring()],
        [SizedProcessor("over", 2 * mib, 3), Measuring()],
    ):
        seen.clear()
        storage = ChunkedStorage([b"source"])
        service = _service(storage, processors, max_artifact_bytes=3 * mib)
        tracemalloc.start()
        try:
            result = await service.run_processing(_input(6), _ctx())
        finally:
            tracemalloc.stop()
        _assert_refused_job_published_nothing(storage, service, result)
        assert len(seen) == 1 and seen[0] < mib


@pytest.mark.asyncio
async def test_string_data_is_charged_at_its_encoded_size_before_it_is_encoded() -> None:
    storage = ChunkedStorage([b"source"])
    service = _service(storage, [RawProcessor("raw", "\U0001F600" * 4)], max_artifact_bytes=12)
    result = await service.run_processing(_input(6), _ctx())
    _assert_refused_job_published_nothing(storage, service, result)
    assert result["rejections"] == [f"raw: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the artifact bytes limit (16 > 12)"]

    mib = 1024 * 1024
    wide = "\U0001F600" * mib  # 4 MiB once encoded
    storage = ChunkedStorage([b"source"])
    service = _service(storage, [RawProcessor("raw", wide)], max_artifact_bytes=mib)
    tracemalloc.start()
    try:
        result = await service.run_processing(_input(6), _ctx())
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    _assert_refused_job_published_nothing(storage, service, result)
    assert peak < 2 * mib


class RefusingLaterProcessor(SizedProcessor):
    """Returns its artifact, and leaves work running that records a refusal."""

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        # A callback runs in a copy of this processor's context, as a task does.
        asyncio.get_running_loop().call_soon(ProcessingLimitError, "pixels", 1, 2)
        return await super().process(input, get_data)


class SlowSizedProcessor(SizedProcessor):
    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        await asyncio.sleep(0)
        return await super().process(input, get_data)


@pytest.mark.asyncio
async def test_a_refusal_recorded_after_its_processor_returned_stops_holding_artifacts() -> None:
    mib = 1024 * 1024
    seen: List[int] = []

    class Measuring:
        name = "measuring"
        supportedMimeTypes = ["*/*"]

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            seen.append(tracemalloc.get_traced_memory()[0])
            return ProcessorResult(success=True, artifacts=[])

    storage = ChunkedStorage([b"source"])
    processors = [RefusingLaterProcessor("refusing", 2 * mib), SlowSizedProcessor("sibling", 2 * mib), Measuring()]
    service = _service(storage, processors, max_artifact_bytes=3 * mib)
    tracemalloc.start()
    try:
        result = await service.run_processing(_input(6), _ctx())
    finally:
        tracemalloc.stop()
    _assert_refused_job_published_nothing(storage, service, result)
    # Only the refusal itself: the sibling's artifacts were neither held nor charged.
    assert result["rejections"] == [f"refusing: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the pixels limit (2 > 1)"]
    assert len(seen) == 1 and seen[0] < mib


class UnrenderableTraceback(Exception):
    def with_traceback(self, tb: Any) -> Any:
        raise RuntimeError("with_traceback is not called")


class FailingResult:
    @property
    def success(self) -> bool:
        raise UnrenderableTraceback("test-unreadable-result")


class FailingResultProcessor:
    name = "failing"
    supportedMimeTypes = ["*/*"]

    async def process(self, input: ProcessorInput, get_data: Any) -> Any:
        return FailingResult()


class MalformedLargeProcessor:
    """Returns data validation refuses (a memoryview) over a buffer it allocates."""

    name = "malformed"
    supportedMimeTypes = ["*/*"]

    def __init__(self, size: int) -> None:
        self.size = size

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        data = memoryview(bytearray(self.size))
        artifact = ProcessorOutputArtifact.model_construct(kind="k", data=data, mimeType="a/b", storageKey="k")
        return ProcessorResult.model_construct(success=True, artifacts=[artifact], error=None)


@pytest.mark.asyncio
async def test_a_malformed_result_is_detached_without_calling_its_exception_methods() -> None:
    mib = 1024 * 1024
    seen: List[int] = []

    class Measuring:
        name = "measuring"
        supportedMimeTypes = ["*/*"]

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            seen.append(tracemalloc.get_traced_memory()[0])
            return ProcessorResult(success=True, artifacts=[])

    # An unreadable result fails its processor alone.
    storage = ChunkedStorage([b"source"])
    service = _service(storage, [FailingResultProcessor(), SizedProcessor("a", 4)])
    result = await service.run_processing(_input(6), _ctx())
    assert result["errors"] == ["failing: test-unreadable-result"] and result["retryable"] is True
    assert result["artifactsCreated"] == 1

    # After a refusal it leaves the job refused, and a malformed result's data
    # (kept by its validation error) is released before the next processor runs.
    storage = ChunkedStorage([b"source"])
    processors = [
        SizedProcessor("over", 2 * mib),
        FailingResultProcessor(),
        MalformedLargeProcessor(6 * mib),
        Measuring(),
    ]
    service = _service(storage, processors, max_artifact_bytes=mib)
    tracemalloc.start()
    try:
        result = await service.run_processing(_input(6), _ctx())
    finally:
        tracemalloc.stop()
    _assert_refused_job_published_nothing(storage, service, result)
    assert len(result["errors"]) == 2 and len(seen) == 1 and seen[0] < mib


class SharedTextProcessor:
    """Returns four artifacts sharing one text it allocates."""

    name = "shared"
    supportedMimeTypes = ["*/*"]

    def __init__(self, size: int) -> None:
        self.size = size

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        text = "a" * self.size
        artifacts = [
            ProcessorOutputArtifact.model_construct(kind=f"k{i}", data=text, mimeType="a/b", storageKey=f"k{i}")
            for i in range(4)
        ]
        return ProcessorResult.model_construct(success=True, artifacts=artifacts, error=None)


class FailingSlowProcessor:
    name = "failing-slow"
    supportedMimeTypes = ["*/*"]

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        await asyncio.sleep(0)
        raise ConnectionError("test-transient-failure")


class GrowingMetadata(dict):  # type: ignore[type-arg]
    def __init__(self, data: bytearray, size: int) -> None:
        super().__init__(note="test")
        self.data, self.size = data, size

    def items(self) -> Any:
        self.data *= self.size  # grown in place, from one byte
        return super().items()


class GrowingProcessor:
    name = "growing"
    supportedMimeTypes = ["*/*"]

    def __init__(self, size: int) -> None:
        self.size = size

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        data = bytearray(1)
        artifact = ProcessorOutputArtifact.model_construct(
            kind="k", data=data, mimeType="a/b", storageKey="k", metadata=GrowingMetadata(data, self.size)
        )
        return ProcessorResult.model_construct(success=True, artifacts=[artifact], error=None)


@pytest.mark.asyncio
async def test_no_artifact_is_read_or_held_once_a_refusal_is_known() -> None:
    mib = 1024 * 1024
    seen: List[int] = []

    class Measuring:
        name = "measuring"
        supportedMimeTypes = ["*/*"]

        async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
            seen.append(tracemalloc.get_traced_memory()[0])
            return ProcessorResult(success=True, artifacts=[])

    # After a refusal, a result's artifacts are never encoded or copied.
    storage = ChunkedStorage([b"source"])
    service = _service(storage, [SizedProcessor("over", 2 * mib), SharedTextProcessor(2 * mib)], max_artifact_bytes=mib)
    tracemalloc.start()
    try:
        result = await service.run_processing(_input(6), _ctx())
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    _assert_refused_job_published_nothing(storage, service, result)
    assert len(result["rejections"]) == 1 and peak < 5 * mib

    # A refusal recorded while a failing sibling runs releases what was held
    # before the next processor starts; the sibling's failure stays listed.
    storage = ChunkedStorage([b"source"])
    processors = [RefusingLaterProcessor("refusing", 2 * mib), FailingSlowProcessor(), Measuring()]
    service = _service(storage, processors, max_artifact_bytes=3 * mib)
    tracemalloc.start()
    try:
        result = await service.run_processing(_input(6), _ctx())
    finally:
        tracemalloc.stop()
    _assert_refused_job_published_nothing(storage, service, result)
    assert result["errors"] == ["failing-slow: test-transient-failure"]
    assert len(seen) == 1 and seen[0] < mib


@pytest.mark.asyncio
async def test_artifact_data_is_measured_after_its_metadata_is_read() -> None:
    mib = 1024 * 1024
    storage = ChunkedStorage([b"source"])
    service = _service(storage, [GrowingProcessor(4 * mib)], max_artifact_bytes=1024)
    tracemalloc.start()
    try:
        result = await service.run_processing(_input(6), _ctx())
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    _assert_refused_job_published_nothing(storage, service, result)
    assert result["rejections"] == [
        f"growing: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the artifact bytes limit ({4 * mib} > 1024)"
    ]
    # The grown buffer is never copied.
    assert peak < 6 * mib


# --- PR round 4: crypt filters as the spec reads them, and a 32-bit /P -------


@pytest.mark.asyncio
async def test_a_crypt_filter_auth_event_or_indirect_length_does_not_keep_a_pdf_from_the_decoder(
    pdf_opener: Dict[str, Any]
) -> None:
    for filters in (
        b"/StdCF << /CFM /AESV2 /AuthEvent /EFOpen >>",
        b"/StdCF << /CFM /AESV2 /Length 20 0 R >>",
    ):
        handler = _handler(_v4(b"StdCF", b"StdCF", filters))
        # A readable tree is counted and opened; an object stream is left to the opener.
        assert preflight_pdf_pages(_readable(handler), stop_after=100) == (1, False)
        assert preflight_pdf_pages(_aes_document(handler), stop_after=100) == (None, True)
        pdf_opener["opened"], pdf_opener["loaded"] = [], []
        rendered = await _pdf_preview(_readable(handler))
        assert {artifact.metadata["renderMode"] for artifact in rendered.artifacts} == {"page-rasterized"}
        assert len(pdf_opener["opened"]) == 3

        # Over the ceiling, still refused before any page loads.
        pdf_opener["opened"], pdf_opener["loaded"] = [], []
        _assert_terminal_pdf_refusal(*await _service_pdf_job(_readable(handler, 101)))
        assert pdf_opener["opened"] == []
        pdf_opener["n_frames"] = 101
        _assert_terminal_pdf_refusal(*await _service_pdf_job(_aes_document(handler)))
        assert pdf_opener["loaded"] == []
        del pdf_opener["n_frames"]

    # An undefined string filter still gets the placeholder, never the opener.
    pdf_opener["opened"] = []
    placeholder = await _pdf_preview(_readable(_handler(_v4(b"StdCF", b"OtherCF"))))
    assert {artifact.metadata["renderMode"] for artifact in placeholder.artifacts} == {"placeholder"}
    assert pdf_opener["opened"] == []


# 2^32 plus the low word of the -4 the entries are built with.
_UNSIGNED_WIDE = (1 << 32) + (-4 & 0xFFFFFFFF)


@pytest.mark.asyncio
async def test_a_permissions_value_outside_32_bits_keeps_the_placeholder(pdf_opener: Dict[str, Any]) -> None:
    handlers = [_HANDLER, _handler(_AES)]
    if importlib.util.find_spec("cryptography") is not None:
        handlers.append(_v5_handler(6, _r6_entries()))
    for handler in handlers:
        assert preflight_pdf_pages(_aes_document(handler)) == (None, True)
        for wide in (_UNSIGNED_WIDE, -(1 << 32) - 4, 1 << 31, -(1 << 31) - 1):
            malformed = handler.replace(b"/P -4", b"/P %d" % wide)
            assert preflight_pdf_pages(_aes_document(malformed)) == (None, False)
            assert preflight_pdf_pages(_readable(malformed), stop_after=100) == (None, False)
        pdf_opener["opened"] = []
        result = await _pdf_preview(_aes_document(handler.replace(b"/P -4", b"/P %d" % _UNSIGNED_WIDE)))
        assert result.success is True and pdf_opener["opened"] == []
        assert {artifact.metadata["renderMode"] for artifact in result.artifacts} == {"placeholder"}
    # The bounds themselves are 32-bit values.
    for edge in (-(1 << 31), (1 << 31) - 1):
        built = _handler(user=_user_entry(_OWNER_ENTRY, edge, _DOCUMENT_ID)).replace(b"/P -4", b"/P %d" % edge)
        assert preflight_pdf_pages(_aes_document(built)) == (None, True)


@pytest.mark.asyncio
async def test_text_that_cannot_be_encoded_is_still_listed_after_a_refusal() -> None:
    # The lone surrogate sits past the first slice that is checked.
    unencodable = "a" * 70_000 + "\ud800"
    storage = ChunkedStorage([b"source"])
    alone = await _service(storage, [RawProcessor("raw", unencodable)]).run_processing(_input(6), _ctx())
    assert len(alone["errors"]) == 1 and alone["errors"][0].startswith("raw: ")

    ceiling = 200_000
    storage = ChunkedStorage([b"source"])
    processors = [SizedProcessor("over", ceiling + 1), RawProcessor("raw", unencodable), RawProcessor("text", "a" * 70_000)]
    service = _service(storage, processors, max_artifact_bytes=ceiling)
    result = await service.run_processing(_input(6), _ctx())
    _assert_refused_job_published_nothing(storage, service, result)
    assert result["errors"] == alone["errors"]
    assert result["rejections"] == [
        f"over: {INPUT_TOO_LARGE_ERROR}: processing input exceeds the artifact bytes limit ({ceiling + 1} > {ceiling})"
    ]


@pytest.mark.asyncio
async def test_text_checked_after_a_refusal_is_bounded_by_the_artifact_ceiling() -> None:
    # One shared string returned many times is checked only up to the job's
    # ceiling, in characters; what is past it is reported, not checked.
    shared = "a" * 4
    storage = ChunkedStorage([b"source"])
    processors = [SizedProcessor("over", 16), RawProcessor("raw", *[shared] * 1000), RawProcessor("late", shared)]
    service = _service(storage, processors, max_artifact_bytes=10)
    result = await service.run_processing(_input(6), _ctx())
    _assert_refused_job_published_nothing(storage, service, result)
    unchecked = "artifact text past the refused job's validation budget was not checked"
    assert result["errors"] == [f"raw: {unchecked}", f"late: {unchecked}"]

    # Past the budget, the other fields and later artifacts are still validated.
    storage = ChunkedStorage([b"source"])
    alone = await _service(storage, [RawProcessor("raw", b"b", None)]).run_processing(_input(6), _ctx())
    assert len(alone["errors"]) == 1
    storage = ChunkedStorage([b"source"])
    processors = [SizedProcessor("over", 16), RawProcessor("raw", "a" * 11, b"b", None)]
    service = _service(storage, processors, max_artifact_bytes=10)
    result = await service.run_processing(_input(6), _ctx())
    _assert_refused_job_published_nothing(storage, service, result)
    assert result["errors"] == [f"{alone['errors'][0]}; {unchecked}"]
