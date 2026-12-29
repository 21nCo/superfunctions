from __future__ import annotations

from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest

from filefn.server import FileFnConfig, create_event_emitter, create_file_fn
from filefn.server.processing.service import ProcessingServiceConfig, create_processing_service

SOURCE_OBJECT = "org_123/user_123/file_001/ver_001-a.png"
CREATED_AT = "2026-01-01T00:00:00+00:00"


# Doubles kept local (not imported from test_processing) so the copied tests
# also run under the release verify's `pytest --import-mode=importlib -o pythonpath=`.
class FakeDB:
    """A read-only store of one private file of user_123, its version and one unmarked artifact row."""

    def __init__(self) -> None:
        stored = {"mimeType": "image/png", "size": 3, "createdAt": CREATED_AT}
        file = {"fileId": "file_001", "currentVersionId": "ver_001", "ownerId": "user_123", "tenantId": "org_123"}
        ids = {"fileId": "file_001", "versionId": "ver_001"}
        self.tables: Dict[str, List[Dict[str, Any]]] = {
            "files": [
                {
                    **stored,
                    **file,
                    "visibility": "private",
                    "policy": "user-avatar",
                    "name": "a.png",
                    "metadata": {},
                    "updatedAt": CREATED_AT,
                }
            ],
            "fileVersions": [{**stored, **ids, "storageKey": SOURCE_OBJECT}],
            "fileArtifacts": [
                {
                    **stored,
                    **ids,
                    "artifactId": "art_001",
                    "kind": "thumbnail-small",
                    "storageKey": f"{SOURCE_OBJECT}.thumb.png",
                    "metadata": {},
                }
            ],
        }

    async def find_many(
        self,
        model: str,
        where: Optional[List[Dict[str, Any]]] = None,
        order_by: Optional[List[Dict[str, Any]]] = None,
        limit: Optional[int] = None,
        namespace: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        def matches(row: Dict[str, Any], clause: Dict[str, Any]) -> bool:
            stored = row.get(clause["field"])
            if clause["operator"] == "is_null":
                return stored is None
            assert clause["operator"] == "eq", "FakeDB supports only eq and is_null operators"
            # As in SQL, eq never matches null.
            return stored is not None and stored == clause["value"]

        rows = [dict(row) for row in self.tables.get(model, []) if all(matches(row, clause) for clause in where or [])]
        for order in reversed(order_by or []):
            rows.sort(key=lambda row: str(row.get(order["field"])), reverse=order.get("direction") == "desc")
        return rows[:limit]

    async def find_one(
        self, model: str, where: Optional[List[Dict[str, Any]]] = None, namespace: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        rows = await self.find_many(model, where, limit=1)
        return rows[0] if rows else None


class RecordingSigningStorage:
    name = "fake"
    capabilities = {"signedDownloadUrls": True}

    def __init__(self) -> None:
        self.sign_calls: List[str] = []

    async def sign_download_url(self, key: str, expires_in_seconds: int, target: Optional[str] = None) -> Dict[str, Any]:
        self.sign_calls.append(key)
        return {"url": f"https://download.local/{key}", "headers": {}}


def _artifact_read_service(db: FakeDB, storage: RecordingSigningStorage, standalone: bool) -> Any:
    if not standalone:
        return create_file_fn(FileFnConfig(db=db, storage=storage)).processing_service

    async def owner_only(file: Any, ctx: Any) -> bool:
        return file.ownerId == ctx.principalId

    return create_processing_service(
        ProcessingServiceConfig(
            db=db,
            storage=storage,
            events=create_event_emitter(),
            processors=[],
            namespace="filefn",
            enabled=True,
            can_read_file=owner_only,
        )
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("version_mark", ["gen_example_new", None])
@pytest.mark.parametrize("standalone", [False, True])
async def test_an_artifact_marked_for_another_generation_is_never_listed_or_signed(standalone: bool, version_mark: Optional[str]) -> None:
    # The TypeScript server marks its artifact rows. One left by a run for a
    # deleted file keeps the old mark when the same ids are imported again.
    db = FakeDB()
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
    owner = SimpleNamespace(principalId="user_123", tenantId="org_123", requestId="req_001")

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
