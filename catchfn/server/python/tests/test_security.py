import json
import logging

import pytest
from sqlalchemy import MetaData, create_engine, text
from superfunctions.db import CreateParams, DeleteParams, FindManyParams, WhereClause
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
REQUEST = {"url": "/a", "method": "GET", "timestamp": 1}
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
        {"title": "\ufeff"},
        {"title": "x" * 2001},
        {"description": "x" * 100001},
        {"networkRequests": [{**REQUEST, "status": "200"}]},
        {"networkRequests": [{**REQUEST, "status": True}]},
        {"networkRequests": [{**REQUEST, "duration": "1.5"}]},
        {"networkRequests": [{**REQUEST, "timestamp": "1"}]},
        {"consoleLogs": [{"level": "log", "args": [], "timestamp": True}]},
        {"deviceInfo": {"memoryUsage": {"rss": "1"}}},
        {"attachments": [{"id": "a", "name": "a", "type": "a", "size": "12"}]},
        {"attachments": [{"id": "a", "name": "a", "type": "a", "size": -1}]},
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


@pytest.mark.parametrize(
    "field",
    [
        '"metadata":{"total":1e400}',
        '"metadata":{"token":1e400}',
        '"extra":[-1e400]',
        '"app":{"name":"shop","build":1e400}',
    ],
)
async def test_a_number_too_large_to_keep_stores_nothing(adapter, engine, field):
    call = caller(CatchFnService(adapter))
    body = f"{json.dumps(REPORT)[:-1]},{field}}}"
    assert (await call("POST", "/bugs", body.encode()))[0] == 400
    assert rows(engine) == []
    kept = body.replace("1e400", "1e300").encode()
    assert (await call("POST", "/bugs", kept))[0] == 201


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
        json.dumps(REPORT).encode("utf-16"),
        json.dumps(REPORT).encode("utf-32"),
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
        oversized = report(metadata={"description": "x" * 262144})
        await CatchFnService(adapter).create_bug(oversized)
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
        {"dataUrl": "data:text/plain#a,b"},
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


# The TypeScript server's tests have the same cases.
@pytest.mark.parametrize(
    "query,stored",
    [
        (f"q=%FF&token={HIDDEN}&r=%C0%AF", "q=%FF&token=%5BREDACTED%5D&r=%C0%AF"),
        (f"q=a+b%20c&token={HIDDEN}", "q=a+b%20c&token=%5BREDACTED%5D"),
        (
            f"tag=1&token={HIDDEN}&tag=2&token={HIDDEN}",
            "tag=1&token=%5BREDACTED%5D&tag=2&token=%5BREDACTED%5D",
        ),
        (f"debug&token={HIDDEN}&&x=", "debug&token=%5BREDACTED%5D&&x="),
        (f"q=\u00e9 b&token={HIDDEN}", "q=\u00e9 b&token=%5BREDACTED%5D"),
        (f"a%2db=1=2&t%6Fken=a={HIDDEN}", "a%2db=1=2&t%6Fken=%5BREDACTED%5D"),
        (f"?key=kept&token={HIDDEN}", "?key=kept&token=%5BREDACTED%5D"),
        ("q=%FF \u00e9", "q=%FF \u00e9"),
    ],
)
async def test_ordinary_query_parameters_are_stored_as_sent(adapter, query, stored):
    urls = {
        "url": f"https://{USER_INFO}@example.test/a?{query}#top",
        "href": f"/a?{query}",
    }
    saved = await CatchFnService(adapter).create_bug(report(metadata=urls))
    assert saved.metadata == {
        "url": f"https://example.test/a?{stored}#top",
        "href": f"/a?{stored}",
    }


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


async def test_log_entries_leave_out_what_a_database_error_quotes(caplog):
    call = caller(CatchFnService(FailingAdapter()))
    with caplog.at_level(logging.ERROR):
        assert (await call("GET", "/bugs/:id", params={"id": "one"}))[0] == 500
    assert "ValueError" in caplog.text
    assert "in fail" in caplog.text
    assert HIDDEN not in caplog.text


@pytest.mark.parametrize("attribute", ["code", "status_code"])
async def test_a_body_the_framework_refuses_answers_413(adapter, attribute):
    class TooLarge(Exception):
        pass

    class Refused(Request):
        async def body(self):
            error = TooLarge()
            setattr(error, attribute, 413)
            raise error

    route = create_catchfn_router(CatchFnService(adapter), authorize=lambda _: True)[0]
    context = RouteContext(url="http://local/bugs", method="POST", params={}, query={})
    response = await route.handler(Refused(), context)
    assert (response.status, response.body) == (413, {"error": "Payload too large"})


