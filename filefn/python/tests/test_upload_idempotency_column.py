import asyncio
import hashlib
import json
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from superfunctions.db.types import UpdateManyParams
from test_upload_flow import FakeDB, _ctx, _make_service

from filefn.server import errors
from filefn.server.policies import Policy
from filefn.server.schema import FileFnSchemaOptions, get_schema
from filefn.server.upload_sessions.service import CreateSessionInput

CASES = json.loads(
    (Path(__file__).parent / "fixtures" / "upload_idempotency_rows.json").read_text(encoding="utf-8")
)["cases"]
FIXTURE_CASES = [pytest.param(case, id=case["name"]) for case in CASES]
EXPIRED_AT = "2000-01-01T00:00:00.000Z"


def _sha256(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _fixture_row(case):
    values = {
        "<scoped>": "idem_" + _sha256(case["scopedKeyOf"]),
        "<payload>": _sha256(case["payloadOf"]),
    }
    return {
        field: values.get(value, value) if isinstance(value, str) else value
        for field, value in case["row"].items()
    }


def _request(key):
    return CreateSessionInput(
        policy="user-avatar", fileName="a.png", size=3, mimeType="image/png", idempotencyKey=key
    )


def _ago(seconds):
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat()


def _use_legacy_column(row, key):
    row.update(scopedIdempotencyKey=None, idempotencyKey=key)


class UniqueSessionDB(FakeDB):
    async def create(self, model, data, namespace=None):
        if model == "uploadSessions":
            # Enforce the two independent unique indexes in the in-memory test adapter.
            for field in ("idempotencyKey", "scopedIdempotencyKey"):
                value = data.get(field)
                assert value is None or all(
                    row.get(field) != value for row in self.tables.get(model, [])
                )
        return await super().create(model, data, namespace)

    async def update_many(self, **kwargs):
        # The shared adapters validate their parameters, so an incomplete clause fails here too.
        params = UpdateManyParams(**kwargs)
        where = [clause.model_dump() for clause in params.where]
        rows = [row for row in self._table(params.model) if self._matches(row, where)]
        for row in rows:
            row.update(params.data)
        return len(rows)


@pytest.fixture
def uploads():
    db = UniqueSessionDB()
    service = _make_service(db=db, chunk_size=8388608)
    service.policies.register(Policy(name="doc", contentTypes=["text/plain"], visibility="private"))
    return db, service


async def _store_upload(uploads, case, status, expired, version_file, current_version=None):
    """Stores the case's row in `status`, and its version under `version_file` when one is given."""
    db, service = uploads
    row = _fixture_row(case)
    row["status"] = status
    if expired:
        row["expiresAt"] = EXPIRED_AT
    await db.create("uploadSessions", row)
    if version_file:
        await db.create("fileVersions", {"versionId": row["completionVersionId"], "fileId": version_file})
        await db.create("files", {
            "fileId": version_file,
            "ownerId": row["ownerId"],
            "tenantId": row["tenantId"],
            "currentVersionId": current_version or row["completionVersionId"],
        })
    ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])

    async def init(**changes):
        request = {**case["request"], **changes}
        return await service.create_session(CreateSessionInput(**request, idempotencyKey=case["key"]), ctx)

    return init, row


