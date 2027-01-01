import json

import pytest
from sqlalchemy import MetaData, create_engine, text
from superfunctions.db import CreateParams, FindManyParams
from superfunctions.http import RouteContext
from superfunctions_sqlalchemy import SQLAlchemyAdapter

from catchfn import (
    BugReportEvent,
    CatchFnConflictError,
    CatchFnService,
    CatchFnValidationError,
    create_catchfn_router,
    get_sqlalchemy_table,
)

REPORT = {"id": "one", "timestamp": 1, "title": "Bug", "severity": "high"}
ROUTES = [("POST", "/bugs"), ("GET", "/bugs/:id"), ("GET", "/bugs")]
CARD = "-".join(["1234"] * 4)
HIDDEN = "test-hidden-value"
USER_INFO = ":".join(["user", HIDDEN])
# 200 characters that redaction makes longer.
GROWING = "x" * 183 + " " + "1234" * 4


class Request:
    def __init__(self, body=b"", headers=None):
        self._body = body
        self.headers = headers or {}

    async def body(self):
        return self._body


@pytest.fixture
def engine(tmp_path):
    engine = create_engine("sqlite:///" + str(tmp_path / "bugs.sqlite"))
    metadata = MetaData()
    get_sqlalchemy_table(metadata)
    metadata.create_all(engine)
    yield engine
    engine.dispose()


@pytest.fixture
def adapter(engine):
    return SQLAlchemyAdapter(engine)


def rows(engine):
    with engine.connect() as connection:
        return [
            dict(row._mapping)
            for row in connection.execute(text("SELECT * FROM catchfn_bugs"))
        ]


def caller(service, authorize=lambda request: True):
    routes = create_catchfn_router(service, authorize=authorize)

    async def call(method, path, body=None, params=None, query=None):
        (route,) = [r for r in routes if (r.method.value, r.path) == (method, path)]
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        response = await route.handler(
            Request(raw),
            RouteContext(
                url="http://local/bugs",
                method=method,
                params=params or {},
                query=query or {},
            ),
        )
        return response.status, response.body

    return call


def report(**fields):
    return BugReportEvent.model_validate({**REPORT, **fields})


def test_the_router_needs_authorize(adapter):
    with pytest.raises(TypeError):
        create_catchfn_router(CatchFnService(adapter))
    with pytest.raises(TypeError, match="authorize"):
        create_catchfn_router(CatchFnService(adapter), authorize=None)


def _throw(request):
    raise RuntimeError(HIDDEN)


async def _deny(request):
    return False


@pytest.mark.parametrize(
    "authorize", [lambda request: False, lambda request: "yes", _deny, _throw]
)
@pytest.mark.parametrize("method,path", ROUTES)
async def test_a_refused_caller_gets_401(adapter, engine, authorize, method, path):
    service = CatchFnService(adapter)
    await service.create_bug(report())
    call = caller(service, authorize)
    answer = await call(method, path, {**REPORT, "id": "two"}, {"id": "one"})
    assert answer == (401, {"error": "Unauthorized"})
    assert [row["id"] for row in rows(engine)] == ["one"]


@pytest.mark.parametrize(
    "change",
    [
        {"id": ""},
        {"id": " "},
        {"timestamp": -1},
        {"timestamp": 1.5},
        {"timestamp": "1"},
        {"timestamp": 2**53},
        {"title": " "},
        {"severity": "urgent"},
        {"tags": [""]},
        {"breadcrumbs": [{"type": "click", "timestamp": 1}]},
        {"metadata": {"value": float("nan")}},
        {"metadata": {"text": "\ud800"}},
    ],
)
async def test_invalid_fields_store_nothing(adapter, engine, change):
    call = caller(CatchFnService(adapter))
    (field,) = change
    # NaN and lone surrogates fail as text, before or after the fields are checked.
    message = "Invalid request" if field == "metadata" else f"Invalid {field}"
    assert await call("POST", "/bugs", {**REPORT, **change}) == (
        400,
        {"error": message},
    )
    assert rows(engine) == []


@pytest.mark.parametrize("value", ["x" * 201, GROWING, "a\x00", "shop\ud800"])
@pytest.mark.parametrize("field", ["id", "app", "sessionId", "replayId", "integration"])
async def test_values_a_column_cannot_hold_store_nothing(adapter, engine, field, value):
    change = {"app": {"name": value}, "integration": {"issueId": value}}.get(
        field, value
    )
    status, _ = await caller(CatchFnService(adapter))(
        "POST", "/bugs", {**REPORT, field: change}
    )
    assert status == 400
    assert rows(engine) == []