async def test_what_typescript_accepts_is_accepted(adapter):
    fields = {
        "title": " " + "x" * 2000 + " ",
        "app": {"name": "shop", "version": None},
        "attachments": [{"id": "a", "name": "a", "type": "a"}],
        "networkRequests": [{**REQUEST, "status": 200.0}],
    }
    status, body = await caller(CatchFnService(adapter))(
        "POST", "/bugs", {**REPORT, **fields}
    )
    assert status == 201
    assert body["title"] == "x" * 2000
    assert body["attachments"] == fields["attachments"]
    # JavaScript trims other characters than Python: this title is not blank there.
    assert report(title="\x85").title == "\x85"


async def test_an_empty_filter_value_is_a_filter(adapter):
    service = CatchFnService(adapter)
    empty = {"sessionId": "", "replayId": "", "integration": {"issueId": ""}}
    await service.create_bug(report(**empty))
    await service.create_bug(report(id="two", sessionId="s", replayId="r"))
    for field in ("sessionId", "replayId", "issueId"):
        _, body = await caller(service)("GET", "/bugs", query={field: ""})
        assert [bug["id"] for bug in body] == ["one"]


COLUMN_FILTERS = ["app", "severity", "sessionId", "replayId", "issueId"]


def asked(adapter, monkeypatch):
    """The values of every read that reaches the database, in order."""
    values = []
    for name in ("find_many", "find_one"):

        def spy(params, read=getattr(adapter, name)):
            values.extend(clause.value for clause in params.where)
            return read(params)

        monkeypatch.setattr(adapter, name, spy)
    return values


@pytest.mark.parametrize("value", ["a\x00", "shop\ud800", "x" * 201])
async def test_a_value_no_column_holds_never_reaches_the_database(
    adapter, monkeypatch, value
):
    values = asked(adapter, monkeypatch)
    service = CatchFnService(adapter)
    for field in COLUMN_FILTERS:
        with pytest.raises(CatchFnValidationError):
            await service.list_bugs(**{field: value})
    assert await service.get_bug(value) is None
    assert values == []


async def test_a_nul_answers_400_in_a_filter_and_as_an_unknown_id(adapter):
    call = caller(CatchFnService(adapter))
    for field in COLUMN_FILTERS:
        answer = await call("GET", "/bugs", query={field: "a\x00"})
        assert answer == (400, {"error": "Invalid request"})
    unknown = await call("GET", "/bugs/:id", params={"id": "unknown"})
    assert unknown == (404, {"error": "Bug not found"})
    assert await call("GET", "/bugs/:id", params={"id": "a\x00"}) == unknown


async def test_an_id_that_redaction_makes_too_long_is_looked_up_as_sent(
    adapter, monkeypatch
):
    values = asked(adapter, monkeypatch)
    assert await CatchFnService(adapter).get_bug(GROWING) is None
    assert values == [GROWING]


async def test_a_tag_with_a_nul_is_a_filter_because_the_column_holds_hex(
    adapter, monkeypatch
):
    service = CatchFnService(adapter)
    await service.create_bug(report(tags=["a\x00"]))
    await service.create_bug(report(id="two", tags=["a"]))
    values = asked(adapter, monkeypatch)
    _, body = await caller(service)("GET", "/bugs", query={"tag": "a\x00"})
    assert [bug["id"] for bug in body] == ["one"]
    assert values == ["|6100|"]


async def test_time_filters_reach_the_database_as_whole_milliseconds(
    adapter, monkeypatch
):
    service = CatchFnService(adapter)
    await service.create_bug(report())
    values = []
    find_many = adapter.find_many

    async def spy(params):
        values.extend(clause.value for clause in params.where)
        return await find_many(params)

    monkeypatch.setattr(adapter, "find_many", spy)
    for query, found in (
        ({"from": "0.5", "to": "1.5"}, 1),
        ({"from": "1.1"}, 0),
        ({"to": "0.9"}, 0),
        ({"from": "-1e300", "to": "1e300"}, 1),
    ):
        assert len((await caller(service)("GET", "/bugs", query=query))[1]) == found
    assert len(values) == 6
    assert all(type(value) is int and abs(value) < 2**53 for value in values)


async def test_reports_from_before_todays_rules_are_listed_and_opened(adapter):
    old = {
        **REPORT,
        "id": CARD,
        "title": " ",
        "description": "x" * 100001,
        "sessionId": None,
        "app": {"name": "shop", "version": None},
        "attachments": [{"id": "a", "name": "a", "type": "a", "size": -1}],
    }
    for bug_id, title in ((CARD, " "), ("blank", "")):
        row = {
            "id": bug_id,
            "app": "shop",
            "timestamp": 1,
            "receivedAt": 1,
            "severity": "high",
            "tags": "",
            "payload": json.dumps({**old, "id": bug_id, "title": title}),
        }
        await adapter.create(CreateParams(model="catchfn_bugs", data=row))
    call = caller(CatchFnService(adapter))
    status, body = await call("GET", "/bugs")
    assert status == 200
    assert {bug["id"]: bug["title"] for bug in body} == {CARD: " ", "blank": ""}
    assert (await call("GET", "/bugs/:id", params={"id": CARD}))[1]["id"] == CARD