def test_schema_has_nullable_bounded_unique_scoped_column():
    schema = get_schema(FileFnSchemaOptions(namespace="testfiles"))
    sessions = next(table for table in schema.schemas if table.modelName == "uploadSessions")
    assert schema.version == 3
    assert sessions.fields["scopedIdempotencyKey"].model_dump() == {
        "type": "string", "required": False, "unique": True, "maxLength": 80
    }
    assert any(
        index.model_dump() == {
            "name": "testfiles_sessions_scoped_idem_idx",
            "fields": ["scopedIdempotencyKey"],
            "unique": True,
        }
        for index in sessions.indexes
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("case", FIXTURE_CASES)
async def test_python_replays_typescript_fixture_row(uploads, case):
    db, service = uploads
    row = await db.create("uploadSessions", _fixture_row(case))
    ids = {"fileId": row["fileId"], "versionId": row["completionVersionId"]}
    await db.create("files", {"fileId": ids["fileId"], "currentVersionId": ids["versionId"]})
    await db.create("fileVersions", ids)
    ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])
    request = CreateSessionInput(**case["request"], idempotencyKey=case["key"])

    replay = await service.create_session(request, ctx)
    assert replay["uploadSessionId"] == row["uploadSessionId"]
    assert replay["status"] == "completed"
    assert {field: replay[field] for field in ids} == ids
    assert await service.complete_session(replay["uploadSessionId"], ctx) == ids
    with pytest.raises(errors.FileFnError) as conflict:
        await service.create_session(request.model_copy(update={"size": request.size + 1}), ctx)
    assert (conflict.value.status_code, conflict.value.code) == (409, "FILEFN_IDEMPOTENCY_CONFLICT")
    assert len(db.tables["uploadSessions"]) == 1
    assert db.tables["fileVersions"] == [ids]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", FIXTURE_CASES)
async def test_python_completed_rows_match_typescript_fixture_expectations(uploads, case):
    db, service = uploads
    ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])
    request = CreateSessionInput(**case["request"], idempotencyKey=case["key"])
    created = await service.create_session(request, ctx)
    session_id = created["uploadSessionId"]
    await service.record_proxy_part(session_id, 1, b"hello", ctx)
    completed = await service.complete_session(session_id, ctx)

    row, = db.tables["uploadSessions"]
    expected = _fixture_row(case)
    assert row["scopedIdempotencyKey"] == "idem_" + _sha256(case["scopedKeyOf"])
    assert row["idempotencyKey"] is None
    if expected["idempotencyKey"] is not None:
        _use_legacy_column(row, expected["idempotencyKey"])
    for field in (
        "policy", "status", "fileId", "fileName", "size", "mimeType", "ownerId", "tenantId",
        "scopedIdempotencyKey", "idempotencyKey", "idempotencyPayloadHash",
    ):
        assert row[field] == expected[field]
    assert row["completionVersionId"] == completed["versionId"]
    assert (await service.create_session(request, ctx))["uploadSessionId"] == session_id


@pytest.mark.asyncio
async def test_legacy_key_equal_to_scoped_value_does_not_block_other_callers(uploads):
    db, service = uploads
    alice = _ctx("alice", "test-tenant")
    bob = _ctx("bob", "test-tenant")
    other_tenant = _ctx("alice", "other-tenant")
    request = _request("test-shared-key")
    raw = "idem_" + _sha256('["alice","test-tenant","test-shared-key"]')
    legacy = await service.create_session(_request(raw), bob)
    _use_legacy_column(db.tables["uploadSessions"][0], raw)

    sessions = await asyncio.gather(
        *(service.create_session(request, ctx) for ctx in (alice, bob, other_tenant))
    )
    assert len({session["uploadSessionId"] for session in [legacy, *sessions]}) == 4
    assert await service.create_session(request, alice) == sessions[0]
    assert await service.create_session(_request(raw), bob) == legacy


@pytest.mark.asyncio
async def test_own_raw_key_equal_to_scoped_value_replays_a_distinct_session(uploads):
    db, service = uploads
    ctx = _ctx()
    request = _request("test-first-key")
    first = await service.create_session(request, ctx)
    raw_request = _request(db.tables["uploadSessions"][0]["scopedIdempotencyKey"])
    second = await service.create_session(raw_request, ctx)
    assert second["uploadSessionId"] != first["uploadSessionId"]
    _use_legacy_column(db.tables["uploadSessions"][1], raw_request.idempotencyKey)
    assert await service.create_session(request, ctx) == first
    assert await service.create_session(raw_request, ctx) == second


