from __future__ import annotations

from typing import Any, Dict, Optional

import pytest
from test_processing import (
    FakeDB,
    RecordingSigningStorage,
    _artifact_read_service,
    _ctx,
    _seed_file_and_artifact,
)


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
