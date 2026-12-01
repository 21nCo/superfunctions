"""FILE-47 (F-04): safe proxy download responses for Python file and share routes.

The header policy is checked against fixtures generated from the TypeScript
reference (filefn/server/src/download-headers.ts), and the opt-in response
helpers are served through an in-process ASGI mount and fetched over HTTP.
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Awaitable, Callable, Dict, List, Optional

import httpx
import pytest

from filefn.server import (
    INLINE_SAFE_CONTENT_TYPES,
    MAX_CONTENT_DISPOSITION_LENGTH,
    FileFn,
    FileFnConfig,
    FileFnError,
    ProxyDownloadResponse,
    build_download_headers,
    build_proxy_download_response,
    content_disposition,
    create_file_fn,
    is_anonymous_principal,
    is_inline_safe_content_type,
)
from filefn.server.models import FileProviderContext

PARITY_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "download_headers_parity.json"
PARITY_CASES: List[Dict[str, Any]] = json.loads(PARITY_FIXTURE.read_text(encoding="utf-8"))["cases"]

SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"
PDF_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'"


# In-memory DB double. Kept local (not imported from test_downloads) so the copied tests
# also run under the release verify's `pytest --import-mode=importlib -o pythonpath=`.
class FakeDB:
    def __init__(self) -> None:
        self.tables: Dict[str, List[Dict[str, Any]]] = {}
        self.find_many_calls: List[Dict[str, Any]] = []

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
        self.find_many_calls.append({"model": model, "where": where, "order_by": order_by, "limit": limit})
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

    async def delete(
        self,
        model: str,
        where: List[Dict[str, Any]],
        namespace: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        rows = self._table(model)
        for index, row in enumerate(rows):
            if self._matches(row, where):
                return rows.pop(index)
        return None

    async def delete_many(
        self,
        model: str,
        where: List[Dict[str, Any]],
        namespace: Optional[str] = None,
    ) -> int:
        rows = self._table(model)
        retained = [row for row in rows if not self._matches(row, where)]
        deleted = len(rows) - len(retained)
        self.tables[model] = retained
        return deleted


@pytest.mark.parametrize(
    "case",
    PARITY_CASES,
    ids=[f"{index}:{case['contentType'][:24]!r}:{str(case['fileName'])[:16]!r}" for index, case in enumerate(PARITY_CASES)],
)
def test_download_headers_match_the_typescript_reference(case: Dict[str, Any]) -> None:
    headers = build_download_headers(case["contentType"], case["size"], case["fileName"])
    assert headers == case["expected"]


def test_parity_fixture_covers_the_required_classes() -> None:
    by_type = {case["contentType"]: case["expected"] for case in PARITY_CASES if case["fileName"] == "photo.png"}
    # Accepted raster preview inline; active HTML/SVG and unknown types as attachments.
    assert by_type["image/png"]["Content-Disposition"].startswith("inline;")
    for active in ("text/html", "image/svg+xml", "application/xhtml+xml", "text/javascript", "application/x-unknown", ""):
        assert by_type[active]["Content-Disposition"].startswith("attachment;")
        assert by_type[active]["Content-Type"] == "application/octet-stream"
        assert by_type[active]["Content-Security-Policy"] == SANDBOX_CSP
    assert all(case["expected"]["X-Content-Type-Options"] == "nosniff" for case in PARITY_CASES)
    # Long names are shortened to the header cap.
    assert any(len(str(case["fileName"])) > MAX_CONTENT_DISPOSITION_LENGTH for case in PARITY_CASES)
    assert all(len(case["expected"]["Content-Disposition"]) <= MAX_CONTENT_DISPOSITION_LENGTH for case in PARITY_CASES)


def test_inline_list_and_header_edges() -> None:
    assert "image/svg+xml" not in INLINE_SAFE_CONTENT_TYPES
    assert "text/html" not in INLINE_SAFE_CONTENT_TYPES
    assert is_inline_safe_content_type("IMAGE/JPG")
    assert not is_inline_safe_content_type(None)
    assert not is_inline_safe_content_type(b"image/png")
    assert content_disposition("attachment") == "attachment"
    assert content_disposition("inline", None) == "inline"
    with pytest.raises(ValueError):
        content_disposition("Inline", "a.png")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        build_download_headers("image/png", -1, "a.png")
    with pytest.raises(ValueError):
        build_download_headers("image/png", True, "a.png")
    pdf = build_download_headers("application/pdf", 1)
    assert pdf["Content-Disposition"] == "inline"
    assert pdf["Content-Security-Policy"] == PDF_CSP


def test_a_huge_name_is_shortened_quickly_and_keeps_its_extension() -> None:
    started = time.monotonic()
    disposition = build_download_headers("text/plain", 1, "é" * 200_000 + ".txt")["Content-Disposition"]
    assert time.monotonic() - started < 0.5
    assert len(disposition) <= MAX_CONTENT_DISPOSITION_LENGTH
    assert disposition.endswith(".txt")


def test_build_proxy_download_response_wraps_a_stream_result() -> None:
    stream = object()
    response = build_proxy_download_response(
        {"stream": stream, "contentType": "text/html", "size": 3, "fileName": "page.html", "mimeType": "text/html"}
    )
    assert isinstance(response, ProxyDownloadResponse)
    assert response.status == 200
    assert response.stream is stream
    reference = build_download_headers("text/html", 3, "page.html")
    # The parity headers stay exactly the TypeScript reference; the response layer adds caching.
    assert "Cache-Control" not in reference
    assert response.headers == {**reference, "Cache-Control": "private, no-store"}
    assert response.headers["Content-Disposition"].startswith('attachment; filename="page.html"')


def test_every_proxy_download_response_is_private_and_not_stored() -> None:
    response = ProxyDownloadResponse(stream=object(), headers={"cache-control": "public, max-age=3600", "X-A": "1"})
    assert response.headers == {"X-A": "1", "Cache-Control": "private, no-store"}
    assert ProxyDownloadResponse(stream=object()).headers == {"Cache-Control": "private, no-store"}


# --- In-process HTTP mount -------------------------------------------------


class BodyStorage:
    """Storage whose objects have real bodies; records every stream it opens."""

    def __init__(self) -> None:
        self.objects: Dict[str, bytes] = {}
        self.opened: List[str] = []
        self.name = "body"

    async def open_download_stream(self, key: str, target: Optional[str] = None) -> Any:
        self.opened.append(key)
        body = self.objects[key]

        async def chunks() -> Any:
            yield body[:2]
            yield body[2:]

        return chunks()


def mount(fn: FileFn) -> Callable[[Dict[str, Any], Any, Any], Awaitable[None]]:
    """A minimal ASGI host: authenticated file proxy routes and an optional-auth share route."""

    async def send_response(send: Any, response: ProxyDownloadResponse) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": response.status,
                "headers": [(name.encode("latin-1"), value.encode("latin-1")) for name, value in response.headers.items()],
            }
        )
        async for chunk in response.stream:
            await send({"type": "http.response.body", "body": chunk, "more_body": True})
        await send({"type": "http.response.body", "body": b"", "more_body": False})

    async def send_error(send: Any, error: FileFnError) -> None:
        body = json.dumps(error.to_json()).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": error.status,
                "headers": [(b"content-type", b"application/json")],
            }
        )
        await send({"type": "http.response.body", "body": body})

    async def app(scope: Dict[str, Any], receive: Any, send: Any) -> None:
        assert scope["type"] == "http"
        headers = {name.decode("latin-1"): value.decode("latin-1") for name, value in scope["headers"]}
        # Mirrors the README adoption example: the host's auth leaves principalId as
        # given (None when signed out) and every auth decision uses is_anonymous_principal.
        ctx = FileProviderContext(principalId=headers.get("x-test-principal"), tenantId="org_123", requestId="req_http")
        signed_in = not is_anonymous_principal(ctx.principalId)
        parts = scope["path"].strip("/").split("/")
        try:
            if parts[:2] == ["proxy", "files"] and parts[-1] == "download":
                if not signed_in:
                    raise FileFnError("FILEFN_AUTH_REQUIRED", "Authentication required", 401)
                version_id = parts[4] if len(parts) == 6 and parts[3] == "versions" else None
                response = await fn.get_file_download_response({"fileId": parts[2], "versionId": version_id}, ctx)
            elif parts[:2] == ["proxy", "share-links"] and len(parts) == 4 and parts[3] == "download":
                response = await fn.get_share_link_download_response(
                    {"token": parts[2], "isAuthenticated": signed_in}, ctx
                )
            else:
                raise FileFnError("FILEFN_NOT_FOUND", "Not found", 404)
        except FileFnError as error:
            await send_error(send, error)
            return
        await send_response(send, response)

    return app


async def add_file(
    db: FakeDB,
    storage: BodyStorage,
    file_id: str,
    name: str,
    mime_type: str,
    body: bytes,
    extra_versions: Optional[List[Dict[str, Any]]] = None,
) -> None:
    now = datetime.now(timezone.utc).isoformat()
    version_id = f"{file_id}_v1"
    await db.create(
        model="files",
        data={
            "fileId": file_id,
            "currentVersionId": version_id,
            "ownerId": "alice",
            "tenantId": "org_123",
            "visibility": "private",
            "policy": "default",
            "mimeType": mime_type,
            "size": len(body),
            "name": name,
            "metadata": {},
            "createdAt": now,
            "updatedAt": now,
        },
    )
    for version in [{"versionId": version_id, "mimeType": mime_type, "body": body}] + (extra_versions or []):
        key = f"org_123/alice/{file_id}/{version['versionId']}"
        storage.objects[key] = version["body"]
        await db.create(
            model="fileVersions",
            data={
                "versionId": version["versionId"],
                "fileId": file_id,
                "storageKey": key,
                "mimeType": version["mimeType"],
                "size": len(version["body"]),
                "checksumSha256Base64": None,
                "tenantId": "org_123",
                "createdAt": now,
            },
        )


@pytest.fixture
async def served() -> Any:
    db = FakeDB()
    storage = BodyStorage()
    fn = create_file_fn(FileFnConfig(db=db, storage=storage))
    await add_file(db, storage, "png", "photo.png", "image/png", b"\x89PNG-bytes")
    await add_file(db, storage, "html", "page.html", "text/html; charset=utf-8", b"<script>alert(document.domain)</script>")
    await add_file(db, storage, "svg", "logo.svg", "image/svg+xml", b'<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')
    await add_file(db, storage, "unknown", "blob.weird", "application/x-filefn-unknown", b"??")
    await add_file(db, storage, "named", 'résumé "x".pdf', "application/pdf", b"%PDF-1.7")
    await add_file(
        db,
        storage,
        "mixed",
        "avatar.png",
        "image/png",
        b"\x89PNG-current",
        extra_versions=[{"versionId": "mixed_html", "mimeType": "text/html", "body": b"<b>old</b>"}],
    )
    transport = httpx.ASGITransport(app=mount(fn))
    async with httpx.AsyncClient(transport=transport, base_url="http://app.test") as client:
        yield SimpleNamespace(client=client, db=db, storage=storage, fn=fn)


def alice() -> Dict[str, str]:
    return {"x-test-principal": "alice"}


def assert_attachment(response: httpx.Response, ascii_name: str) -> None:
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/octet-stream"
    assert response.headers["content-disposition"].startswith(f'attachment; filename="{ascii_name}"')
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["content-security-policy"] == SANDBOX_CSP
    assert response.headers["cache-control"] == "private, no-store"


async def test_file_route_serves_a_raster_image_inline(served: Any) -> None:
    response = await served.client.get("/proxy/files/png/download", headers=alice())
    assert response.status_code == 200
    assert response.content == b"\x89PNG-bytes"
    assert response.headers["content-type"] == "image/png"
    assert response.headers["content-length"] == str(len(b"\x89PNG-bytes"))
    assert response.headers["content-disposition"] == "inline; filename=\"photo.png\"; filename*=UTF-8''photo.png"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["content-security-policy"] == SANDBOX_CSP
    assert response.headers["cache-control"] == "private, no-store"


@pytest.mark.parametrize(
    ("file_id", "ascii_name", "body"),
    [
        ("html", "page.html", b"<script>alert(document.domain)</script>"),
        ("svg", "logo.svg", b'<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'),
        ("unknown", "blob.weird", b"??"),
    ],
)
async def test_file_route_serves_active_and_unknown_types_as_attachments(
    served: Any, file_id: str, ascii_name: str, body: bytes
) -> None:
    response = await served.client.get(f"/proxy/files/{file_id}/download", headers=alice())
    assert_attachment(response, ascii_name)
    assert response.content == body


async def test_file_route_encodes_the_stored_name(served: Any) -> None:
    response = await served.client.get("/proxy/files/named/download", headers=alice())
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert response.headers["content-disposition"] == (
        "inline; filename=\"r_sum_ _x_.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22x%22.pdf"
    )
    assert response.headers["content-security-policy"] == PDF_CSP
    assert response.headers["cache-control"] == "private, no-store"


async def test_versioned_route_labels_the_served_version_by_its_own_type(served: Any) -> None:
    # The file row says image/png, but the requested version holds HTML.
    response = await served.client.get("/proxy/files/mixed/versions/mixed_html/download", headers=alice())
    assert_attachment(response, "avatar.png")
    assert response.content == b"<b>old</b>"
    current = await served.client.get("/proxy/files/mixed/versions/mixed_v1/download", headers=alice())
    assert current.headers["content-type"] == "image/png"
    assert current.headers["content-disposition"].startswith("inline;")
    assert current.headers["cache-control"] == "private, no-store"


async def test_file_route_reads_under_get_file_rules_before_opening_storage(served: Any) -> None:
    refused = await served.client.get("/proxy/files/html/download", headers={"x-test-principal": "mallory"})
    assert refused.status_code in (403, 404)
    assert "content-disposition" not in refused.headers
    missing = await served.client.get("/proxy/files/png/versions/html_v1/download", headers=alice())
    assert missing.status_code == 404
    assert served.storage.opened == []


async def share_downloads(db: FakeDB) -> List[int]:
    return [row["downloads"] for row in await db.find_many("fileShares", where=[])]


async def test_share_route_serves_html_as_an_attachment_and_counts_once(served: Any) -> None:
    share = await served.fn.create_share_link({"fileId": "html"}, SimpleNamespace(principalId="alice", tenantId="org_123"))
    response = await served.client.get(f"/proxy/share-links/{share['token']}/download")
    assert_attachment(response, "page.html")
    assert response.content == b"<script>alert(document.domain)</script>"
    assert await share_downloads(served.db) == [1]


async def test_share_route_serves_a_raster_image_inline(served: Any) -> None:
    share = await served.fn.create_share_link({"fileId": "png"}, SimpleNamespace(principalId="alice", tenantId="org_123"))
    response = await served.client.get(f"/proxy/share-links/{share['token']}/download")
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    assert response.headers["content-disposition"] == "inline; filename=\"photo.png\"; filename*=UTF-8''photo.png"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["content-security-policy"] == SANDBOX_CSP
    assert response.headers["cache-control"] == "private, no-store"


async def test_share_route_keeps_link_checks_and_counts_nothing_it_refuses(served: Any) -> None:
    owner = SimpleNamespace(principalId="alice", tenantId="org_123")
    share = await served.fn.create_share_link({"fileId": "svg", "requiresAuth": True}, owner)
    anonymous = await served.client.get(f"/proxy/share-links/{share['token']}/download")
    assert anonymous.status_code == 401
    assert served.storage.opened == []
    assert await share_downloads(served.db) == [0]
    signed_in = await served.client.get(f"/proxy/share-links/{share['token']}/download", headers=alice())
    assert_attachment(signed_in, "logo.svg")
    assert await share_downloads(served.db) == [1]


@pytest.mark.parametrize(
    "caller_headers",
    [{}, {"x-test-principal": ""}, {"x-test-principal": "anonymous"}],
    ids=["no-principal", "empty-principal", "anonymous-principal"],
)
async def test_documented_share_mount_refuses_every_unauthenticated_caller(
    served: Any, caller_headers: Dict[str, str]
) -> None:
    # The README derives isAuthenticated with is_anonymous_principal; a default
    # FileProviderContext() (principalId None) must not pass a requiresAuth link.
    assert FileProviderContext().principalId is None
    owner = SimpleNamespace(principalId="alice", tenantId="org_123")
    share = await served.fn.create_share_link({"fileId": "png", "requiresAuth": True}, owner)
    response = await served.client.get(f"/proxy/share-links/{share['token']}/download", headers=caller_headers)
    assert response.status_code == 401
    assert served.storage.opened == []
    assert await share_downloads(served.db) == [0]


async def test_share_headers_are_built_before_storage_opens_or_the_link_counts(served: Any) -> None:
    owner = SimpleNamespace(principalId="alice", tenantId="org_123")
    share = await served.fn.create_share_link({"fileId": "png"}, owner)
    await served.db.update(model="fileVersions", where=[{"field": "versionId", "operator": "eq", "value": "png_v1"}], data={"size": -1})
    with pytest.raises(ValueError):
        await served.fn.get_share_link_download_response({"token": share["token"]}, owner)
    assert served.storage.opened == []
    assert await share_downloads(served.db) == [0]


async def test_existing_descriptors_and_stream_results_keep_their_shape(served: Any) -> None:
    owner = SimpleNamespace(principalId="alice", tenantId="org_123")
    file_service = served.fn.file_service
    assert await file_service.get_download_url("html", None, owner) == {"url": "/proxy/files/html/download"}
    stream_result = await file_service.get_download_stream("html", None, owner)
    assert set(stream_result) == {"stream", "contentType", "size"}
    assert stream_result["contentType"] == "text/html; charset=utf-8"

    share = await served.fn.create_share_link({"fileId": "html"}, owner)
    descriptor = await served.fn.download_via_share_link({"token": share["token"]}, owner)
    assert descriptor == {
        "url": f"/proxy/share-links/{share['token']}/download",
        "fileName": "page.html",
        "mimeType": "text/html; charset=utf-8",
    }
    shared = await served.fn.shares_service.get_download_stream_via_share_link(share["token"], owner)
    assert set(shared) == {"stream", "contentType", "size", "fileName", "mimeType"}
    assert shared["contentType"] == "text/html; charset=utf-8"