@pytest.mark.asyncio
async def test_expired_completed_legacy_key_is_cleared_and_publication_is_kept(uploads):
    db, service = uploads
    for case in CASES:
        row = _fixture_row(case)
        row["expiresAt"] = EXPIRED_AT
        await db.create("uploadSessions", row)
        await db.create("fileVersions", {"versionId": row["completionVersionId"], "fileId": row["fileId"]})
    current, *legacy = db.tables["uploadSessions"]
    new_hash = current["idempotencyPayloadHash"]
    versions = deepcopy(db.tables["fileVersions"])

    for case, row in zip(CASES[1:], legacy, strict=True):
        request = CreateSessionInput(**case["request"], idempotencyKey=case["key"])
        ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])
        replay = await service.create_session(request, ctx)
        assert replay["uploadSessionId"] == row["uploadSessionId"]
        assert replay["versionId"] == row["completionVersionId"]

    for _ in range(2):
        assert await service.garbage_collect_expired_sessions() == {
            "deletedSessions": 0, "preservedCompletedSessions": len(CASES)
        }
    assert current["idempotencyPayloadHash"] == new_hash
    assert all(row["idempotencyKey"] is None and row["idempotencyPayloadHash"] is None for row in legacy)
    assert db.tables["fileVersions"] == versions
    case = CASES[-1]
    request = CreateSessionInput(**case["request"], idempotencyKey=case["key"])
    ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])
    fresh = await service.create_session(request, ctx)
    assert fresh["uploadSessionId"] != legacy[-1]["uploadSessionId"]


@pytest.mark.asyncio
async def test_expired_unfinished_raw_key_still_replays_until_sweep(uploads):
    db, service = uploads
    case = CASES[-1]
    request = CreateSessionInput(**case["request"], idempotencyKey=case["key"])
    ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])
    created = await service.create_session(request, ctx)
    row, = db.tables["uploadSessions"]
    _use_legacy_column(row, request.idempotencyKey)
    row["expiresAt"] = EXPIRED_AT

    with pytest.raises(errors.FileFnError) as conflict:
        await service.create_session(request.model_copy(update={"size": request.size + 1}), ctx)
    assert (conflict.value.status_code, conflict.value.code) == (409, "FILEFN_IDEMPOTENCY_CONFLICT")
    replay = await service.create_session(request, ctx)
    assert replay["uploadSessionId"] == created["uploadSessionId"]
    assert replay["expiresAt"] == EXPIRED_AT
    assert db.tables["uploadSessions"] == [row]

    assert (await service.garbage_collect_expired_sessions())["deletedSessions"] == 1
    fresh = await service.create_session(request, ctx)
    assert fresh["uploadSessionId"] != created["uploadSessionId"]


@pytest.mark.asyncio
@pytest.mark.parametrize("version_stored", [True, False], ids=["version stored", "no version"])
@pytest.mark.parametrize("expired", [False, True], ids=["live", "expired"])
@pytest.mark.parametrize("case", FIXTURE_CASES)
async def test_publishing_session_keeps_its_key_and_answers_retryable(uploads, case, expired, version_stored):
    db, _ = uploads
    # As TypeScript leaves a replacement whose publication stopped before the file pointer moved.
    init, row = await _store_upload(
        uploads, case, "publishing", expired, case["row"]["fileId"] if version_stored else None, "test-previous-version"
    )
    before = deepcopy(db.tables)

    for _ in range(2):
        with pytest.raises(errors.FileFnError) as in_flight:
            await init()
        assert (in_flight.value.status_code, in_flight.value.code) == (409, "FILEFN_UPLOAD_COMPLETION_IN_PROGRESS")
        assert in_flight.value.details == {"retryable": True}
    with pytest.raises(errors.FileFnError) as conflict:
        await init(size=row["size"] + 1)
    assert (conflict.value.status_code, conflict.value.code) == (409, "FILEFN_IDEMPOTENCY_CONFLICT")
    assert len(db.tables["uploadSessions"]) == 1
    assert db.tables == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "version_file"),
    [
        ("in_progress", CASES[1]["row"]["fileId"]),
        ("in_progress", "test-other-file"),
        ("in_progress", None),
        ("completing", CASES[1]["row"]["fileId"]),
    ],
    ids=["version stored", "version of another file", "no version", "completing"],
)
async def test_expired_transitional_key_is_released_unless_completed_or_publishing(uploads, status, version_file):
    db, _ = uploads
    init, row = await _store_upload(uploads, CASES[1], status, True, version_file)
    before = deepcopy(db.tables)

    fresh = await init()
    old, created = db.tables["uploadSessions"]
    assert fresh["uploadSessionId"] == created["uploadSessionId"] != row["uploadSessionId"]
    assert created["status"] == "pending"
    assert [old] == before["uploadSessions"]
    for model in ("files", "fileVersions"):
        assert db.tables.get(model, []) == before.get(model, [])
    assert (await init())["uploadSessionId"] == fresh["uploadSessionId"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("case", "expired"),
    [
        pytest.param(case, expired, id=f"{case['name']}, {'expired' if expired else 'live'}")
        for case in CASES
        for expired in (False, True)
        # An expired 0.7/0.8 row is released (see the test above).
        if not (expired and case is CASES[1])
    ],
)
async def test_completing_session_is_given_back_without_a_status(uploads, case, expired):
    db, _ = uploads
    init, row = await _store_upload(uploads, case, "completing", expired, None)
    before = deepcopy(db.tables)

    assert await init() == {
        **{field: row[field] for field in (
            "uploadSessionId", "fileId", "uploadMode", "chunkSizeBytes", "totalParts", "expiresAt"
        )},
        "warnings": [],
    }
    assert db.tables == before


