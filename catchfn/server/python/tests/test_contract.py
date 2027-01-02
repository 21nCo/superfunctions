import asyncio
import json

import pytest
from sqlalchemy import MetaData, create_engine, text
from superfunctions.http import RouteContext
from superfunctions_sqlalchemy import SQLAlchemyAdapter

from catchfn import (
    BugReportEvent,
    CatchFnService,
    create_catchfn_router,
    get_sqlalchemy_table,
)

# Built here: a URL with a literal user and password looks like a real credential.
USER_INFO = ":".join(["user", "relative-secret"])


def test_sqlite_reopen_scope_filters_and_retention(tmp_path):
    async def run():
        path = "sqlite:///" + str(tmp_path / "bugs.sqlite")
        engine = create_engine(path)
        metadata = MetaData()
        get_sqlalchemy_table(metadata)
        metadata.create_all(engine)
        adapter = SQLAlchemyAdapter(engine)
        first = CatchFnService(adapter, app="first", now=lambda: 0)
        second = CatchFnService(adapter, app="second", now=lambda: 0)
        report = BugReportEvent(
            id="one",
            timestamp=9999999999999,
            title="Bug",
            severity="high",
            tags=["ui_%"],
            metadata={"token": "secret", "nested": [1, True]},
        )
        saved = await first.create_bug(report)
        assert saved.metadata["token"] == "[REDACTED]"
        assert (await first.create_bug(report)).model_dump() == saved.model_dump()
        with pytest.raises(ValueError, match="already exists"):
            await first.create_bug(report.model_copy(update={"title": "different"}))
        assert await second.get_bug("one") is None
        assert len(await first.list_bugs(tags=["ui_%"])) == 1
        assert len(await first.list_bugs(tags=["ui"])) == 0
        engine.dispose()
        reopened = CatchFnService(
            SQLAlchemyAdapter(create_engine(path)),
            app="first",
            now=lambda: 3 * 86400000,
        )
        assert (await reopened.get_bug("one")).model_dump() == saved.model_dump()
        assert await reopened.cleanup(1) == 1
        assert await reopened.get_bug("one") is None

    asyncio.run(run())


def test_shared_http_boundaries(tmp_path):
    class Request:
        def __init__(self, body, authorized=True):
            self._body = body
            self.headers = {"authorization": "Bearer test"} if authorized else {}

        async def body(self):
            return self._body

    async def run():
        engine = create_engine("sqlite:///" + str(tmp_path / "http.sqlite"))
        metadata = MetaData()
        get_sqlalchemy_table(metadata)
        metadata.create_all(engine)
        service = CatchFnService(SQLAlchemyAdapter(engine))
        router = create_catchfn_router(
            service,
            authorize=lambda request: (
                request.headers.get("authorization") == "Bearer test"
            ),
            max_body_bytes=1024,
        )
        handler = router[0].handler
        context = RouteContext(url="http://local/bugs", method="POST")
        payload = json.dumps(
            {"id": "one", "timestamp": 1, "title": "Bug", "severity": "high"}
        ).encode()
        assert (await handler(Request(payload, False), context)).status == 401
        assert (await handler(Request(b"{"), context)).status == 400
        assert (await handler(Request(payload), context)).status == 201
        assert (await handler(Request(payload), context)).status == 201
        assert (await handler(Request(b"x" * 2048), context)).status == 413
        bad = RouteContext(
            url="http://local/bugs?limit=bad", method="GET", query={"limit": "bad"}
        )
        assert (await router[2].handler(Request(b""), bad)).status == 400
        engine.dispose()

    asyncio.run(run())