@pytest.mark.parametrize("app", ["x" * 201, "a\x00", "shop\ud800", "\udc00shop"])
def test_a_scope_the_app_column_cannot_hold_is_refused(adapter, app):
    with pytest.raises(CatchFnValidationError, match="Invalid app scope"):
        CatchFnService(adapter, app=app)


async def test_app_fields_the_model_does_not_name_are_kept_and_redacted(
    adapter, engine
):
    app = {"name": "shop", "build": 7, "apiKey": HIDDEN}
    call = caller(CatchFnService(adapter))
    status, created = await call("POST", "/bugs", {**REPORT, "app": app})
    assert status == 201
    assert created["app"] == {**app, "apiKey": "[REDACTED]"}
    (row,) = rows(engine)
    assert row["app"] == "shop"
    assert json.loads(row["payload"])["app"] == created["app"]


async def test_a_missing_field_is_named_and_callers_text_is_not(adapter):
    call = caller(CatchFnService(adapter))
    assert await call("POST", "/bugs", {}) == (400, {"error": "Invalid id"})
    url = {"id": "a", "name": "a", "type": "a", "size": 1, "url": f"{HIDDEN}:x"}
    assert await call("POST", "/bugs", {**REPORT, "attachments": [url]}) == (
        400,
        {"error": "Invalid attachments"},
    )
    nested = {**REPORT, "integration": {HIDDEN: 1}}
    assert await call("POST", "/bugs", nested) == (
        400,
        {"error": "Invalid integration"},
    )


@pytest.mark.parametrize(
    "body",
    [
        b"{",
        b"[]",
        b"\xff",
        b"[" * 100000,
        b'{"id":"one","timestamp":1,"title":"Bug","severity":"high","metadata":{"a":'
        + b"[" * 150
        + b"]" * 150
        + b"}}",
    ],
)
async def test_malformed_bodies_store_nothing(adapter, engine, body):
    assert (await caller(CatchFnService(adapter))("POST", "/bugs", body))[0] == 400
    assert rows(engine) == []


async def test_oversized_and_conflicting_reports_are_refused(adapter, engine):
    call = caller(CatchFnService(adapter))
    oversized = {**REPORT, "description": "x" * 262144}
    assert (await call("POST", "/bugs", oversized))[0] == 413
    assert rows(engine) == []
    with pytest.raises(CatchFnValidationError, match="max_payload_size"):
        await CatchFnService(adapter).create_bug(report(description="x" * 262144))
    status, first = await call("POST", "/bugs", REPORT)
    assert status == 201
    assert await call("POST", "/bugs", REPORT) == (201, first)
    assert await call("POST", "/bugs", {**REPORT, "title": "Other"}) == (
        409,
        {"error": "Bug id already exists"},
    )
    assert len(rows(engine)) == 1


@pytest.mark.parametrize(
    "query",
    [
        {"limit": "0"},
        {"limit": "201"},
        {"limit": "-1"},
        {"limit": "1_0"},
        {"limit": ""},
        {"offset": "-1"},
        {"offset": "9" * 16},
        {"offset": "9" * 5000},
        {"from": "nan"},
        {"to": "x"},
        {"tag": ""},
    ],
)
async def test_out_of_range_list_values_are_refused(adapter, query):
    answer = await caller(CatchFnService(adapter))("GET", "/bugs", query=query)
    assert answer == (400, {"error": "Invalid request"})