async def test_the_referer_header_is_redacted_as_a_url(adapter, engine):
    url = f"https://{USER_INFO}@example.test/a?token={HIDDEN}&page=2"
    request = {**REQUEST, "requestHeaders": {"Referer": url}}
    await CatchFnService(adapter).create_bug(report(networkRequests=[request]))
    (row,) = rows(engine)
    assert HIDDEN not in row["payload"]
    assert "page=2" in row["payload"]


def test_index_names_stay_distinct_within_63_bytes():
    for name in ("t" * 63, "t" * 50):
        table = get_sqlalchemy_table(MetaData(), name)
        names = {index.name for index in table.indexes}
        assert len(names | {name}) == 6
        assert max(map(len, names)) <= 63
    # The TypeScript server's tests expect the same name.
    table = get_sqlalchemy_table(MetaData(), "t" * 63)
    assert "t" * 41 + "_fe60147e_app_time" in {index.name for index in table.indexes}


async def test_cleanup_deletes_rows_whose_tags_are_a_list_or_missing(
    caseless, monkeypatch
):
    for bug_id in ("list", "none"):
        row = {"id": bug_id, "app": "shop", "timestamp": 1, "receivedAt": 0}
        await caseless.create(CreateParams(model="catchfn_bugs", data=row))
    find_many = caseless.find_many

    async def decoded(params):
        page = await find_many(params)
        return [{**r, "tags": ["a"] if r["id"] == "list" else None} for r in page]

    monkeypatch.setattr(caseless, "find_many", decoded)
    assert await CatchFnService(caseless, app="shop").cleanup(1) == 2


def reading_tags(adapter, monkeypatch, tags):
    """Old rows come back with these tags; `...` leaves the column out."""
    find_many = adapter.find_many

    async def read(params):
        page = await find_many(params)
        rest = [{k: v for k, v in row.items() if k != "tags"} for row in page]
        return rest if tags is ... else [{**row, "tags": tags} for row in rest]

    monkeypatch.setattr(adapter, "find_many", read)


@pytest.mark.parametrize("tags", [["a"], None, ...])
async def test_cleanup_deletes_a_row_from_before_the_app_key(
    caseless, monkeypatch, tags
):
    row = {"id": "one", "app": "shop", "timestamp": 1, "receivedAt": 0}
    await caseless.create(CreateParams(model="catchfn_bugs", data=row))
    reading_tags(caseless, monkeypatch, tags)
    assert await CatchFnService(caseless, app="shop").cleanup(1) == 1


@pytest.mark.parametrize("tags", [["a"], None, ...])
async def test_cleanup_keeps_a_report_of_another_app_that_takes_an_old_rows_id(
    caseless, monkeypatch, tags
):
    row = {"id": "one", "app": "shop", "timestamp": 1, "receivedAt": 0}
    await caseless.create(CreateParams(model="catchfn_bugs", data=row))
    reading_tags(caseless, monkeypatch, tags)
    delete_many = caseless.delete_many

    async def reused(params):
        where = [WhereClause(field="id", value="one")]
        await caseless.delete(DeleteParams(model="catchfn_bugs", where=where))
        behind = CatchFnService(caseless, app="SHOP", now=lambda: 0)
        await behind.create_bug(report())
        return await delete_many(params)

    monkeypatch.setattr(caseless, "delete_many", reused)
    assert await CatchFnService(caseless, app="shop").cleanup(1) == 0
    assert await CatchFnService(caseless, app="SHOP").get_bug("one") is not None


async def test_cleanup_reaches_every_row_while_another_one_deletes(
    caseless, monkeypatch
):
    for index in range(1001):
        row = {"id": f"bug_{index:04}", "app": "shop", "timestamp": 1}
        row |= {"receivedAt": 0, "tags": ""}
        await caseless.create(CreateParams(model="catchfn_bugs", data=row))
    find_many = caseless.find_many

    async def concurrent(params):
        page = await find_many(params)
        monkeypatch.setattr(caseless, "find_many", find_many)
        where = [WhereClause(field="id", value="bug_0000")]
        await caseless.delete(DeleteParams(model="catchfn_bugs", where=where))
        return page

    monkeypatch.setattr(caseless, "find_many", concurrent)
    assert await CatchFnService(caseless, app="shop").cleanup(1) == 1000
    assert await find_many(FindManyParams(model="catchfn_bugs")) == []
