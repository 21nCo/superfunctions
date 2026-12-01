"""FILE-74: bounded processing input (bytes, pixels, PDF pages) and terminal rejections."""

from __future__ import annotations

import asyncio
import io
import struct
import time
import tracemalloc
import warnings
import zlib
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest
from PIL import Image, ImageFile
from pydantic import ValidationError

from filefn.processing import (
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
from filefn.processing.limits import count_pdf_pages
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
async def test_pillows_bomb_warning_never_decides_the_outcome_even_as_an_error(
    run: Any, decoder_spy: Dict[str, Any]
) -> None:
    # 90 million pixels: within the FileFn ceiling, above Pillow's warning threshold.
    assert Image.MAX_IMAGE_PIXELS is not None and 10_000 * 9_000 > Image.MAX_IMAGE_PIXELS
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        within = await run(_png_header_only(10_000, 9_000))
        over = await run(_png_header_only(10_001, 10_000))

    assert decoder_spy["sizes"][:1] == [(10_000, 9_000)]
    assert within.error != INPUT_TOO_LARGE_ERROR
    assert (over.success, over.error, over.artifacts) == (False, INPUT_TOO_LARGE_ERROR, [])
    assert (10_001, 10_000) not in decoder_spy["sizes"]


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


def _object_stream_pdf(page_count: int, declared_count: int, filter_name: bytes = b"/FlateDecode") -> bytes:
    """Catalog, page tree and pages all live in one compressed object stream."""
    kids = b" ".join(b"%d 0 R" % (3 + index) for index in range(page_count))
    objects = [
        (1, b"<< /Type /Catalog /Pages 2 0 R >>"),
        (2, b"<< /Type /Pages /Count %d /Kids [ %s ] >>" % (declared_count, kids)),
    ] + [(3 + index, b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>") for index in range(page_count)]
    body = b""
    header = b""
    for number, text in objects:
        header += b"%d %d " % (number, len(body))
        body += text + b"\n"
    content = header + body
    payload = zlib.compress(content) if filter_name == b"/FlateDecode" else content
    stream_object = b"%d 0 obj\n<< /Type /ObjStm /N %d /First %d /Filter %s /Length %d >>\nstream\n" % (
        100,
        len(objects),
        len(header),
        filter_name,
        len(payload),
    )
    return b"%PDF-1.5\n" + stream_object + payload + b"\nendstream\nendobj\n%%EOF\n"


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


def _classic_pdf(objects: List[Any], trailer: bytes = b"<< /Root 1 0 R >>") -> bytes:
    """A PDF from (number, body) objects; a body may carry its own stream."""
    out = b"%PDF-1.4\n"
    for number, body in objects:
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    return out + b"trailer\n" + trailer + b"\n%%EOF\n"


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
    update = b"2 0 obj\n<< /Type /Pages /Count 1 /Kids [ 10 0 R ] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"
    assert count_pdf_pages(original + update) == 1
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
        b"%PDF-1.4\n" + b"7" * size,
        b"%PDF-1.4\n1" + b" " * size + b"0 obj",
        b"%PDF-1.4\n1 0 obj << /Count " + b"\n" * size + b"1 >>",
        b"%PDF-1.4\n" + b"(" * size,
        b"%PDF-1.4\n" + b"<<" * (size // 2),
    ]
    started = time.monotonic()
    results = [_count_or_refusal(data) for data in inputs]

    # Millions of nested string openers spend the token budget, so that PDF is
    # over a limit; the others are structurally unreadable.
    assert results == [None, None, None, "pdf-tokens", None]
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


def _object_stream(number: int, content: bytes, first: int, flate: bool) -> Any:
    payload = zlib.compress(content) if flate else content
    filter_entry = b"/Filter /FlateDecode " if flate else b""
    return (
        number,
        b"<< /Type /ObjStm /N 1 /First %d %s/Length %d >>\nstream\n%s\nendstream" % (first, filter_entry, len(payload), payload),
    )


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
    bomb = _object_stream(101, b"2 0 " + b" " * (8 * 1024 * 1024), 4, flate=True)

    # A stored stream within the budget leaves the rest of it to inflation, and
    # inflating past what is left is over the shared limit.
    small = _object_stream(100, catalog, len(header), flate=False)
    shared = _classic_pdf(_tree(1)[1:] + [small, bomb])
    assert _count_or_refusal(shared) == "pdf-object-streams"
    assert spy.caps == [budget - len(catalog) + 1]
    assert max(spy.outputs) <= budget - len(catalog) + 1

    # One bigger than the whole budget is refused before anything else is read.
    spy.caps.clear()
    unfiltered = _object_stream(100, catalog + b" " * (budget * 2), len(header), flate=False)
    document = _classic_pdf(_tree(1)[1:] + [unfiltered, bomb])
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
    inflating = _object_stream(100, b"2 0 " + b" " * (17 * 1024 * 1024), 4, flate=True)
    document = _classic_pdf(_tree(1) + [inflating])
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
    padded = _classic_pdf(tree + [(90, b"[ " + b"0 " * 400 + b"]")])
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
    header = b"10 " * (2 * 1024 * 1024)
    for flate in (False, True):
        number, body = _object_stream(100, header + b"<< /Type /Page >>", len(header), flate=flate)
        document = _classic_pdf([(number, body)])
        # Bounded by the decoded stream itself (zlib holds its output blocks
        # once while inflating), not by a list of its millions of tokens.
        assert _peak_allocation(document) < (4 if flate else 2) * len(header)


def test_deeply_nested_containers_are_not_followed() -> None:
    for opener in (b"[", b"<<"):
        document = b"%PDF-1.4\n1 0 obj\n" + opener * (1024 * 1024)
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


def test_only_a_trailer_or_cross_reference_stream_names_the_catalog() -> None:
    decoy = [(50, b"<< /Type /Catalog /Pages 51 0 R >>"), (51, b"<< /Type /Pages /Count 1 /Kids [ 52 0 R ] >>"), (52, b"<< /Type /Page >>")]
    xref_stream = (70, b"<< /Type /XRef /Root 1 0 R /Size 71 /W [ 1 2 1 ] /Length 4 >>\nstream\n\x01\x00\x00\x00\nendstream")
    ordinary = (80, b"<< /Root 50 0 R >>")
    stream_dict = (81, b"<< /Root 50 0 R /Length 2 >>\nstream\nxx\nendstream")
    body = b"%PDF-1.5\n" + b"".join(
        b"%d 0 obj\n%s\nendobj\n" % entry for entry in _tree(2) + decoy + [xref_stream, ordinary, stream_dict]
    )

    assert count_pdf_pages(body + b"startxref\n0\n%%EOF\n") == 2
    # A later trailer naming another catalog adds its tree; it never hides one.
    assert count_pdf_pages(body + b"trailer\n<< /Root 50 0 R >>\n%%EOF\n") == 2
    # And a /Root after the last trailer, outside one, changes nothing.
    classic = _classic_pdf(_tree(2) + decoy)
    assert count_pdf_pages(classic + b"90 0 obj\n<< /Root 50 0 R >>\nendobj\n") == 2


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


def test_every_catalog_a_trailer_names_counts_toward_the_ceiling() -> None:
    # A 101-page document, then a second catalog with a one-page tree and a
    # trailer naming it, appended after %%EOF.
    appended = (
        b"500 0 obj\n<< /Type /Catalog /Pages 501 0 R >>\nendobj\n"
        b"501 0 obj\n<< /Type /Pages /Count 1 /Kids [ 502 0 R ] >>\nendobj\n"
        b"502 0 obj\n<< /Type /Page /Parent 501 0 R >>\nendobj\n"
        b"trailer\n<< /Root 500 0 R >>\n%%EOF\n"
    )
    assert count_pdf_pages(_classic_pdf(_tree(101)) + appended) == 101
    assert count_pdf_pages(_pillow_pdf(101) + b"\n" + appended) == 101
    # A named catalog that does not resolve leaves the count unknown.
    assert count_pdf_pages(_classic_pdf(_tree(2)) + b"trailer\n<< /Root 600 0 R >>\n%%EOF\n") is None


@pytest.mark.asyncio
async def test_a_pdf_appended_with_a_smaller_catalog_is_refused_before_rasterization(
    pdf_opener: Dict[str, Any], render_spy: List[Any]
) -> None:
    appended = b"500 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\ntrailer\n<< /Root 500 0 R >>\n%%EOF\n"
    one_page_revision = b"2 0 obj\n<< /Type /Pages /Count 1 /Kids [ 10 0 R ] >>\nendobj\n"
    # A replaced tree object is not seen by the preflight; the decoder's count decides.
    document = _classic_pdf(_tree(101)) + one_page_revision + appended
    assert count_pdf_pages(document) == 1
    pdf_opener["n_frames"] = 101
    storage = ChunkedStorage([document])
    service = _service(storage, [create_pdf_preview_processor()])
    result = await service.run_processing(_input(len(document), "application/pdf"), _ctx())

    assert len(pdf_opener["opened"]) == 1 and render_spy == ["small"]
    assert storage.put_calls == []
    assert result["rejections"] == [f"pdf-preview: {INPUT_TOO_LARGE_ERROR}"]
    assert result["errors"] == [] and result["retryable"] is False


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
    ],
)
async def test_a_gif_canvas_over_the_ceiling_is_refused_before_pillow_opens_it(
    run: Any, screen: Any, frame: Any, before_frame: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    from PIL import GifImagePlugin

    opened: List[Any] = []
    original = GifImagePlugin.GifImageFile._open

    def spy_open(self: Any) -> None:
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
    stream = (50, b"<< /Length 51 0 R >>\nstream\n" + decoy + b"\nendstream")
    return _classic_pdf(_tree(pages) + [stream, (51, b"%d" % len(decoy))])


@pytest.mark.asyncio
async def test_a_pdf_the_preflight_undercounts_is_refused_by_the_decoder_count(
    pdf_opener: Dict[str, Any], render_spy: List[Any]
) -> None:
    document = _embedded_endstream_pdf(101)
    assert count_pdf_pages(document) == 1
    pdf_opener["n_frames"] = 101
    storage, service, result = await _service_pdf_job(document)

    _assert_terminal_pdf_refusal(storage, service, result)
    assert len(pdf_opener["opened"]) == 1 and pdf_opener["loaded"] == []

    # The decoder's count within the ceiling still renders the page.
    pdf_opener["n_frames"] = 100
    pdf_opener["opened"].clear()
    control = await _pdf_preview(_embedded_endstream_pdf(100))
    assert control.success is True and len(pdf_opener["loaded"]) == 3
    assert {artifact.metadata["renderMode"] for artifact in control.artifacts} == {"page-rasterized"}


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
@pytest.mark.parametrize("walk", ["walk", "no-walk"])
async def test_a_gif_frame_pillow_reaches_past_a_decoy_is_refused_before_its_canvas_is_filled(
    run: Any,
    extension: str,
    host_limit: Any,
    walk: str,
    canvas_fill_spy: List[Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import filefn.processing.limits as limits

    if host_limit is None:
        monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", None)
    expected_limit = Image.MAX_IMAGE_PIXELS
    if walk == "no-walk":
        # Pillow's own bomb check must hold even where the header walk misreads.
        monkeypatch.setattr(limits, "_check_gif_header", lambda source, maximum: None)
    data = _gif_behind_a_skipped_decoy(_DECOY_EXTENSIONS[extension], (13_000, 13_000))
    with Image.open(io.BytesIO(_gif_behind_a_skipped_decoy(_DECOY_EXTENSIONS[extension], (2, 3)))) as probe:
        assert probe.size == (2, 3)  # Pillow does reach the frame behind the decoy

    canvas_fill_spy.clear()
    result = await run(data)

    assert (result.success, result.error, result.artifacts) == (False, INPUT_TOO_LARGE_ERROR, [])
    assert all(width * height <= MAX_INPUT_PIXELS for width, height in canvas_fill_spy)
    assert Image.MAX_IMAGE_PIXELS == expected_limit


@pytest.mark.parametrize("host_limit", ["default", None, 30_000_000])
def test_pillows_bomb_threshold_is_tightened_only_while_opening_and_always_restored(
    host_limit: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from filefn.processing.limits import open_image_within_limits

    if host_limit != "default":
        monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", host_limit)
    before = Image.MAX_IMAGE_PIXELS
    seen: List[Any] = []
    original = Image._decompression_bomb_check

    def spy(size: Any, **kwargs: Any) -> None:
        seen.append(Image.MAX_IMAGE_PIXELS)
        original(size, **kwargs)

    monkeypatch.setattr(Image, "_decompression_bomb_check", spy)

    if host_limit == 30_000_000:
        # A stricter host threshold is kept, so it refuses below the ceiling.
        with pytest.raises(ProcessingLimitError):
            open_image_within_limits(io.BytesIO(_png_header_only(10_000, 10_000)))
    else:
        with open_image_within_limits(io.BytesIO(_png_header_only(10_000, 10_000))) as exact:
            assert exact.size == (10_000, 10_000)
    assert Image.MAX_IMAGE_PIXELS == before
    with pytest.raises(ProcessingLimitError):
        open_image_within_limits(io.BytesIO(_png_header_only(10_001, 10_000)))
    assert Image.MAX_IMAGE_PIXELS == before
    # The FileFn ceiling, or the host's stricter threshold, was in force.
    assert set(seen) == {min(MAX_INPUT_PIXELS // 2, before or MAX_INPUT_PIXELS)}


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
    """Raises a given exception group, nested inside a wrapping exception."""

    supportedMimeTypes = ["*/*"]

    def __init__(self, name: str, group: BaseException) -> None:
        self.name = name
        self.group = group

    async def process(self, input: ProcessorInput, get_data: Any) -> ProcessorResult:
        raise RuntimeError("processor failed") from self.group


def _refusal() -> ProcessingLimitError:
    return ProcessingLimitError("pages", 100, 101)


@pytest.mark.asyncio
async def test_a_group_of_only_limit_refusals_is_a_terminal_rejection() -> None:
    # A nested group whose every leaf is, or was raised from, a refusal.
    wrapped = RuntimeError("wrapped")
    wrapped.__cause__ = _refusal()
    nested = ExceptionGroup("outer", [_refusal(), ExceptionGroup("inner", [wrapped])])
    storage = ChunkedStorage([b"a"])
    service = _service(storage, [TaskGroupProcessor(), GroupProcessor("nested", nested)])

    result = await service.run_processing(_input(1), _ctx())

    refusal = f"{INPUT_TOO_LARGE_ERROR}: processing input exceeds the pages limit (101 > 100)"
    assert storage.put_calls == [] and result["errors"] == []
    assert result["rejections"] == [f"grouped: {refusal}", f"nested: {refusal}"]
    assert result["retryable"] is False


@pytest.mark.asyncio
async def test_a_group_holding_another_failure_stays_retryable() -> None:
    mixed = ExceptionGroup("mixed", [_refusal(), ExceptionGroup("inner", [ConnectionError("storage unavailable")])])
    storage = ChunkedStorage([b"a"])
    service = _service(storage, [GroupProcessor("mixed", mixed)])

    result = await service.run_processing(_input(1), _ctx())

    assert result["rejections"] == [] and len(result["errors"]) == 1
    assert result["retryable"] is True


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
        return _object_stream_pdf(pages, pages).replace(b"/Filter /FlateDecode", b"/Filter /FlateDecode /DecodeParms " + parms, 1)

    # A null entry is an absent one (ISO 32000-1 7.3.9), so the stream is read
    # and charged to the object-stream budget like any other.
    assert count_pdf_pages(with_parms(3, b"null")) == 3
    assert count_pdf_pages(with_parms(60, b"null")) == 60
    # Real decode parameters are still not interpreted.
    assert count_pdf_pages(with_parms(3, b"<< /Predictor 12 >>")) is None
