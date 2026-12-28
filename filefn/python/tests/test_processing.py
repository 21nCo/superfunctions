from __future__ import annotations

import asyncio
import functools
import io
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest

from filefn.processing import (
    PDF_PREVIEW_SUPPORTED_MIME_TYPES,
    create_audio_processor,
    create_image_transform_processor,
    create_ocr_processor,
    create_pdf_preview_processor,
    create_thumbnail_processor,
    create_video_processor,
)
from filefn.processing.types import (
    ImageTransformConfig,
    ImageTransformOperation,
    PdfPreviewConfig,
    ResizeOptions,
    RotateOptions,
    ThumbnailConfig,
)
from filefn.server import create_event_emitter, create_routed_storage_adapter
from filefn.server.files.service import DefaultAuthorizer
from filefn.server.models import FileRecord
from filefn.server.policies import Policy, create_policy_registry
from filefn.server.processing.service import (
    ProcessingServiceConfig,
    ProcessorInput,
    ProcessorOutputArtifact,
    ProcessorResult,
    create_processing_service,
)


def _assert_image_artifact_format_consistency(artifact: ProcessorOutputArtifact) -> None:
    if artifact.data.startswith(b"\x89PNG\r\n\x1a\n"):
        assert artifact.mimeType == "image/png"
        assert artifact.storageKey.endswith(".png")
        return

    riff_magic = artifact.data[:4]
    webp_signature = artifact.data[8:12]
    if riff_magic == b"RIFF" and webp_signature == b"WEBP":
        assert artifact.mimeType == "image/webp"
        assert artifact.storageKey.endswith(".webp")
        return

    # Placeholder conversion can emit JPEG when Pillow is available.
    assert artifact.mimeType == "image/jpeg"
    assert artifact.storageKey.endswith(".jpg")