@pytest.mark.asyncio
@pytest.mark.parametrize("publication", [{"fileDeleted": True}, {"fileDeletedAt": EXPIRED_AT}])
@pytest.mark.parametrize("mark_during_lookup", [False, True])
async def test_retry_refuses_completed_session_marked_by_file_deletion(
    uploads, publication, mark_during_lookup, monkeypatch
):
    db, service = uploads
    case = CASES[0]
    row = _fixture_row(case)
    row["completionPublication"] = {} if mark_during_lookup else publication
    await db.create("uploadSessions", row)
    # TypeScript can mark the session before removing its version.
    await db.create("fileVersions", {"versionId": row["completionVersionId"], "fileId": row["fileId"]})
    ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])
    request = CreateSessionInput(**case["request"], idempotencyKey=case["key"])

    if mark_during_lookup:
        find_one = db.find_one

        async def find_one_and_mark_deleted(model, where=None, namespace=None):
            found = await find_one(model, where, namespace)
            if model == "fileVersions":
                db.tables["uploadSessions"][0]["completionPublication"] = publication
            return found

        monkeypatch.setattr(db, "find_one", find_one_and_mark_deleted)

    with pytest.raises(errors.FileFnError) as deleted:
        await service.create_session(request, ctx)
    assert (deleted.value.status_code, deleted.value.code) == (409, "FILEFN_UPLOAD_ALREADY_COMPLETED")
    assert len(db.tables["uploadSessions"]) == 1


@pytest.mark.asyncio
async def test_retry_refuses_python_publication_after_unmarked_file_deletion(uploads):
    db, service = uploads
    ctx = _ctx()
    request = _request("test-deleted-publication")
    created = await service.create_session(request, ctx)
    session_id = created["uploadSessionId"]
    await service.record_proxy_part(session_id, 1, b"abc", ctx)
    completed = await service.complete_session(session_id, ctx)
    replay = await service.create_session(request, ctx)
    assert (replay["uploadSessionId"], replay["versionId"]) == (session_id, completed["versionId"])

    # TypeScript removes the file and its versions but only marks sessions with a publication record.
    row, = db.tables["uploadSessions"]
    assert row.get("completionPublication") is None
    where = [{"field": "fileId", "operator": "eq", "value": completed["fileId"]}]
    assert await db.delete_many("fileVersions", where) == 1
    assert await db.delete("files", where) is not None

    with pytest.raises(errors.FileFnError) as deleted:
        await service.create_session(request, ctx)
    assert (deleted.value.status_code, deleted.value.code) == (409, "FILEFN_UPLOAD_ALREADY_COMPLETED")
    assert db.tables["uploadSessions"] == [row]