async def test_secrets_reach_no_column(adapter, engine):
    headers = {
        "Authorization": HIDDEN,
        "Cookie": HIDDEN,
        "set-cookie": HIDDEN,
        "Accept": "text/html",
    }
    url = f"https://{USER_INFO}@example.test/a?refresh_token={HIDDEN}&page=2"
    saved = await CatchFnService(adapter).create_bug(
        report(
            id=CARD,
            tags=[CARD, "ui"],
            sessionId=CARD,
            replayId=CARD,
            app={"name": CARD},
            integration={"issueId": CARD, "issueUrl": url},
            metadata={"apiKey": HIDDEN, "note": "kept"},
            custom={"password": HIDDEN, "color": "blue"},
            networkRequests=[
                {
                    "url": url,
                    "method": "GET",
                    "timestamp": 1,
                    "requestHeaders": headers,
                    "responseHeaders": headers,
                }
            ],
        )
    )
    (row,) = rows(engine)
    assert HIDDEN not in json.dumps(row)
    assert CARD not in json.dumps(row)
    assert CARD.encode().hex() not in row["tags"]
    assert row["sessionId"] == row["replayId"] == row["issueId"] == row["app"]
    stored = json.loads(row["payload"])
    assert stored["metadata"] == {"apiKey": "[REDACTED]", "note": "kept"}
    assert stored["custom"] == {"password": "[REDACTED]", "color": "blue"}
    (request,) = stored["networkRequests"]
    redacted = {
        name: "[REDACTED]" for name in ("Authorization", "Cookie", "set-cookie")
    }
    assert request["requestHeaders"] == {**redacted, "Accept": "text/html"}
    assert request["responseHeaders"] == {**redacted, "Accept": "text/html"}
    assert request["url"].startswith("https://example.test/a?refresh_token=")
    assert request["url"].endswith("&page=2")
    assert saved.metadata == stored["metadata"]


async def test_a_card_like_id_reads_back_under_the_returned_id(adapter):
    call = caller(CatchFnService(adapter))
    status, created = await call("POST", "/bugs", {**REPORT, "id": CARD})
    assert status == 201
    assert created["id"] != CARD
    for bug_id in (created["id"], CARD):
        assert await call("GET", "/bugs/:id", params={"id": bug_id}) == (200, created)
    assert await call("POST", "/bugs", {**REPORT, "id": CARD}) == (201, created)


def attachment(**fields):
    return {
        "attachments": [
            {"id": "a", "name": "a.png", "type": "image/png", "size": 1, **fields}
        ]
    }


@pytest.mark.parametrize(
    "fields",
    [
        {"url": "https://files.example.test/a.png?X-Amz-Security-Token=capability"},
        {"url": "http://files.example.test/a@2x.png"},
        {"url": "https://[2001:db8::1]:8443/a.png"},
        {"url": "/files/a.png"},
        {"url": "files/a b.png"},
        {"dataUrl": "data:image/png;base64,AAAA"},
    ],
)
async def test_attachment_urls_are_kept(adapter, fields):
    answer = await caller(CatchFnService(adapter))(
        "POST", "/bugs", {**REPORT, **attachment(**fields)}
    )
    assert answer[0] == 201
    assert answer[1]["attachments"] == attachment(**fields)["attachments"]


@pytest.mark.parametrize(
    "fields",
    [
        {"url": "javascript:alert(1)"},
        {"url": "java\nscript:alert(1)"},
        {"url": " https://files.example.test/a.png"},
        {"url": "data:image/png;base64,AAAA"},
        {"url": "file:///a.png"},
        {"url": f"https://{USER_INFO}@files.example.test/a.png"},
        {"url": f"https:///{USER_INFO}@files.example.test/a.png"},
        {"url": f"//{USER_INFO}@files.example.test/a.png"},
        {"url": "\\\\files.example.test/a.png"},
        {"url": "https://files.example.test:65536/a.png"},
        {"url": "https://files.example.test:port/a.png"},
        {"url": "https://[::1/a.png"},
        {"url": "https://files example.test/a.png"},
        {"url": ""},
        {"dataUrl": "https://files.example.test/a.png"},
        {"dataUrl": "javascript:alert(1)"},
    ],
)
async def test_other_attachment_urls_are_refused(adapter, engine, fields):
    answer = await caller(CatchFnService(adapter))(
        "POST", "/bugs", {**REPORT, **attachment(**fields)}
    )
    assert answer[0] == 400
    assert rows(engine) == []


@pytest.fixture
def caseless(tmp_path):
    engine = create_engine("sqlite:///" + str(tmp_path / "nocase.sqlite"))
    with engine.begin() as connection:
        connection.execute(
            text(
                "CREATE TABLE catchfn_bugs (id TEXT PRIMARY KEY,"
                " app TEXT COLLATE NOCASE NOT NULL, timestamp BIGINT, receivedAt BIGINT,"
                " severity TEXT, tags TEXT, sessionId TEXT, replayId TEXT, issueId TEXT,"
                " payload TEXT)"
            )
        )
    yield SQLAlchemyAdapter(engine)
    engine.dispose()