def test_scope_conflicts_tags_and_url_parity(tmp_path):
    class Request:
        def __init__(self):
            self.headers: dict[str, str] = {}

        async def body(self):
            return b""

    async def run():
        engine = create_engine("sqlite:///" + str(tmp_path / "parity.sqlite"))
        metadata = MetaData()
        get_sqlalchemy_table(metadata)
        metadata.create_all(engine)
        adapter = SQLAlchemyAdapter(engine)
        for blank in ("", "   "):
            with pytest.raises(ValueError, match="app scope"):
                CatchFnService(adapter, app=blank)
        first = CatchFnService(adapter, app="first")
        second = CatchFnService(adapter, app="second")
        report = BugReportEvent(
            id="shared", timestamp=1, title="Bug", severity="low", tags=["aa@", "ui"]
        )
        await first.create_bug(report)
        # Another app's id: a conflict, never a raw storage error.
        with pytest.raises(ValueError, match="already exists"):
            await second.create_bug(report)
        await first.create_bug(
            BugReportEvent(
                id="other", timestamp=2, title="Bug", severity="low", tags=["aaZ"]
            )
        )
        assert [b.id for b in await first.list_bugs(tags=["aa@"])] == ["shared"]
        router = create_catchfn_router(first, authorize=lambda request: True)
        listed = await router[2].handler(
            Request(),
            RouteContext(
                url="http://local/bugs?tag=aa%40&tag=missing",
                method="GET",
                query={"tag": "aa@"},
            ),
        )
        assert listed.body == []
        engine.dispose()

    asyncio.run(run())


@pytest.mark.parametrize(
    "url",
    [
        "/reset?token=relative-secret",
        "https://api.example/x?key=relative-secret",
        "https://example.test/cb?refresh_token=relative-secret&ok=1",
        f"//{USER_INFO}@example.test/api",
        "/api#access_token=relative-secret",
    ],
)
def test_url_redaction_matches_typescript(url):
    from catchfn.redaction import _redact

    assert "relative-secret" not in _redact({"url": url})["url"]


@pytest.mark.parametrize(
    "url", ["https://example.test/page?debug", "https://EXAMPLE.test", "/path?x=a%20b"]
)
def test_url_without_secrets_is_stored_unchanged(url):
    from catchfn.redaction import _redact

    assert _redact({"url": url})["url"] == url