@pytest.mark.asyncio
async def test_legacy_python_fingerprint_is_still_read(uploads):
    db, service = uploads
    request = _request("test-earlier-python-key").model_copy(
        update={"metadata": {"name": "example", "number": 2**53 + 1}}
    )
    ctx = _ctx()
    first = await service.create_session(request, ctx)
    row, = db.tables["uploadSessions"]
    _use_legacy_column(row, row["scopedIdempotencyKey"])
    row["idempotencyPayloadHash"] = _sha256(
        '{"fid": null, "fn": "a.png", "md": {"name": "example", "number": 9007199254740993}, "mt": "image/png", '
        '"p": "user-avatar", "pr": "user_123", "s": 3, "tn": "org_123"}'
    )
    assert await service.create_session(request, ctx) == first
    reordered = request.model_copy(update={"metadata": {"number": 2**53 + 1, "name": "example"}})
    assert await service.create_session(reordered, ctx) == first


@pytest.mark.asyncio
async def test_pending_typescript_admission_is_not_replayed_as_a_raw_key(uploads):
    db, service = uploads
    case = CASES[1]
    row = _fixture_row(case)
    row.update(admission="pending", status="pending", createdAt=_ago(0))
    await db.create("uploadSessions", row)
    ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])
    request = CreateSessionInput(**case["request"], idempotencyKey=case["key"])

    with pytest.raises(errors.FileFnError) as pending:
        await service.create_session(request, ctx)
    assert pending.value.code == "FILEFN_UPLOAD_COMPLETION_IN_PROGRESS"
    raw_request = request.model_copy(update={"idempotencyKey": row["idempotencyKey"]})
    created = await service.create_session(raw_request, ctx)
    assert created["uploadSessionId"] != row["uploadSessionId"]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", FIXTURE_CASES[:2])
@pytest.mark.parametrize(
    ("age", "changes", "recovered"),
    [
        (5, {}, False),
        (60, {}, True),
        (5, {"status": "in_progress"}, True),
        (5, {"completionClaim": "test-claim"}, True),
    ],
    ids=["in flight", "abandoned", "has parts", "is completing"],
)
async def test_retry_recovers_an_abandoned_typescript_admission(uploads, case, age, changes, recovered):
    db, service = uploads
    row = _fixture_row(case)
    row.update({"admission": "pending", "status": "pending", "createdAt": _ago(age), **changes})
    await db.create("uploadSessions", row)
    ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])
    request = CreateSessionInput(**case["request"], idempotencyKey=case["key"])

    if recovered:
        for _ in range(2):
            assert (await service.create_session(request, ctx))["uploadSessionId"] == row["uploadSessionId"]
    else:
        with pytest.raises(errors.FileFnError) as pending:
            await service.create_session(request, ctx)
        assert pending.value.details["retryable"] is True
    stored, = db.tables["uploadSessions"]
    assert stored["admission"] == (None if recovered else "pending")


@pytest.mark.asyncio
async def test_retry_does_not_recover_an_admission_withdrawn_meanwhile(uploads):
    db, service = uploads
    case = CASES[0]
    row = _fixture_row(case)
    row.update(admission="pending", status="pending", createdAt=_ago(60))
    await db.create("uploadSessions", row)
    update_many = db.update_many

    async def withdraw_first(**kwargs):
        db.tables["uploadSessions"][0].update(status="aborted", scopedIdempotencyKey=None, admission=None)
        return await update_many(**kwargs)

    db.update_many = withdraw_first
    ctx = _ctx(case["caller"]["principalId"], case["caller"]["tenantId"])
    request = CreateSessionInput(**case["request"], idempotencyKey=case["key"])
    with pytest.raises(errors.FileFnError) as pending:
        await service.create_session(request, ctx)
    assert pending.value.code == "FILEFN_UPLOAD_COMPLETION_IN_PROGRESS"