async def test_app_scope_is_exact_in_a_case_insensitive_database(caseless):
    upper = CatchFnService(caseless, app="SHOP", now=lambda: 0)
    lower = CatchFnService(caseless, app="shop", now=lambda: 0)
    for index in range(6):
        service = lower if index % 2 else upper
        await service.create_bug(report(id=f"bug_{index}", timestamp=index))

    async def ids(*page):
        return [bug.id for bug in await lower.list_bugs(*page)]

    assert await lower.get_bug("bug_0") is None
    assert await ids() == ["bug_5", "bug_3", "bug_1"]
    assert await ids(2) == ["bug_5", "bug_3"]
    assert await ids(2, 1) == ["bug_3", "bug_1"]
    assert await ids(2, 3) == []
    with pytest.raises(CatchFnConflictError):
        await lower.create_bug(report(id="bug_0", timestamp=0))
    later = CatchFnService(caseless, app="shop", now=lambda: 3 * 86400000)
    assert await later.cleanup(1) == 3
    assert [bug.id for bug in await upper.list_bugs()] == ["bug_4", "bug_2", "bug_0"]


@pytest.mark.parametrize("app", ["SHOP", "shop"])
async def test_cleanup_keeps_a_new_report_that_takes_a_freed_id(
    caseless, monkeypatch, app
):
    await CatchFnService(caseless, app="shop", now=lambda: 0).create_bug(report())
    later = CatchFnService(caseless, app="shop", now=lambda: 3 * 86400000)
    delete_many = caseless.delete_many

    async def reused(params):
        monkeypatch.setattr(caseless, "delete_many", delete_many)
        assert await later.cleanup(1) == 1
        new = CatchFnService(caseless, app=app, now=later.now)
        await new.create_bug(report())
        return await delete_many(params)

    monkeypatch.setattr(caseless, "delete_many", reused)
    assert await later.cleanup(1) == 0
    kept = await CatchFnService(caseless, app=app).get_bug("one")
    assert kept is not None and kept.receivedAt == later.now()


async def test_cleanup_keeps_an_old_report_of_another_app_that_takes_a_freed_id(
    caseless, monkeypatch
):
    await CatchFnService(caseless, app="shop", now=lambda: 0).create_bug(report())
    later = CatchFnService(caseless, app="shop", now=lambda: 3 * 86400000)
    delete_many = caseless.delete_many

    async def reused(params):
        monkeypatch.setattr(caseless, "delete_many", delete_many)
        assert await later.cleanup(1) == 1
        # The same receipt time, from a server whose clock is behind.
        behind = CatchFnService(caseless, app="SHOP", now=lambda: 0)
        await behind.create_bug(report())
        return await delete_many(params)

    monkeypatch.setattr(caseless, "delete_many", reused)
    assert await later.cleanup(1) == 0
    assert await CatchFnService(caseless, app="SHOP").get_bug("one") is not None


async def test_cleanup_deletes_rows_written_without_an_app_key(caseless):
    for app in ("shop", "SHOP"):
        row = {"id": app, "app": app, "timestamp": 1, "receivedAt": 0, "tags": ""}
        await caseless.create(CreateParams(model="catchfn_bugs", data=row))
    later = CatchFnService(caseless, app="shop")
    assert await later.cleanup(1) == 1
    rest = await caseless.find_many(FindManyParams(model="catchfn_bugs"))
    assert [row["id"] for row in rest] == ["SHOP"]


@pytest.mark.parametrize("scheme", ["http", "https", "ws", "wss", "ftp", "WSS"])
@pytest.mark.parametrize("slashes", ["", "/", "//", "///", "\\\\", "/\\"])
async def test_user_information_is_removed_as_browsers_read_it(
    adapter, scheme, slashes
):
    url = f"{scheme}:{slashes}{USER_INFO}@example.test/a"
    saved = await CatchFnService(adapter).create_bug(report(metadata={"url": url}))
    assert saved.metadata is not None
    assert HIDDEN not in saved.metadata["url"]


class FailingAdapter:
    def __getattr__(self, name):
        async def fail(params):
            raise ValueError(HIDDEN)

        return fail


@pytest.mark.parametrize("method,path", ROUTES)
async def test_a_failing_database_answers_the_fixed_error(method, path):
    call = caller(CatchFnService(FailingAdapter()))
    answer = await call(method, path, REPORT, {"id": "one"})
    assert answer == (500, {"error": "Internal Server Error"})