def test_legacy_rows_nulls_empty_tags_and_declared_size(tmp_path):
    class Request:
        def __init__(self, headers: dict[str, str]):
            self.headers = headers

        async def body(self):
            raise AssertionError("an oversized declared body must not be read")

    async def run():
        engine = create_engine("sqlite:///" + str(tmp_path / "legacy.sqlite"))
        # A flat table migrated by adding the new columns (payload still NULL).
        with engine.begin() as connection:
            connection.execute(
                text(
                    "CREATE TABLE legacy_bugs (id VARCHAR(200) PRIMARY KEY,"
                    " app VARCHAR(200), timestamp FLOAT, receivedAt FLOAT,"
                    " severity VARCHAR(20), tags TEXT, sessionId VARCHAR(200),"
                    " replayId VARCHAR(200), issueId VARCHAR(200), payload TEXT,"
                    " title TEXT)"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO legacy_bugs (id, app, timestamp, receivedAt,"
                    " severity, tags, title) VALUES"
                    " ('legacy', 'first', 5, 6, 'low', '', 'Old bug')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO legacy_bugs (id, app, timestamp, receivedAt,"
                    " severity, tags, title) VALUES"
                    " ('long', 'first', 4, 6, 'low', '', :title)"
                ),
                {"title": "t" * 2500},
            )
            connection.execute(
                text(
                    "INSERT INTO legacy_bugs (id, app, timestamp, receivedAt,"
                    " severity, tags, title) VALUES"
                    " ('tagged', 'first', 5, 7, 'low', :tags, 'Tagged')"
                ),
                {"tags": json.dumps(["t" * 201])},
            )
        service = CatchFnService(
            SQLAlchemyAdapter(engine), table_name="legacy_bugs", app="first"
        )
        legacy = await service.get_bug("legacy")
        assert legacy is not None and legacy.app is not None
        assert legacy.app.name == "first"
        # A stored title over today's write limit still reads, and does not break a page.
        listed = await service.list_bugs()
        assert {bug.id for bug in listed} >= {"legacy", "long"}
        long = next(bug for bug in listed if bug.id == "long")
        assert long.app is not None and long.app.name == "first"
        tagged = next(bug for bug in listed if bug.id == "tagged")
        assert tagged.tags == ["t" * 201]
        # Explicit nulls are kept as sent, so replaying through either writer matches.
        payload = {
            "id": "nulls",
            "timestamp": 1,
            "title": "Bug",
            "severity": "low",
            "networkRequests": [
                {"url": "/x", "method": "GET", "status": None, "timestamp": 1}
            ],
        }
        saved = await service.create_bug(BugReportEvent.model_validate(payload))
        stored = saved.model_dump(mode="json", exclude_unset=True)
        assert stored["networkRequests"][0]["status"] is None
        await service.create_bug(BugReportEvent.model_validate(payload))
        with pytest.raises(ValueError, match="tag"):
            await service.list_bugs(tags=[""])
        with pytest.raises(ValueError):
            BugReportEvent.model_validate({**payload, "id": "empty", "tags": [""]})
        router = create_catchfn_router(
            service, authorize=lambda request: True, max_body_bytes=100
        )
        refused = await router[0].handler(
            Request({"Content-Length": "1000"}),
            RouteContext(url="http://local/bugs", method="POST"),
        )
        assert refused.status == 413
        engine.dispose()

    asyncio.run(run())


def test_null_scope_fields_ambiguous_urls_and_attachment_capabilities():
    from catchfn.redaction import _redact

    for field in ("app", "sessionId", "replayId"):
        with pytest.raises(ValueError):
            BugReportEvent.model_validate(
                {
                    "id": "x",
                    "timestamp": 1,
                    "title": "t",
                    "severity": "low",
                    field: None,
                }
            )
    for url in (
        f"https:///{USER_INFO}@example.test/",
        f"https:\\\\{USER_INFO}@example.test/",
    ):
        assert _redact({"url": url})["url"] == "[REDACTED_URL]"
    # Browsers trim leading C0 controls: a NUL cannot hide an ambiguous authority.
    assert _redact({"url": f"\x00https:///{USER_INFO}@example.test/"})["url"] == (
        "[REDACTED_URL]"
    )
    # Browsers drop tabs and newlines, so a tab cannot hide userinfo.
    tabbed = _redact({"url": f"https:/\t/{USER_INFO}@example.test/"})["url"]
    assert "relative-secret" not in tabbed
    # The browser's host ends at a backslash: never rewrite the URL to another host.
    assert _redact({"url": "https://example.test\\@other.test/?token=t"})[
        "url"
    ].startswith("https://example.test\\@other.test/")
    stripped = _redact({"url": f"https://{USER_INFO}@example.test\\p@other.test/"})
    assert stripped["url"] == "https://example.test\\p@other.test/"
    from catchfn.redaction import _redact_report

    presigned = "https://bucket.example.test/a.png?X-Amz-Security-Token=capability"
    redacted = _redact_report(
        {
            "attachments": [{"url": presigned}],
            "pageUrl": presigned,
            "metadata": {"attachments": [{"url": presigned}]},
        }
    )
    assert redacted["attachments"][0]["url"] == presigned
    assert "capability" not in redacted["pageUrl"]
    assert "capability" not in redacted["metadata"]["attachments"][0]["url"]
    for url in (
        f"///{USER_INFO}@example.test/",
        f"https:{USER_INFO}@x.test/",
    ):
        assert _redact({"url": url})["url"] == "[REDACTED_URL]"
    # A backslash outside the authority needs no redaction.
    plain = "https://app.example/open?path=C:\\dir\\file"
    assert _redact({"url": plain})["url"] == plain
    report = BugReportEvent.model_validate(
        {
            "id": "x",
            "timestamp": 1,
            "title": "t",
            "severity": "low",
            "networkRequests": [
                {"url": "/x", "method": "GET", "timestamp": 1, "requestId": "r1"}
            ],
        }
    )
    assert (
        report.model_dump(mode="json", exclude_unset=True)["networkRequests"][0][
            "requestId"
        ]
        == "r1"
    )