class FakeDB:
    def __init__(self) -> None:
        self.tables: Dict[str, List[Dict[str, Any]]] = {}

    def _table(self, model: str) -> List[Dict[str, Any]]:
        return self.tables.setdefault(model, [])

    @staticmethod
    def _matches(row: Dict[str, Any], where: Optional[List[Dict[str, Any]]]) -> bool:
        if not where:
            return True
        for clause in where:
            # SQL null semantics: is_null tests for null, and eq never matches it.
            if clause.get("operator") == "is_null":
                if row.get(clause["field"]) is not None:
                    return False
                continue
            if clause.get("operator") != "eq":
                raise ValueError("FakeDB supports only eq and is_null operators")
            if clause.get("value") is None or row.get(clause["field"]) != clause.get("value"):
                return False
        return True

    async def create(self, model: str, data: Dict[str, Any], namespace: Optional[str] = None) -> Dict[str, Any]:
        row = dict(data)
        self._table(model).append(row)
        return dict(row)

    async def find_one(
        self,
        model: str,
        where: Optional[List[Dict[str, Any]]] = None,
        namespace: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        for row in self._table(model):
            if self._matches(row, where):
                return dict(row)
        return None

    async def find_many(
        self,
        model: str,
        where: Optional[List[Dict[str, Any]]] = None,
        order_by: Optional[List[Dict[str, Any]]] = None,
        limit: Optional[int] = None,
        namespace: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        rows = [dict(row) for row in self._table(model) if self._matches(row, where)]

        if order_by:
            for order in reversed(order_by):
                reverse = order.get("direction", "asc") == "desc"
                rows.sort(key=lambda item: item.get(order["field"]), reverse=reverse)

        if limit is not None:
            rows = rows[:limit]
        return rows

    async def update(
        self,
        model: str,
        where: List[Dict[str, Any]],
        data: Dict[str, Any],
        namespace: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        for row in self._table(model):
            if self._matches(row, where):
                row.update(data)
                return dict(row)
        return None


class FakeStorage:
    def __init__(self, with_signing: bool = False) -> None:
        self.with_signing = with_signing
        self.objects: Dict[str, bytes] = {}
        self.put_calls: List[Dict[str, Any]] = []
        self.name = "fake"

    @staticmethod
    def _coerce_bytes(data: Any) -> bytes:
        if isinstance(data, bytes):
            return data
        if hasattr(data, "read"):
            payload = data.read()
            if isinstance(payload, bytes):
                return payload
        return bytes(data)

    async def put_object(
        self,
        key: str,
        data: Any,
        metadata: Optional[Dict[str, str]] = None,
        target: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload = self._coerce_bytes(data)
        self.objects[key] = payload
        self.put_calls.append({"key": key, "metadata": metadata or {}, "target": target})
        return {
            "key": key,
            "size": len(payload),
            "etag": "etag",
            "lastModified": datetime.now(timezone.utc).isoformat(),
            "metadata": metadata or {},
        }

    async def open_download_stream(self, key: str, target: Optional[str] = None):
        payload = self.objects.get(key, b"")

        async def _gen():
            yield payload

        return _gen()

    async def sign_download_url(self, key: str, expires_in_seconds: int, target: Optional[str] = None) -> Dict[str, Any]:
        if not self.with_signing:
            raise RuntimeError("signing unavailable")
        return {"url": f"https://download.local/{key}", "headers": {}}


class ThumbnailLikeProcessor:
    name = "thumbnail"
    supportedMimeTypes = ["image/png"]

    async def process(self, input: ProcessorInput, get_data):
        raw = await get_data()
        return ProcessorResult(
            success=True,
            artifacts=[
                ProcessorOutputArtifact(
                    kind="thumbnail-small",
                    data=raw,
                    mimeType="image/png",
                    storageKey=f"{input.storageKey}.thumb.png",
                    metadata={"source": input.fileId},
                )
            ],
        )


class RecordingQueue:
    def __init__(self, fail: bool = False) -> None:
        self.fail = fail
        self.jobs: List[Dict[str, Any]] = []

    async def add(self, job: Any) -> Dict[str, Any]:
        if self.fail:
            raise RuntimeError("queue down")
        payload = dict(job)
        self.jobs.append(payload)
        return {"jobId": "job_001"}


class FlowProvider:
    def __init__(self, queue: RecordingQueue) -> None:
        self.queue = queue

    def get_queue(self, name: str):
        return self.queue


def _ctx(principal_id: Optional[str], tenant_id: Optional[str] = "org_123"):
    return SimpleNamespace(principalId=principal_id, tenantId=tenant_id, requestId="req_001")


async def _seed_file_and_artifact(db: FakeDB) -> None:
    now = datetime.now(timezone.utc).isoformat()
    await db.create(
        model="files",
        data={
            "fileId": "file_001",
            "currentVersionId": "ver_001",
            "ownerId": "user_123",
            "tenantId": "org_123",
            "visibility": "private",
            "policy": "user-avatar",
            "mimeType": "image/png",
            "size": 3,
            "name": "a.png",
            "metadata": {},
            "createdAt": now,
            "updatedAt": now,
        },
    )
    await db.create(
        model="fileVersions",
        data={
            "versionId": "ver_001",
            "fileId": "file_001",
            "storageKey": "org_123/user_123/file_001/ver_001-a.png",
            "mimeType": "image/png",
            "size": 3,
            "createdAt": now,
        },
    )
    await db.create(
        model="fileArtifacts",
        data={
            "artifactId": "art_001",
            "fileId": "file_001",
            "versionId": "ver_001",
            "kind": "thumbnail-small",
            "storageKey": "org_123/user_123/file_001/ver_001-a.png.thumb.png",
            "mimeType": "image/png",
            "size": 3,
            "metadata": {},
            "createdAt": now,
        },
    )


def test_processing_public_imports_include_pdf_preview() -> None:
    assert callable(create_pdf_preview_processor)
    assert callable(create_thumbnail_processor)
    assert PDF_PREVIEW_SUPPORTED_MIME_TYPES == ["application/pdf"]


def _make_png(width: int = 8, height: int = 8) -> bytes:
    from PIL import Image

    image = Image.new("RGBA", (width, height), (40, 120, 200, 255))
    out = io.BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def _make_jpeg(width: int = 8, height: int = 8) -> bytes:
    from PIL import Image

    image = Image.new("RGB", (width, height), (180, 140, 80))
    out = io.BytesIO()
    image.save(out, format="JPEG")
    return out.getvalue()


def _make_animated_gif() -> bytes:
    from PIL import Image

    first = Image.new("RGBA", (4, 4), (255, 0, 0, 255))
    second = Image.new("RGBA", (4, 4), (0, 0, 255, 255))
    out = io.BytesIO()
    first.save(out, format="GIF", save_all=True, append_images=[second], loop=0, duration=50)
    return out.getvalue()


@pytest.mark.asyncio
async def test_processing_uses_put_object_and_creates_artifacts() -> None:
    db = FakeDB()
    storage = FakeStorage()
    storage.objects["org_123/user_123/file_001/ver_001-a.png"] = b"abc"

    service = create_processing_service(
        ProcessingServiceConfig(
            db=db,
            storage=storage,
            events=create_event_emitter(),
            processors=[ThumbnailLikeProcessor()],
            namespace="filefn",
            enabled=True,
        )
    )

    result = await service.run_processing(
        ProcessorInput(
            fileId="file_001",
            versionId="ver_001",
            storageKey="org_123/user_123/file_001/ver_001-a.png",
            mimeType="image/png",
            size=3,
            fileName="a.png",
            tenantId="org_123",
        ),
        _ctx("user_123"),
    )

    assert result["artifactsCreated"] == 1
    assert len(storage.put_calls) == 1
    assert storage.put_calls[0]["key"].endswith(".thumb.png")


@pytest.mark.asyncio
async def test_processing_queue_enqueue_uses_deterministic_idempotency_key_and_surfaces_failures() -> None:
    ok_queue = RecordingQueue(fail=False)
    service_ok = create_processing_service(
        ProcessingServiceConfig(
            db=FakeDB(),
            storage=FakeStorage(),
            events=create_event_emitter(),
            processors=[ThumbnailLikeProcessor()],
            flow_fn=FlowProvider(ok_queue),
            namespace="filefn",
            enabled=True,
        )
    )

    queued = await service_ok.trigger_processing(
        {
            "fileId": "file_001",
            "versionId": "ver_001",
            "storageKey": "k",
            "mimeType": "image/png",
            "size": 3,
            "fileName": "a.png",
            "tenantId": "org_123",
        },
        _ctx("user_123"),
    )

    assert queued["enqueued"] is True
    assert ok_queue.jobs[0]["idempotencyKey"] == "processing:file_001:ver_001:thumbnail"

    bad_queue = RecordingQueue(fail=True)
    service_bad = create_processing_service(
        ProcessingServiceConfig(
            db=FakeDB(),
            storage=FakeStorage(),
            events=create_event_emitter(),
            processors=[ThumbnailLikeProcessor()],
            flow_fn=FlowProvider(bad_queue),
            namespace="filefn",
            enabled=True,
        )
    )

    with pytest.raises(Exception) as exc_info:
        await service_bad.trigger_processing(
            {
                "fileId": "file_001",
                "versionId": "ver_001",
                "storageKey": "k",
                "mimeType": "image/png",
                "size": 3,
                "fileName": "a.png",
                "tenantId": "org_123",
            },
            _ctx("user_123"),
        )
    assert getattr(exc_info.value, "code", "") == "FILEFN_PROCESSING_ENQUEUE_FAILED"


@pytest.mark.asyncio
async def test_artifact_access_authorization_and_proxy_descriptor_shape() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    checks: List[Any] = []

    async def owner_or_user_456(file: Any, ctx: Any) -> bool:
        checks.append((file.fileId, ctx.principalId))
        return ctx.principalId in {"user_123", "user_456"}

    service = create_processing_service(
        ProcessingServiceConfig(
            db=db,
            storage=FakeStorage(with_signing=False),
            events=create_event_emitter(),
            processors=[],
            namespace="filefn",
            enabled=True,
            can_read_file=owner_or_user_456,
        )
    )

    visible = await service.list_artifacts("file_001", _ctx("user_123"))
    assert len(visible) == 1
    visible_via_callback = await service.list_artifacts("file_001", _ctx("user_456"))
    assert len(visible_via_callback) == 1

    with pytest.raises(Exception) as exc_forbidden:
        await service.list_artifacts("file_001", _ctx("user_999"))
    assert getattr(exc_forbidden.value, "code", "") == "FILEFN_FORBIDDEN"
    assert checks == [("file_001", "user_123"), ("file_001", "user_456"), ("file_001", "user_999")]

    descriptor = await service.get_artifact_download_url("art_001", _ctx("user_123"), file_id="file_001")
    assert descriptor["url"] == "/proxy/files/file_001/artifacts/art_001/download"
    assert not descriptor["url"].startswith("proxy://")

    with pytest.raises(Exception) as exc_binding:
        await service.get_artifact_download_url("art_001", _ctx("user_123"), file_id="file_999")
    assert getattr(exc_binding.value, "code", "") == "FILEFN_NOT_FOUND"


class RecordingSigningStorage(FakeStorage):
    capabilities = {"signedDownloadUrls": True}

    def __init__(self) -> None:
        super().__init__(with_signing=True)
        self.sign_calls: List[str] = []

    async def sign_download_url(self, key: str, expires_in_seconds: int, target: Optional[str] = None) -> Dict[str, Any]:
        self.sign_calls.append(key)
        return await super().sign_download_url(key, expires_in_seconds, target)


async def _seed_orphan_artifact(db: FakeDB) -> None:
    await db.create(
        model="fileArtifacts",
        data={
            "artifactId": "art_orphan",
            "fileId": "file_gone",
            "versionId": "ver_gone",
            "kind": "thumbnail-small",
            "storageKey": "org_123/user_123/file_gone/ver_gone.thumb.png",
            "mimeType": "image/png",
            "size": 3,
            "metadata": {},
            "createdAt": datetime.now(timezone.utc).isoformat(),
        },
    )


async def _assert_artifact_reads_denied(
    service: Any,
    storage: RecordingSigningStorage,
    ctx: Any,
    *,
    file_id: str = "file_001",
    artifact_id: str = "art_001",
    code: str = "FILEFN_FORBIDDEN",
) -> None:
    with pytest.raises(Exception) as listed:
        await service.list_artifacts(file_id, ctx)
    assert getattr(listed.value, "code", "") == code
    with pytest.raises(Exception) as bound:
        await service.get_artifact_download_url(artifact_id, ctx, file_id=file_id)
    assert getattr(bound.value, "code", "") == code
    with pytest.raises(Exception) as unbound:
        await service.get_artifact_download_url(artifact_id, ctx)
    assert getattr(unbound.value, "code", "") == code
    assert storage.sign_calls == []


def _standalone_service(db: FakeDB, storage: Any, can_read_file: Any = None) -> Any:
    return create_processing_service(
        ProcessingServiceConfig(
            db=db,
            storage=storage,
            events=create_event_emitter(),
            processors=[],
            namespace="filefn",
            enabled=True,
            can_read_file=can_read_file,
        )
    )


@pytest.mark.asyncio
async def test_standalone_artifact_reads_without_a_read_check_are_refused() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    storage = RecordingSigningStorage()
    service = _standalone_service(db, storage)

    # Even the owner of a private file reads no artifacts without a host read check.
    await _assert_artifact_reads_denied(service, storage, _ctx("user_123"))


@pytest.mark.asyncio
async def test_standalone_artifact_reads_fail_closed_when_the_read_check_cannot_authorize() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)

    async def denies(file: Any, ctx: Any) -> bool:
        return False

    async def raises(file: Any, ctx: Any) -> bool:
        raise RuntimeError("authorizer unavailable")

    async def answers_not_a_bool(file: Any, ctx: Any) -> Any:
        return "yes"

    for check in (denies, raises, answers_not_a_bool):
        storage = RecordingSigningStorage()
        await _assert_artifact_reads_denied(_standalone_service(db, storage, check), storage, _ctx("user_123"))


@pytest.mark.asyncio
async def test_standalone_artifact_reads_of_a_missing_parent_never_reach_the_read_check() -> None:
    db = FakeDB()
    await _seed_orphan_artifact(db)
    checks: List[str] = []

    async def allows(file: Any, ctx: Any) -> bool:
        checks.append(file.fileId)
        return True

    storage = RecordingSigningStorage()
    service = _standalone_service(db, storage, allows)
    await _assert_artifact_reads_denied(
        service,
        storage,
        _ctx("user_123"),
        file_id="file_gone",
        artifact_id="art_orphan",
        code="FILEFN_NOT_FOUND",
    )
    assert checks == []


@pytest.mark.asyncio
async def test_standalone_authorized_artifact_reads_keep_the_list_payload_and_sign() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    storage = RecordingSigningStorage()
    checked: List[Any] = []

    async def allows(file: Any, ctx: Any) -> bool:
        checked.append(file)
        return True

    service = _standalone_service(db, storage, allows)
    listed = await service.list_artifacts("file_001", _ctx("user_999"))
    assert listed == db.tables["fileArtifacts"]
    # The check decides on the loaded parent record, not on a bare id.
    assert isinstance(checked[0], FileRecord)
    assert checked[0].model_dump() == FileRecord(**db.tables["files"][0]).model_dump()

    descriptor = await service.get_artifact_download_url("art_001", _ctx("user_999"), file_id="file_001")
    assert descriptor["url"] == "https://download.local/org_123/user_123/file_001/ver_001-a.png.thumb.png"
    assert storage.sign_calls == ["org_123/user_123/file_001/ver_001-a.png.thumb.png"]


class _HostAuthorizer:
    def __init__(self, readers: List[str]) -> None:
        self.readers = readers

    async def can_read(self, file: Any, ctx: Any) -> bool:
        return ctx.principalId in self.readers

    async def can_write(self, file: Any, ctx: Any) -> bool:
        return False

    async def can_delete(self, file: Any, ctx: Any) -> bool:
        return False


def _integrated(db: FakeDB, storage: Any, authorizer: Any = None) -> Any:
    from filefn.server import FileFnConfig, create_file_fn

    return create_file_fn(FileFnConfig(db=db, storage=storage, authorizer=authorizer))


@pytest.mark.asyncio
async def test_integrated_artifact_reads_follow_the_host_authorizer() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    storage = RecordingSigningStorage()
    # The host refuses the file's owner and admits a stranger.
    fn = _integrated(db, storage, _HostAuthorizer(readers=["user_999"]))

    await _assert_artifact_reads_denied(fn.processing_service, storage, _ctx("user_123"))
    with pytest.raises(Exception) as via_fn:
        await fn.list_artifacts({"fileId": "file_001"}, _ctx("user_123"))
    assert getattr(via_fn.value, "code", "") == "FILEFN_FORBIDDEN"
    with pytest.raises(Exception) as via_fn_download:
        await fn.get_artifact_download_url({"artifactId": "art_001", "fileId": "file_001"}, _ctx("user_123"))
    assert getattr(via_fn_download.value, "code", "") == "FILEFN_FORBIDDEN"
    assert storage.sign_calls == []

    listed = await fn.list_artifacts({"fileId": "file_001"}, _ctx("user_999"))
    assert listed == db.tables["fileArtifacts"]
    descriptor = await fn.get_artifact_download_url({"artifactId": "art_001", "fileId": "file_001"}, _ctx("user_999"))
    assert descriptor["url"].startswith("https://download.local/")
    assert storage.sign_calls == ["org_123/user_123/file_001/ver_001-a.png.thumb.png"]


@pytest.mark.asyncio
async def test_integrated_artifact_reads_honour_only_unexpired_read_grants() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    storage = RecordingSigningStorage()
    fn = _integrated(db, storage)
    now = datetime.now(timezone.utc)
    for permission_id, user_id, expires_at in (
        ("perm_expired", "user_expired", (now - timedelta(minutes=5)).isoformat()),
        ("perm_valid", "user_valid", (now + timedelta(minutes=5)).isoformat()),
    ):
        await db.create(
            model="filePermissions",
            data={
                "permissionId": permission_id,
                "fileId": "file_001",
                "userId": user_id,
                "tenantId": None,
                "canRead": True,
                "expiresAt": expires_at,
            },
        )

    await _assert_artifact_reads_denied(fn.processing_service, storage, _ctx("user_none", tenant_id=None))
    await _assert_artifact_reads_denied(fn.processing_service, storage, _ctx("user_expired", tenant_id=None))

    assert len(await fn.list_artifacts({"fileId": "file_001"}, _ctx("user_valid", tenant_id=None))) == 1
    await fn.get_artifact_download_url({"artifactId": "art_001"}, _ctx("user_valid", tenant_id=None))
    assert len(storage.sign_calls) == 1


@pytest.mark.asyncio
async def test_integrated_artifact_reads_of_a_missing_parent_are_not_found() -> None:
    db = FakeDB()
    await _seed_orphan_artifact(db)
    storage = RecordingSigningStorage()
    fn = _integrated(db, storage, _HostAuthorizer(readers=["user_123"]))

    await _assert_artifact_reads_denied(
        fn.processing_service,
        storage,
        _ctx("user_123"),
        file_id="file_gone",
        artifact_id="art_orphan",
        code="FILEFN_NOT_FOUND",
    )


class _TruthyAnswerAuthorizer(_HostAuthorizer):
    async def can_read(self, file: Any, ctx: Any) -> Any:
        # A malformed host answer: truthy, but not a literal True.
        return "yes"


@pytest.mark.asyncio
async def test_integrated_reads_allow_only_a_literal_true_host_answer() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    storage = RecordingSigningStorage()
    fn = _integrated(db, storage, _TruthyAnswerAuthorizer(readers=[]))
    stranger = _ctx("user_999", tenant_id=None)

    await _assert_artifact_reads_denied(fn.processing_service, storage, stranger)
    with pytest.raises(Exception) as parent:
        await fn.file_service.get_file("file_001", stranger)
    assert getattr(parent.value, "code", "") == "FILEFN_FORBIDDEN"

    # An unexpired read grant stays a separate basis for access.
    await db.create(
        model="filePermissions",
        data={
            "permissionId": "perm_valid",
            "fileId": "file_001",
            "userId": "user_999",
            "tenantId": None,
            "canRead": True,
            "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
        },
    )
    assert len(await fn.list_artifacts({"fileId": "file_001"}, stranger)) == 1
    await fn.get_artifact_download_url({"artifactId": "art_001"}, stranger)
    assert len(storage.sign_calls) == 1


class _FalsyHostAuthorizer(_HostAuthorizer):
    def __len__(self) -> int:
        return 0


@pytest.mark.asyncio
async def test_integrated_reads_keep_a_falsy_configured_authorizer() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    db.tables["files"][0]["visibility"] = "public"
    storage = RecordingSigningStorage()
    authorizer = _FalsyHostAuthorizer(readers=[])
    assert not authorizer
    fn = _integrated(db, storage, authorizer)
    owner = _ctx("user_123")

    # The defaults would admit the owner of a public file; the configured host refuses.
    assert fn.file_service.authorizer is authorizer
    await _assert_artifact_reads_denied(fn.processing_service, storage, owner)
    with pytest.raises(Exception) as parent:
        await fn.file_service.get_file("file_001", owner)
    assert getattr(parent.value, "code", "") == "FILEFN_FORBIDDEN"


class _FalsyDenyingDefaultAuthorizer(DefaultAuthorizer):
    def __len__(self) -> int:
        return 0

    async def can_read(self, file: Any, ctx: Any) -> bool:
        return False


@pytest.mark.asyncio
async def test_file_listing_of_a_default_authorizer_subclass_follows_its_read_decision() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    db.tables["files"][0]["visibility"] = "public"
    storage = RecordingSigningStorage()
    fn = _integrated(db, storage, _FalsyDenyingDefaultAuthorizer())
    owner = _ctx("user_123")

    listed = await fn.file_service.list_files(owner)
    assert listed["files"] == []
    await _assert_artifact_reads_denied(fn.processing_service, storage, owner)


class _ReplacingParentDB(FakeDB):
    """Replaces the parent row right after the next lookup of it, as if the
    file were deleted and recreated under the same id between two awaits."""

    def __init__(self) -> None:
        super().__init__()
        self.replacement: Optional[Dict[str, Any]] = None

    async def find_one(
        self,
        model: str,
        where: Optional[List[Dict[str, Any]]] = None,
        namespace: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        found = await super().find_one(model, where, namespace)
        if model == "files" and found and self.replacement is not None:
            self.tables["files"] = [dict(self.replacement)]
            self.replacement = None
        return found


async def _assert_reads_denied_when_the_parent_is_replaced(service: Any, db: _ReplacingParentDB, ctx: Any) -> None:
    original = dict(db.tables["files"][0])
    # The recreated row belongs to the caller, the row loaded first does not.
    replacement = {**original, "ownerId": ctx.principalId, "createdAt": "2026-01-01T00:00:00+00:00"}
    storage = service.storage
    for read in (
        lambda: service.list_artifacts("file_001", ctx),
        lambda: service.get_artifact_download_url("art_001", ctx, file_id="file_001"),
        lambda: service.get_artifact_download_url("art_001", ctx),
    ):
        db.tables["files"] = [dict(original)]
        db.replacement = replacement
        with pytest.raises(Exception) as denied:
            await read()
        assert getattr(denied.value, "code", "") == "FILEFN_FORBIDDEN"
    assert storage.sign_calls == []


@pytest.mark.asyncio
async def test_integrated_artifact_reads_decide_on_the_parent_record_they_sign() -> None:
    db = _ReplacingParentDB()
    await _seed_file_and_artifact(db)
    fn = _integrated(db, RecordingSigningStorage())

    await _assert_reads_denied_when_the_parent_is_replaced(fn.processing_service, db, _ctx("user_999", tenant_id=None))


@pytest.mark.asyncio
async def test_standalone_artifact_reads_decide_on_the_parent_record_they_sign() -> None:
    db = _ReplacingParentDB()
    await _seed_file_and_artifact(db)

    async def owner_only(file: Any, ctx: Any) -> bool:
        return file.ownerId == ctx.principalId

    service = _standalone_service(db, RecordingSigningStorage(), owner_only)
    await _assert_reads_denied_when_the_parent_is_replaced(service, db, _ctx("user_999", tenant_id=None))


@pytest.mark.asyncio
async def test_artifact_listing_refuses_a_parent_replaced_after_authorization() -> None:
    db = _ReplacingParentDB()
    await _seed_file_and_artifact(db)
    owner = _ctx("user_123")
    original = dict(db.tables["files"][0])
    # The owner is authorized on the first row; the file under that id then
    # becomes someone else's, recreated with a new createdAt or replaced in
    # place with the same createdAt, and its artifacts share the id.
    replacements = (
        {**original, "ownerId": "user_777", "createdAt": "2026-01-01T00:00:00+00:00"},
        {**original, "ownerId": "user_777", "currentVersionId": "ver_777"},
    )

    async def owner_only(file: Any, ctx: Any) -> bool:
        return file.ownerId == ctx.principalId

    for replacement in replacements:
        for service in (
            _integrated(db, RecordingSigningStorage()).processing_service,
            _standalone_service(db, RecordingSigningStorage(), owner_only),
        ):
            db.tables["files"] = [dict(original)]
            db.replacement = replacement
            with pytest.raises(Exception) as denied:
                await service.list_artifacts("file_001", owner)
            assert getattr(denied.value, "code", "") == "FILEFN_FORBIDDEN"


class _DeletingAuthorizer(_HostAuthorizer):
    def __init__(self, db: FakeDB) -> None:
        super().__init__(readers=[])
        self.db = db

    async def can_read(self, file: Any, ctx: Any) -> bool:
        # The parent is deleted while the host decides, and the host allows.
        self.db.tables["files"] = []
        return True


@pytest.mark.asyncio
async def test_artifact_reads_of_a_parent_deleted_during_the_decision_are_not_found() -> None:
    for standalone in (False, True):
        db = FakeDB()
        await _seed_file_and_artifact(db)
        storage = RecordingSigningStorage()
        authorizer = _DeletingAuthorizer(db)
        if standalone:
            service = _standalone_service(db, storage, authorizer.can_read)
        else:
            service = _integrated(db, storage, authorizer).processing_service
        owner = _ctx("user_123")
        for read, args in (
            (service.list_artifacts, ("file_001", owner)),
            (functools.partial(service.get_artifact_download_url, file_id="file_001"), ("art_001", owner)),
            (service.get_artifact_download_url, ("art_001", owner)),
        ):
            await _seed_parent_only(db)
            with pytest.raises(Exception) as missing:
                await read(*args)
            assert getattr(missing.value, "code", "") == "FILEFN_NOT_FOUND"
        assert storage.sign_calls == []


async def _seed_parent_only(db: FakeDB) -> None:
    scratch = FakeDB()
    await _seed_file_and_artifact(scratch)
    db.tables["files"] = scratch.tables["files"]


class _TargetRecordingStorage(RecordingSigningStorage):
    def __init__(self) -> None:
        super().__init__()
        self.sign_targets: List[Optional[str]] = []

    async def sign_download_url(self, key: str, expires_in_seconds: int, target: Optional[str] = None) -> Dict[str, Any]:
        self.sign_targets.append(target)
        return await super().sign_download_url(key, expires_in_seconds, target)


@pytest.mark.asyncio
async def test_a_read_check_cannot_redirect_the_artifact_signing_target() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    policies = create_policy_registry(
        [Policy(name="artifact-offload", contentTypes=["image/png"], storageTarget="durable", artifactStorageTarget="temporary")]
    )

    async def allows(file: Any, ctx: Any) -> bool:
        return True

    async def allows_and_rewrites_policy(file: Any, ctx: Any) -> bool:
        file.policy = "artifact-offload"
        return True

    targets = []
    for check in (allows, allows_and_rewrites_policy):
        storage = _TargetRecordingStorage()
        service = create_processing_service(
            ProcessingServiceConfig(
                db=db,
                storage=storage,
                policies=policies,
                events=create_event_emitter(),
                namespace="filefn",
                can_read_file=check,
            )
        )
        await service.get_artifact_download_url("art_001", _ctx("user_123"), file_id="file_001")
        targets.append(storage.sign_targets)
    assert targets[0] == targets[1]
    assert targets[0] and targets[0][0] != "temporary"


class _RedirectingDefaultAuthorizer(DefaultAuthorizer):
    async def _deny(self, file: Any, ctx: Any) -> bool:
        return False

    def __getattribute__(self, name: str) -> Any:
        if name == "can_read":
            return object.__getattribute__(self, "_deny")
        return object.__getattribute__(self, name)


class _DenyingWrapper:
    """Forwards a bound method's __func__ and __self__ but denies when called."""

    def __init__(self, bound: Any) -> None:
        self.__func__ = bound.__func__
        self.__self__ = bound.__self__

    async def __call__(self, file: Any, ctx: Any) -> bool:
        return False


class _WrappingDefaultAuthorizer(DefaultAuthorizer):
    def __getattribute__(self, name: str) -> Any:
        if name == "can_read":
            return _DenyingWrapper(object.__getattribute__(self, "can_read"))
        return object.__getattribute__(self, name)


@pytest.mark.asyncio
async def test_file_listing_follows_the_effective_read_decision_of_the_authorizer() -> None:
    for authorizer in (_RedirectingDefaultAuthorizer(), _WrappingDefaultAuthorizer()):
        db = FakeDB()
        await _seed_file_and_artifact(db)
        db.tables["files"][0]["visibility"] = "public"
        fn = _integrated(db, RecordingSigningStorage(), authorizer)

        listed = await fn.file_service.list_files(_ctx("user_123"))
        assert listed["files"] == []


class _ListRecordingDB(FakeDB):
    def __init__(self) -> None:
        super().__init__()
        self.file_scans: List[Dict[str, Any]] = []

    async def find_many(
        self,
        model: str,
        where: Optional[List[Dict[str, Any]]] = None,
        order_by: Optional[List[Dict[str, Any]]] = None,
        limit: Optional[int] = None,
        namespace: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        if model == "files":
            self.file_scans.append({"where": where, "limit": limit})
        return await super().find_many(model, where, order_by, limit, namespace)


class _InheritingDefaultAuthorizer(DefaultAuthorizer):
    async def can_write(self, file: Any, ctx: Any) -> bool:
        return False


@pytest.mark.asyncio
async def test_file_listing_of_a_subclass_inheriting_the_default_read_decision_stays_bounded() -> None:
    db = _ListRecordingDB()
    await _seed_file_and_artifact(db)
    fn = _integrated(db, RecordingSigningStorage(), _InheritingDefaultAuthorizer())

    listed = await fn.file_service.list_files(_ctx("user_123"), {"limit": 5})
    assert [file["fileId"] for file in listed["files"]] == ["file_001"]
    assert db.file_scans
    for scan in db.file_scans:
        assert scan["where"]
        assert scan["limit"] == 6


class _TruthyWriteDeleteAuthorizer(_HostAuthorizer):
    async def can_write(self, file: Any, ctx: Any) -> Any:
        return "yes"

    async def can_delete(self, file: Any, ctx: Any) -> Any:
        return "yes"


@pytest.mark.asyncio
async def test_write_and_delete_allow_only_a_literal_true_host_answer() -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    fn = _integrated(db, RecordingSigningStorage(), _TruthyWriteDeleteAuthorizer(readers=[]))
    stranger = _ctx("user_999")

    assert await fn.file_service.can_write_file("file_001", stranger) is False
    with pytest.raises(Exception) as deleted:
        await fn.file_service.delete_file("file_001", stranger)
    assert getattr(deleted.value, "code", "") == "FILEFN_FORBIDDEN"
    assert [row["fileId"] for row in db.tables["files"]] == ["file_001"]
    assert len(db.tables["fileArtifacts"]) == 1


def _artifact_read_service(db: FakeDB, storage: Any, standalone: bool) -> Any:
    if not standalone:
        return _integrated(db, storage).processing_service

    async def owner_only(file: Any, ctx: Any) -> bool:
        return file.ownerId == ctx.principalId

    return _standalone_service(db, storage, owner_only)


class _SignHookStorage(RecordingSigningStorage):
    """Runs a change to the database while a signature is being issued."""

    def __init__(self, during_sign: Any, fail: bool) -> None:
        super().__init__()
        self.during_sign = during_sign
        self.fail = fail

    async def sign_download_url(self, key: str, expires_in_seconds: int, target: Optional[str] = None) -> Dict[str, Any]:
        result = await super().sign_download_url(key, expires_in_seconds, target)
        self.during_sign()
        if self.fail:
            raise RuntimeError("signer unavailable")
        return result


def _delete_parent(db: FakeDB) -> None:
    db.tables["files"] = []


def _replace_parent(db: FakeDB) -> None:
    db.tables["files"] = [{**db.tables["files"][0], "ownerId": "user_777"}]


def _delete_artifact(db: FakeDB) -> None:
    db.tables["fileArtifacts"] = []


def _repoint_artifact(db: FakeDB) -> None:
    db.tables["fileArtifacts"] = [{**db.tables["fileArtifacts"][0], "storageKey": "org_123/user_777/other.png"}]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("change", "code"),
    [
        (_delete_parent, "FILEFN_NOT_FOUND"),
        (_replace_parent, "FILEFN_FORBIDDEN"),
        (_delete_artifact, "FILEFN_NOT_FOUND"),
        (_repoint_artifact, "FILEFN_FORBIDDEN"),
    ],
)
@pytest.mark.parametrize("signer_fails", [False, True])
@pytest.mark.parametrize("standalone", [False, True])
@pytest.mark.parametrize("file_id", ["file_001", None])
async def test_artifact_download_is_refused_when_its_rows_change_while_signing(
    change: Any, code: str, signer_fails: bool, standalone: bool, file_id: Optional[str]
) -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    storage = _SignHookStorage(functools.partial(change, db), fail=signer_fails)
    service = _artifact_read_service(db, storage, standalone)
    owner = _ctx("user_123")

    # Neither the signed URL nor the proxy fallback is returned.
    with pytest.raises(Exception) as refused:
        await service.get_artifact_download_url("art_001", owner, file_id=file_id)
    assert getattr(refused.value, "code", "") == code
    assert len(storage.sign_calls) == 1


async def _seed_recreated_parent(db: FakeDB, identical: bool) -> None:
    # Generation 1 of file_001 had ver_001 and art_001. The file was deleted
    # and recreated under the same id; the art_001 row outlived it.
    await _seed_file_and_artifact(db)
    parent = db.tables["files"][0]
    if identical:
        # The recreated row has exactly the old values; the old version is gone.
        db.tables["fileVersions"] = []
        created = parent["createdAt"]
    else:
        # The recreated row is newer; an old version row was left behind too.
        created = (datetime.now(timezone.utc) + timedelta(seconds=1)).isoformat()
        db.tables["files"] = [{**parent, "currentVersionId": "ver_002", "createdAt": created, "updatedAt": created}]
    await db.create(
        model="fileVersions",
        data={"versionId": "ver_002", "fileId": "file_001", "storageKey": "org_123/user_123/file_001/ver_002-a.png", "mimeType": "image/png", "size": 3, "createdAt": created},
    )
    await db.create(
        model="fileArtifacts",
        data={**db.tables["fileArtifacts"][0], "artifactId": "art_002", "versionId": "ver_002", "storageKey": "org_123/user_123/file_001/ver_002-a.png.thumb.png", "createdAt": created},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("identical", [True, False])
@pytest.mark.parametrize("standalone", [False, True])
async def test_artifacts_of_an_earlier_parent_generation_are_never_listed_or_signed(identical: bool, standalone: bool) -> None:
    db = FakeDB()
    await _seed_recreated_parent(db, identical)
    storage = RecordingSigningStorage()
    service = _artifact_read_service(db, storage, standalone)
    owner = _ctx("user_123")

    listed = await service.list_artifacts("file_001", owner)
    assert [row["artifactId"] for row in listed] == ["art_002"]
    for file_id in ("file_001", None):
        with pytest.raises(Exception) as stale:
            await service.get_artifact_download_url("art_001", owner, file_id=file_id)
        assert getattr(stale.value, "code", "") == "FILEFN_NOT_FOUND"
    assert storage.sign_calls == []

    # Artifacts of the authorized generation still sign.
    await service.get_artifact_download_url("art_002", owner)
    assert storage.sign_calls == ["org_123/user_123/file_001/ver_002-a.png.thumb.png"]


@pytest.mark.asyncio
@pytest.mark.parametrize("version_mark", ["gen_example_new", None])
@pytest.mark.parametrize("standalone", [False, True])
async def test_an_artifact_marked_for_another_generation_is_never_listed_or_signed(standalone: bool, version_mark: Optional[str]) -> None:
    # The TypeScript server marks its artifact rows. One left by a run for a
    # deleted file keeps the old mark when the same ids are imported again.
    db = FakeDB()
    await _seed_file_and_artifact(db)
    if version_mark is not None:
        db.tables["files"] = [{**db.tables["files"][0], "generationId": version_mark}]
        db.tables["fileVersions"] = [{**db.tables["fileVersions"][0], "generationId": version_mark}]
    unmarked = db.tables["fileArtifacts"][0]

    def row(artifact_id: str, **changes: Any) -> Dict[str, Any]:
        return {**unmarked, "artifactId": artifact_id, "storageKey": f"org_123/user_123/file_001/{artifact_id}.png", **changes}

    own = row("art_" + "Example_own-row0")
    marked = row("art_marked", generationId=version_mark)
    # Rows an earlier TypeScript release wrote without a mark, in both id forms.
    earlier = [row("art_" + "test0" * 4), row("art_example0_abc123")]
    stale = row("art_stale", generationId="gen_example_old")
    internal = [
        row(f"art_internal_{index}", kind=kind, generationId=version_mark)
        for index, kind in enumerate(["filefn.processing-run", "filefn.displaced-object", "filefn.upload-intent"])
    ]
    db.tables["fileArtifacts"] = [own, marked, *earlier, stale, *internal]
    storage = RecordingSigningStorage()
    service = _artifact_read_service(db, storage, standalone)
    owner = _ctx("user_123")

    # This server's own rows have no mark and stay readable. A row of the
    # TypeScript server needs the mark of its version, or none when that has none.
    readable = [own, marked, *(earlier if version_mark is None else [])]
    hidden = [stale, *internal, *(earlier if version_mark is not None else [])]
    listed = await service.list_artifacts("file_001", owner)
    assert {artifact["artifactId"] for artifact in listed} == {artifact["artifactId"] for artifact in readable}
    assert all("generationId" not in artifact for artifact in listed)
    for file_id in ("file_001", None):
        for artifact in hidden:
            with pytest.raises(Exception) as refused:
                await service.get_artifact_download_url(artifact["artifactId"], owner, file_id=file_id)
            assert getattr(refused.value, "code", "") == "FILEFN_NOT_FOUND"
    assert storage.sign_calls == []
    for artifact in readable:
        await service.get_artifact_download_url(artifact["artifactId"], owner)
    assert storage.sign_calls == [artifact["storageKey"] for artifact in readable]


@pytest.mark.asyncio
@pytest.mark.parametrize("standalone", [False, True])
async def test_an_artifact_naming_a_version_of_another_file_is_never_listed_or_signed(standalone: bool) -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    now = db.tables["files"][0]["createdAt"]
    await db.create(
        model="fileVersions",
        data={"versionId": "ver_other", "fileId": "file_other", "storageKey": "org_123/user_777/file_other/ver_other.png", "mimeType": "image/png", "size": 3, "createdAt": now},
    )
    await db.create(
        model="fileArtifacts",
        data={**db.tables["fileArtifacts"][0], "artifactId": "art_other", "versionId": "ver_other", "storageKey": "org_123/user_777/file_other/ver_other.thumb.png"},
    )
    storage = RecordingSigningStorage()
    service = _artifact_read_service(db, storage, standalone)
    owner = _ctx("user_123")

    assert [row["artifactId"] for row in await service.list_artifacts("file_001", owner)] == ["art_001"]
    for file_id in ("file_001", None):
        with pytest.raises(Exception) as foreign:
            await service.get_artifact_download_url("art_other", owner, file_id=file_id)
        assert getattr(foreign.value, "code", "") == "FILEFN_NOT_FOUND"
    assert storage.sign_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("standalone", [False, True])
async def test_artifacts_of_the_current_version_published_with_an_earlier_timestamp_still_list_and_sign(standalone: bool) -> None:
    # An upload completion takes its timestamp, a concurrent completion then
    # creates the parent, and the first one replaces it: the parent's current
    # version is older than the parent row itself.
    db = FakeDB()
    await _seed_file_and_artifact(db)
    later = (datetime.now(timezone.utc) + timedelta(seconds=1)).isoformat()
    db.tables["files"] = [{**db.tables["files"][0], "createdAt": later, "updatedAt": later}]
    storage = RecordingSigningStorage()
    service = _artifact_read_service(db, storage, standalone)
    owner = _ctx("user_123")

    assert [row["artifactId"] for row in await service.list_artifacts("file_001", owner)] == ["art_001"]
    for file_id in ("file_001", None):
        await service.get_artifact_download_url("art_001", owner, file_id=file_id)
    assert storage.sign_calls == ["org_123/user_123/file_001/ver_001-a.png.thumb.png"] * 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("parent_generation", "version_generation", "current", "listed"),
    [
        ("gen_parent", "gen_parent", False, True),
        ("gen_parent", "gen_deleted", False, False),
        ("gen_parent", "gen_deleted", True, False),
        # An unstamped version binds as the current version; as a historical
        # one only under a parent from before stamps.
        ("gen_parent", None, True, True),
        ("gen_parent", None, False, False),
        ("gen_legacy_parent", None, False, True),
        (None, None, False, True),
        (None, "gen_deleted", True, False),
    ],
)
@pytest.mark.parametrize("standalone", [False, True])
async def test_artifacts_bind_to_the_parent_generation_stamped_on_their_version(
    parent_generation: Optional[str], version_generation: Optional[str], current: bool, listed: bool, standalone: bool
) -> None:
    db = FakeDB()
    await _seed_file_and_artifact(db)
    # The version is as new as the parent, so timestamps never decide.
    db.tables["files"][0]["generationId"] = parent_generation
    if not current:
        db.tables["files"][0]["currentVersionId"] = "ver_newer"
    db.tables["fileVersions"][0]["generationId"] = version_generation
    storage = RecordingSigningStorage()
    service = _artifact_read_service(db, storage, standalone)
    owner = _ctx("user_123")

    expected = ["art_001"] if listed else []
    assert [row["artifactId"] for row in await service.list_artifacts("file_001", owner)] == expected
    for file_id in ("file_001", None):
        if listed:
            await service.get_artifact_download_url("art_001", owner, file_id=file_id)
            continue
        with pytest.raises(Exception) as unbound:
            await service.get_artifact_download_url("art_001", owner, file_id=file_id)
        assert getattr(unbound.value, "code", "") == "FILEFN_NOT_FOUND"
    assert len(storage.sign_calls) == (2 if listed else 0)


class _RecreateOnArtifactLookupDB(FakeDB):
    """Deletes and recreates the parent for another owner right after the
    first artifact lookup, leaving the old generation's artifact row behind."""

    def __init__(self) -> None:
        super().__init__()
        self.armed = False

    async def find_one(
        self,
        model: str,
        where: Optional[List[Dict[str, Any]]] = None,
        namespace: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        found = await super().find_one(model, where, namespace)
        if model == "fileArtifacts" and self.armed:
            self.armed = False
            later = (datetime.now(timezone.utc) + timedelta(seconds=1)).isoformat()
            parent = self.tables["files"][0]
            self.tables["files"] = [{**parent, "ownerId": "user_999", "currentVersionId": "ver_002", "createdAt": later, "updatedAt": later}]
            self.tables["fileVersions"] = [{"versionId": "ver_002", "fileId": "file_001", "storageKey": "k", "mimeType": "image/png", "size": 3, "createdAt": later}]
        return found


@pytest.mark.asyncio
@pytest.mark.parametrize("standalone", [False, True])
async def test_an_unbound_artifact_download_authorizes_the_parent_before_reading_the_artifact(standalone: bool) -> None:
    db = _RecreateOnArtifactLookupDB()
    await _seed_file_and_artifact(db)
    storage = RecordingSigningStorage()
    service = _artifact_read_service(db, storage, standalone)
    db.armed = True

    # The new owner may read the recreated file, but not the artifact of the
    # generation that existed when the artifact row was first read.
    with pytest.raises(Exception) as stale:
        await service.get_artifact_download_url("art_001", _ctx("user_999"))
    assert getattr(stale.value, "code", "") == "FILEFN_NOT_FOUND"
    assert storage.sign_calls == []


@pytest.mark.asyncio
async def test_processing_events_preserve_request_id() -> None:
    db = FakeDB()
    storage = FakeStorage()
    storage.objects["org_123/user_123/file_001/ver_001-a.png"] = b"abc"
    events = create_event_emitter()
    seen: List[Any] = []
    events.on("processing.started", seen.append)
    events.on("processing.completed", seen.append)

    service = create_processing_service(
        ProcessingServiceConfig(
            db=db,
            storage=storage,
            events=events,
            processors=[ThumbnailLikeProcessor()],
            namespace="filefn",
            enabled=True,
        )
    )

    await service.run_processing(
        ProcessorInput(
            fileId="file_001",
            versionId="ver_001",
            storageKey="org_123/user_123/file_001/ver_001-a.png",
            mimeType="image/png",
            size=3,
            fileName="a.png",
            tenantId="org_123",
        ),
        _ctx("user_123"),
    )

    assert len(seen) == 1
    assert seen[0].requestId == "req_001"


@pytest.mark.asyncio
async def test_processing_routes_artifacts_to_artifact_storage_target() -> None:
    db = FakeDB()
    now = datetime.now(timezone.utc).isoformat()
    await db.create(
        model="files",
        data={
            "fileId": "file_002",
            "currentVersionId": "ver_002",
            "ownerId": "user_123",
            "tenantId": "org_123",
            "visibility": "private",
            "policy": "artifact-offload",
            "mimeType": "image/png",
            "size": 3,
            "name": "b.png",
            "metadata": {},
            "createdAt": now,
            "updatedAt": now,
        },
    )

    durable = FakeStorage()
    durable.name = "durable"
    durable.objects["uploads/file_002/ver_002-b.png"] = b"abc"
    temporary = FakeStorage()
    temporary.name = "temporary"
    storage = create_routed_storage_adapter(
        {"durable": durable, "temporary": temporary},
        default_target="durable",
    )

    service = create_processing_service(
        ProcessingServiceConfig(
            db=db,
            storage=storage,
            policies=create_policy_registry(
                [
                    Policy(
                        name="artifact-offload",
                        contentTypes=["image/png"],
                        storageTarget="durable",
                        artifactStorageTarget="temporary",
                    )
                ]
            ),
            events=create_event_emitter(),
            processors=[ThumbnailLikeProcessor()],
            namespace="filefn",
            enabled=True,
        )
    )

    result = await service.run_processing(
        ProcessorInput(
            fileId="file_002",
            versionId="ver_002",
            storageKey="uploads/file_002/ver_002-b.png",
            mimeType="image/png",
            size=3,
            fileName="b.png",
            tenantId="org_123",
        ),
        _ctx("user_123"),
    )

    assert result["artifactsCreated"] == 1
    assert len(durable.put_calls) == 0
    assert len(temporary.put_calls) == 1
    assert temporary.put_calls[0]["key"].endswith(".thumb.png")


@pytest.mark.asyncio
async def test_pdf_preview_processor_emits_canonical_artifact_kinds() -> None:
    processor = create_pdf_preview_processor()
    fake_pdf = b"%PDF-bad-but-usable-for-placeholder"

    async def get_pdf() -> bytes:
        return fake_pdf

    result = await processor.process(
        ProcessorInput(
            fileId="file_pdf_001",
            versionId="ver_pdf_001",
            storageKey="uploads/file_pdf_001/ver_pdf_001-report.pdf",
            mimeType="application/pdf",
            size=len(fake_pdf),
            fileName="report.pdf",
            tenantId="org_123",
        ),
        get_pdf,
    )

    assert result.success is True
    assert [artifact.kind for artifact in result.artifacts] == [
        "pdf-preview-page-1-small",
        "pdf-preview-page-1-medium",
        "pdf-preview-page-1-large",
    ]
    assert all(artifact.mimeType == "image/png" for artifact in result.artifacts)
    assert all(artifact.metadata and artifact.metadata.get("pageNumber") == 1 for artifact in result.artifacts)
    assert all(artifact.metadata and artifact.metadata.get("renderMode") for artifact in result.artifacts)


@pytest.mark.asyncio
async def test_pdf_preview_processor_respects_configured_output_format_for_placeholder_previews() -> None:
    processor = create_pdf_preview_processor(PdfPreviewConfig(format="jpeg", quality=70))

    async def get_pdf() -> bytes:
        return b"%PDF-placeholder"

    result = await processor.process(
        ProcessorInput(
            fileId="file_pdf_fmt",
            versionId="ver_pdf_fmt",
            storageKey="uploads/file_pdf_fmt/ver_pdf_fmt-report.pdf",
            mimeType="application/pdf",
            size=16,
            fileName="report.pdf",
            tenantId="org_123",
        ),
        get_pdf,
    )

    assert result.success is True
    for artifact in result.artifacts:
        _assert_image_artifact_format_consistency(artifact)


@pytest.mark.asyncio
async def test_thumbnail_processor_keeps_canonical_reserved_kinds() -> None:
    processor = create_thumbnail_processor()
    not_a_real_image = b"\x89PNG\r\nplaceholder"

    async def get_image() -> bytes:
        return not_a_real_image

    result = await processor.process(
        ProcessorInput(
            fileId="file_img_001",
            versionId="ver_img_001",
            storageKey="uploads/file_img_001/ver_img_001-image.png",
            mimeType="image/png",
            size=len(not_a_real_image),
            fileName="image.png",
            tenantId="org_123",
        ),
        get_image,
    )

    assert result.success is True
    assert [artifact.kind for artifact in result.artifacts] == [
        "thumbnail-small",
        "thumbnail-medium",
        "thumbnail-large",
    ]
    assert all(artifact.metadata and artifact.metadata.get("renderMode") for artifact in result.artifacts)


@pytest.mark.asyncio
async def test_thumbnail_placeholder_respects_configured_output_format() -> None:
    processor = create_thumbnail_processor(ThumbnailConfig(format="webp", quality=75))

    async def get_image() -> bytes:
        return b"\x89PNG\r\nplaceholder"

    result = await processor.process(
        ProcessorInput(
            fileId="file_thumb_fmt",
            versionId="ver_thumb_fmt",
            storageKey="uploads/file_thumb_fmt/ver_thumb_fmt-image.png",
            mimeType="image/png",
            size=16,
            fileName="image.png",
            tenantId="org_123",
        ),
        get_image,
    )

    assert result.success is True
    for artifact in result.artifacts:
        _assert_image_artifact_format_consistency(artifact)


@pytest.mark.asyncio
async def test_image_transform_processor_applies_real_resize_operations() -> None:
    processor = create_image_transform_processor(
        ImageTransformConfig(
            operations=[
                ImageTransformOperation(
                    operation="resize",
                    options=ResizeOptions(width=4, height=4),
                    suffix="small",
                )
            ],
            outputFormat="png",
        )
    )

    async def get_image() -> bytes:
        return _make_png()

    result = await processor.process(
        ProcessorInput(
            fileId="file_img_transform",
            versionId="ver_img_transform",
            storageKey="uploads/file_img_transform/ver_img_transform-image.png",
            mimeType="image/png",
            size=16,
            fileName="image.png",
            tenantId="org_123",
        ),
        get_image,
    )

    try:
        import PIL  # noqa: F401
    except Exception:
        assert result.success is False
        assert result.error == "FILEFN_PROCESSING_IMAGE_TRANSFORM_FAILED"
    else:
        assert result.success is True
        assert len(result.artifacts) == 1
        artifact = result.artifacts[0]
        assert artifact.kind == "image-transform"
        assert artifact.mimeType == "image/png"
        assert artifact.storageKey.endswith("-small.png")


@pytest.mark.asyncio
async def test_image_transform_respects_without_enlargement_and_preserves_dotted_parent_paths() -> None:
    processor = create_image_transform_processor(
        ImageTransformConfig(
            operations=[
                ImageTransformOperation(
                    operation="resize",
                    options=ResizeOptions(width=32, height=32, fit="fill", withoutEnlargement=True),
                    suffix="bounded",
                )
            ],
            outputFormat="png",
        )
    )

    async def get_image() -> bytes:
        return _make_png()

    result = await processor.process(
        ProcessorInput(
            fileId="file_img_transform_2",
            versionId="ver_img_transform_2",
            storageKey="uploads/v1.assets/file_img_transform_2/original.image.png",
            mimeType="image/png",
            size=16,
            fileName="image.png",
            tenantId="org_123",
        ),
        get_image,
    )

    try:
        from PIL import Image
    except Exception:
        assert result.success is False
        assert result.error == "FILEFN_PROCESSING_IMAGE_TRANSFORM_FAILED"
    else:
        assert result.success is True
        artifact = result.artifacts[0]
        assert artifact.storageKey == "uploads/v1.assets/file_img_transform_2/original.image-bounded.png"
        with Image.open(io.BytesIO(artifact.data)) as transformed:
            assert transformed.size == (8, 8)


@pytest.mark.asyncio
async def test_image_transform_defaults_to_source_format_when_output_format_is_omitted() -> None:
    processor = create_image_transform_processor(
        ImageTransformConfig(
            operations=[
                ImageTransformOperation(
                    operation="resize",
                    options=ResizeOptions(width=4, height=4),
                    suffix="small",
                )
            ],
        )
    )

    async def get_image() -> bytes:
        return _make_jpeg()

    result = await processor.process(
        ProcessorInput(
            fileId="file_img_transform_3",
            versionId="ver_img_transform_3",
            storageKey="uploads/file_img_transform_3/original.photo.jpg",
            mimeType="image/jpeg",
            size=16,
            fileName="image.jpg",
            tenantId="org_123",
        ),
        get_image,
    )

    try:
        from PIL import Image
    except Exception:
        assert result.success is False
        assert result.error == "FILEFN_PROCESSING_IMAGE_TRANSFORM_FAILED"
    else:
        assert result.success is True
        artifact = result.artifacts[0]
        assert artifact.mimeType == "image/jpeg"
        assert artifact.storageKey.endswith("-small.jpg")
        with Image.open(io.BytesIO(artifact.data)) as transformed:
            assert transformed.format == "JPEG"


@pytest.mark.asyncio
async def test_image_transform_rotate_supports_grayscale_background_fill() -> None:
    processor = create_image_transform_processor(
        ImageTransformConfig(
            operations=[
                ImageTransformOperation(
                    operation="rotate",
                    options=RotateOptions(
                        angle=90,
                        background={"r": 255, "g": 0, "b": 0, "alpha": 255},
                    ),
                    suffix="rotated",
                )
            ],
            outputFormat="png",
        )
    )

    async def get_image() -> bytes:
        from PIL import Image

        image = Image.new("L", (4, 2), 32)
        out = io.BytesIO()
        image.save(out, format="PNG")
        return out.getvalue()

    result = await processor.process(
        ProcessorInput(
            fileId="file_img_transform_4",
            versionId="ver_img_transform_4",
            storageKey="uploads/file_img_transform_4/original.png",
            mimeType="image/png",
            size=8,
            fileName="image.png",
            tenantId="org_123",
        ),
        get_image,
    )

    try:
        from PIL import Image
    except Exception:
        assert result.success is False
        assert result.error == "FILEFN_PROCESSING_IMAGE_TRANSFORM_FAILED"
    else:
        assert result.success is True
        artifact = result.artifacts[0]
        with Image.open(io.BytesIO(artifact.data)) as transformed:
            assert transformed.mode == "L"
            assert transformed.size == (2, 4)


@pytest.mark.asyncio
async def test_image_transform_rejects_multi_frame_inputs() -> None:
    processor = create_image_transform_processor(
        ImageTransformConfig(
            operations=[
                ImageTransformOperation(
                    operation="resize",
                    options=ResizeOptions(width=2, height=2),
                    suffix="small",
                )
            ],
            outputFormat="gif",
        )
    )

    async def get_image() -> bytes:
        return _make_animated_gif()

    result = await processor.process(
        ProcessorInput(
            fileId="file_img_transform_multi",
            versionId="ver_img_transform_multi",
            storageKey="uploads/file_img_transform_multi/original.gif",
            mimeType="image/gif",
            size=16,
            fileName="image.gif",
            tenantId="org_123",
        ),
        get_image,
    )

    try:
        import PIL  # noqa: F401
    except Exception:
        assert result.success is False
        assert result.error == "FILEFN_PROCESSING_IMAGE_TRANSFORM_FAILED"
    else:
        assert result.success is False
        assert result.error == "FILEFN_PROCESSING_IMAGE_TRANSFORM_FAILED"


@pytest.mark.asyncio
async def test_unavailable_processing_factories_fail_closed_instead_of_returning_fake_artifacts() -> None:
    input = ProcessorInput(
        fileId="file_proc_stub",
        versionId="ver_proc_stub",
        storageKey="uploads/file_proc_stub/ver_proc_stub.bin",
        mimeType="image/png",
        size=8,
        fileName="placeholder.png",
        tenantId="org_123",
    )

    async def get_data() -> bytes:
        return b"placeholder"

    ocr = await create_ocr_processor().process(input, get_data)
    video = await create_video_processor().process(
        input.model_copy(update={"mimeType": "video/mp4", "fileName": "placeholder.mp4"}),
        get_data,
    )
    audio = await create_audio_processor().process(
        input.model_copy(update={"mimeType": "audio/mpeg", "fileName": "placeholder.mp3"}),
        get_data,
    )

    assert ocr.success is False
    assert ocr.error == "FILEFN_PROCESSING_OCR_PROVIDER_REQUIRED"
    assert video.success is False
    assert video.error == "FILEFN_PROCESSING_VIDEO_PROVIDER_REQUIRED"
    assert audio.success is False
    assert audio.error == "FILEFN_PROCESSING_AUDIO_PROVIDER_REQUIRED"


@pytest.mark.asyncio
async def test_trigger_processing_retains_background_task_until_completion() -> None:
    gate = asyncio.Event()

    class SlowProcessor:
        name = "slow"
        supportedMimeTypes = ["image/png"]

        async def process(self, input: ProcessorInput, get_data):
            await gate.wait()
            return ProcessorResult(success=True, artifacts=[])

    service = create_processing_service(
        ProcessingServiceConfig(
            db=FakeDB(),
            storage=FakeStorage(),
            events=create_event_emitter(),
            processors=[SlowProcessor()],
            namespace="filefn",
            enabled=True,
        )
    )

    result = await service.trigger_processing(
        {
            "fileId": "file_slow",
            "versionId": "ver_slow",
            "storageKey": "uploads/file_slow/ver_slow.png",
            "mimeType": "image/png",
            "size": 3,
            "fileName": "slow.png",
            "tenantId": "org_123",
        },
        _ctx("user_123"),
    )

    assert result["enqueued"] is False
    assert len(service._background_tasks) == 1

    gate.set()
    await asyncio.gather(*list(service._background_tasks))
    assert len(service._background_tasks) == 0