@pytest.mark.asyncio
async def test_large_metadata_integers_use_the_typescript_fingerprint(uploads):
    db, service = uploads
    metadata = {"id": 9007199254740993, "list": [10**21, 7], "over": 10**400}
    request = _request("test-large-integers").model_copy(update={"metadata": metadata})
    created = await service.create_session(request, _ctx())
    row, = db.tables["uploadSessions"]
    # JSON.stringify(JSON.parse(body)) of the same metadata.
    assert row["idempotencyPayloadHash"] == _sha256(
        '{"p":"user-avatar","fn":"a.png","s":3,"mt":"image/png",'
        '"md":{"id":9007199254740992,"list":[1e+21,7],"over":null},"pr":"user_123","tn":"org_123"}'
    )
    assert row["metadata"] == metadata
    assert await service.create_session(request, _ctx()) == created


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("original", "different"),
    [(2**53, 2**53 + 1), (2**53 + 1, 2**53), (-(2**53 + 4), -(2**53 + 5))],
)
async def test_replay_checks_exact_stored_integers_when_the_shared_fingerprint_rounds(uploads, original, different):
    db, service = uploads
    ctx = _ctx()
    metadata = {"entries": [{"number": original}]}
    request = _request("test-rounded-integers").model_copy(update={"metadata": metadata})
    created = await service.create_session(request, ctx)
    other = request.model_copy(update={"metadata": {"entries": [{"number": different}]}})

    with pytest.raises(errors.FileFnError) as conflict:
        await service.create_session(other, ctx)
    assert (conflict.value.status_code, conflict.value.code) == (409, "FILEFN_IDEMPOTENCY_CONFLICT")
    assert await service.create_session(request, ctx) == created
    row, = db.tables["uploadSessions"]
    assert row["metadata"] == metadata


@pytest.mark.asyncio
async def test_large_metadata_integer_replays_after_json_array_round_trip(uploads):
    db, service = uploads
    ctx = _ctx()
    request = _request("test-json-arrays").model_copy(
        update={"metadata": {"entries": ({"number": 2**53 + 1},)}}
    )
    created = await service.create_session(request, ctx)
    row, = db.tables["uploadSessions"]
    row["metadata"] = json.loads(json.dumps(row["metadata"]))

    assert await service.create_session(request, ctx) == created
    different = request.model_copy(update={"metadata": {"entries": ({"number": 2**53},)}})
    with pytest.raises(errors.FileFnError) as conflict:
        await service.create_session(different, ctx)
    assert (conflict.value.status_code, conflict.value.code) == (409, "FILEFN_IDEMPOTENCY_CONFLICT")


@pytest.mark.asyncio
async def test_new_fingerprint_refuses_reordered_metadata(uploads):
    db, service = uploads
    ctx = _ctx()
    metadata = {"name": "example", "count": 1}
    request = _request("test-ordered-metadata").model_copy(update={"metadata": metadata})
    created = await service.create_session(request, ctx)
    reordered = request.model_copy(update={"metadata": {"count": 1, "name": "example"}})

    with pytest.raises(errors.FileFnError) as conflict:
        await service.create_session(reordered, ctx)
    assert (conflict.value.status_code, conflict.value.code) == (409, "FILEFN_IDEMPOTENCY_CONFLICT")
    assert await service.create_session(request, ctx) == created
    row, = db.tables["uploadSessions"]
    assert list(row["metadata"].items()) == list(metadata.items())


@pytest.mark.asyncio
async def test_explicit_null_file_id_uses_the_typescript_fingerprint(uploads):
    db, service = uploads
    ctx = _ctx()
    omitted = _request("test-generated-file-id")
    explicit = omitted.model_copy(update={"fileId": None})
    created = await service.create_session(explicit, ctx)
    row, = db.tables["uploadSessions"]
    assert row["idempotencyPayloadHash"] == _sha256(
        '{"p":"user-avatar","fn":"a.png","s":3,"mt":"image/png","fid":null,"pr":"user_123","tn":"org_123"}'
    )
    assert await service.create_session(explicit, ctx) == created
    with pytest.raises(errors.FileFnError) as conflict:
        await service.create_session(omitted, ctx)
    assert conflict.value.code == "FILEFN_IDEMPOTENCY_CONFLICT"


@pytest.mark.asyncio
async def test_anonymous_sessions_leave_both_columns_empty(uploads):
    db, service = uploads
    ctx = _ctx(principal_id=None, tenant_id=None)
    request = _request("test-anonymous-key")
    first = await service.create_session(request, ctx)
    second = await service.create_session(request, ctx)
    assert first["uploadSessionId"] != second["uploadSessionId"]
    assert all(
        row["scopedIdempotencyKey"] is None and row["idempotencyKey"] is None
        for row in db.tables["uploadSessions"]
    )
