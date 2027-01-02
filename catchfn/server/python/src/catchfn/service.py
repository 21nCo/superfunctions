"""Validated durable bug reports using the shared adapter contract."""

from __future__ import annotations

import json
import math
import re
import time
from collections.abc import Callable
from typing import Any

from pydantic import AnyHttpUrl, TypeAdapter, ValidationError
from superfunctions.db import (
    Adapter,
    CreateParams,
    DeleteManyParams,
    Direction,
    FindManyParams,
    FindOneParams,
    Operator,
    OrderBy,
    WhereClause,
)

from .redaction import _redact_report, redact_id
from .schema import validate_table_name
from .types import JS_SPACE, STORED, AppContext, BugReportEvent

_MAX_SAFE_INTEGER = 2**53 - 1
_SCAN_PAGE = 500
# Parses as browsers and the TypeScript server do.
_HTTP_URL = TypeAdapter(AnyHttpUrl)


class CatchFnValidationError(ValueError):
    """`field` names the report field at fault; it is never text from the caller."""

    def __init__(self, message: str, field: str | None = None):
        super().__init__(message)
        self.field = field


class CatchFnConflictError(ValueError):
    pass


def _json(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
    )


def _is_attachment_url(url: str) -> bool:
    """`http:`, `https:` or a relative path, without user information."""
    # Browsers trim or drop these characters, which could hide a scheme or an authority.
    if not url or url != url.strip(JS_SPACE) or re.search(r"[\x00-\x1f\x7f]", url):
        return False
    absolute = re.match(r"https?://([^/\\?#]+)", url, re.IGNORECASE)
    if absolute:
        if "@" in absolute.group(1):
            return False
        try:
            _HTTP_URL.validate_python(url)
        except ValidationError:
            return False
        return True
    return not re.match(r"[a-z][a-z0-9+.-]*:|[\\/]{2}", url, re.IGNORECASE)


def _check_report(report: BugReportEvent) -> None:
    """Rules for new reports only: rows stored before them must stay readable."""
    if not report.id.strip(JS_SPACE):
        raise CatchFnValidationError("Invalid id", "id")
    if report.timestamp > _MAX_SAFE_INTEGER or not report.timestamp.is_integer():
        raise CatchFnValidationError("Invalid timestamp", "timestamp")
    for attachment in report.attachments or []:
        if attachment.url is not None and not _is_attachment_url(attachment.url):
            raise CatchFnValidationError("Invalid attachment url", "attachments")
        if attachment.dataUrl is not None and not re.match(
            r"data:[^,#]*,", attachment.dataUrl, re.IGNORECASE
        ):
            raise CatchFnValidationError("Invalid attachment dataUrl", "attachments")


def _fits_column(value: str) -> bool:
    """Fits a 200 character text column. PostgreSQL stores no NUL in text, and UTF-8
    has no half of a surrogate pair."""
    return len(value) <= 200 and not re.search("[\x00\ud800-\udfff]", value)


def _check_numbers(value: Any) -> None:
    """JSON has no infinity, which is how Python reads a number that is too large, such as
    1e400. Pydantic would store it as null."""
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("Number is too large")
    if isinstance(value, dict):
        value = value.values()
    elif not isinstance(value, (list, tuple, set, frozenset)):
        return
    for item in value:
        _check_numbers(item)


def _check_columns(report: BugReportEvent) -> None:
    """Takes the redacted report: a replacement can be longer than what it replaces."""
    for field, value in (
        ("id", report.id),
        ("app", report.app.name if report.app else None),
        ("sessionId", report.sessionId),
        ("replayId", report.replayId),
        ("integration", (report.integration or {}).get("issueId")),
    ):
        if value is not None and not _fits_column(value):
            raise CatchFnValidationError(f"Invalid {field}", field)


def _tag(value: str) -> str:
    # Lowercase hex, as the TypeScript server: safe under LIKE on every backend.
    return "|" + value.encode().hex() + "|"


def _app_key(app: str) -> str:
    """Starts the `tags` column of every new row: the app name, exact under every
    collation, as the TypeScript server writes it. No tag filter matches it."""
    return f"|app:{app.encode().hex()}|"


def _same_row(tags: Any) -> tuple[str, str | None]:
    """The column and value that match a stored row by the `tags` it was read with, and no
    new row of another application: that one starts with its own app key. Rows from before
    the key can hold nothing, or a list from before the payload column, which not every
    database can compare. New rows always have both."""
    if isinstance(tags, str):
        return "tags", tags
    return ("tags" if tags is None else "payload"), None


def _stored_report(row: dict[str, Any]) -> BugReportEvent:
    report = _read_row(row)
    received_at = row.get("receivedAt")
    # Some drivers return BIGINT columns as text.
    if received_at is not None:
        report.receivedAt = int(received_at)
    return report


def _content(report: BugReportEvent) -> str:
    return _json(
        report.model_dump(mode="json", exclude_unset=True, exclude={"receivedAt"})
    )


def _read_row(row: dict[str, Any]) -> BugReportEvent:
    payload = row.get("payload")
    if payload is None:
        # Rows written before the payload column existed hold the report directly.
        # Drop storage-only projections and decode the ones that shadow report fields.
        legacy = {
            k: v
            for k, v in row.items()
            if k not in ("payload", "receivedAt", "issueId", "app", "tags")
            and v is not None
        }
        app = row.get("app")
        if isinstance(app, dict):
            legacy["app"] = app
        elif isinstance(app, str) and app:
            legacy["app"] = {"name": app}
        tags = row.get("tags")
        if isinstance(tags, list):
            legacy["tags"] = [tag for tag in tags if isinstance(tag, str) and tag]
        elif isinstance(tags, str) and tags.startswith("["):
            try:
                decoded = json.loads(tags)
            except ValueError:
                decoded = None
            if isinstance(decoded, list):
                legacy["tags"] = [
                    tag for tag in decoded if isinstance(tag, str) and tag
                ]
        return _read_stored(legacy)
    return _read_stored(json.loads(payload) if isinstance(payload, str) else payload)


def _read_stored(data: dict[str, Any]) -> BugReportEvent:
    """Stored rows predate today's write limits (e.g. 2,000-character titles): read them
    as stored instead of failing the whole page, as the TypeScript reader does."""
    try:
        return BugReportEvent.model_validate(data, context=STORED)
    except ValidationError:
        # Same typed model (nested app, user, attachments) without today's write limits.
        return _StoredBugReport.model_validate(data, context=STORED)


class _StoredAppContext(AppContext):
    name: str


class _StoredBugReport(BugReportEvent):
    """Read model for stored rows written before today's length and count limits."""

    id: str
    timestamp: float
    title: str
    description: str | None = None
    app: _StoredAppContext | None = None
    tags: list[str] | None = None


class CatchFnService:
    def __init__(
        self,
        db: Adapter,
        table_name: str = "catchfn_bugs",
        *,
        app: str | None = None,
        max_payload_size: int = 262144,
        retention_days: float = 30,
        now: Callable[[], float] | None = None,
    ):
        self.db = db
        self.table_name = validate_table_name(table_name)
        # A scope that redaction would change could never match a stored row.
        if app is not None and (
            not isinstance(app, str)
            or not app.strip()
            or not _fits_column(app)
            or redact_id(app) != app
        ):
            raise CatchFnValidationError(
                "Invalid app scope; omit app for an unscoped service"
            )
        self.app = app
        self.max_payload_size = max_payload_size
        self.retention_days = retention_days
        self.now = now or (lambda: time.time() * 1000)
        if (
            isinstance(max_payload_size, bool)
            or not isinstance(max_payload_size, int)
            or max_payload_size < 1
        ):
            raise CatchFnValidationError("Invalid max_payload_size")
        if not math.isfinite(retention_days) or retention_days < 0:
            raise CatchFnValidationError("Invalid retention_days")

    def _where(self, extra: list[WhereClause] | None = None) -> list[WhereClause]:
        return ([WhereClause(field="app", value=self.app)] if self.app else []) + (
            extra or []
        )

    def _owns(self, row: dict[str, Any]) -> bool:
        return self.app is None or row.get("app") == self.app

    async def _repeated(self, report_id: str, payload: str) -> BugReportEvent | None:
        existing = await self.get_bug(report_id)
        if existing and _content(existing) != payload:
            raise CatchFnConflictError("Bug id already exists with different content")
        return existing

    async def create_bug(self, report: BugReportEvent) -> BugReportEvent:
        _check_report(report)
        try:
            _check_numbers(report.model_dump(exclude_unset=True))
            value = _redact_report(
                report.model_dump(
                    mode="json", exclude_unset=True, exclude={"receivedAt"}
                )
            )
            canonical = BugReportEvent.model_validate(value)
            payload = _json(value)
            size = len(payload.encode("utf-8"))
        except (ValueError, RecursionError):
            raise CatchFnValidationError("Invalid bug report") from None
        _check_columns(canonical)
        if size > self.max_payload_size:
            raise CatchFnValidationError("Bug report exceeds max_payload_size")
        app = canonical.app.name if canonical.app else self.app or "default"
        if self.app and app != self.app:
            raise CatchFnValidationError("Application does not match service scope")
        existing = await self._repeated(canonical.id, payload)
        if existing:
            return existing
        canonical.receivedAt = int(self.now())
        try:
            # Columns take the redacted values only.
            await self.db.create(
                CreateParams(
                    model=self.table_name,
                    data={
                        "id": canonical.id,
                        "app": app,
                        "timestamp": int(canonical.timestamp),
                        "receivedAt": canonical.receivedAt,
                        "severity": canonical.severity.value,
                        "tags": _app_key(app)
                        + "".join(_tag(tag) for tag in canonical.tags or []),
                        "sessionId": canonical.sessionId,
                        "replayId": canonical.replayId,
                        "issueId": (canonical.integration or {}).get("issueId"),
                        "payload": payload,
                    },
                )
            )
        except Exception:
            existing = await self._repeated(canonical.id, payload)
            if existing:
                return existing
            # Ids are unique across the table: one that another app holds is a conflict.
            if await self.db.find_one(
                FindOneParams(
                    model=self.table_name,
                    where=[WhereClause(field="id", value=canonical.id)],
                )
            ):
                raise CatchFnConflictError("Bug id already exists") from None
            raise
        return canonical

    async def get_bug(self, bug_id: str) -> BugReportEvent | None:
        # A row from before redaction can hold the id as it was sent, and lists show it so.
        for value in dict.fromkeys([bug_id, redact_id(bug_id)]):
            if not _fits_column(value):
                continue
            row = await self.db.find_one(
                FindOneParams(
                    model=self.table_name,
                    where=self._where([WhereClause(field="id", value=value)]),
                )
            )
            if row and self._owns(row):
                return _stored_report(row)
        return None

    async def _find(
        self, where: list[WhereClause], **page: Any
    ) -> list[dict[str, Any]]:
        return await self.db.find_many(
            FindManyParams(
                model=self.table_name,
                where=where,
                orderBy=[
                    OrderBy(field="timestamp", direction=Direction.DESC),
                    OrderBy(field="id", direction=Direction.ASC),
                ],
                **page,
            )
        )

    async def _own_rows(
        self, where: list[WhereClause], limit: int, offset: int
    ) -> list[dict[str, Any]]:
        """A page of this service's rows.

        A database that compares text without case returns rows of an app such as
        `SHOP` along with `shop`: they are left out here, and neither fill the page
        nor count for the offset.
        """
        if self.app is None:
            return await self._find(where, limit=limit, offset=offset)
        position, skip = 0, offset
        while skip > 0:
            page = await self._find(
                where, select=["app"], limit=_SCAN_PAGE, offset=position
            )
            for row in page:
                if skip == 0:
                    break
                position += 1
                skip -= self._owns(row)
            if skip > 0 and len(page) < _SCAN_PAGE:
                return []
        rows: list[dict[str, Any]] = []
        while len(rows) < limit:
            page = await self._find(where, limit=limit, offset=position)
            rows.extend(row for row in page if self._owns(row))
            position += len(page)
            if len(page) < limit:
                break
        return rows[:limit]

    async def list_bugs(
        self, limit: int = 50, offset: int = 0, **filters: Any
    ) -> list[BugReportEvent]:
        if (
            isinstance(limit, bool)
            or not isinstance(limit, int)
            or not 1 <= limit <= 200
            or isinstance(offset, bool)
            or not isinstance(offset, int)
            or not 0 <= offset <= _MAX_SAFE_INTEGER
        ):
            raise CatchFnValidationError("Invalid pagination")
        if self.app and filters.get("app") not in (None, self.app):
            raise CatchFnValidationError("Application does not match service scope")
        where = self._where()
        for field in ("app", "severity", "sessionId", "replayId", "issueId"):
            value = filters.get(field)
            if value is None:
                continue
            if not isinstance(value, str) or not _fits_column(value):
                raise CatchFnValidationError("Invalid filter")
            where.append(WhereClause(field=field, value=value))
        for field, operator, whole in (
            ("from_time", Operator.GTE, math.ceil),
            ("to_time", Operator.LTE, math.floor),
        ):
            value = filters.get(field)
            if value is not None:
                if not isinstance(value, (int, float)) or not math.isfinite(value):
                    raise CatchFnValidationError("Invalid time filter")
                # Times are whole milliseconds, which a BIGINT column holds.
                bound = max(-_MAX_SAFE_INTEGER, min(_MAX_SAFE_INTEGER, whole(value)))
                where.append(
                    WhereClause(field="timestamp", operator=operator, value=bound)
                )
        for tag in filters.get("tags", []):
            if not isinstance(tag, str) or not re.fullmatch("[^\ud800-\udfff]+", tag):
                raise CatchFnValidationError("Invalid tag filter")
            where.append(
                WhereClause(field="tags", operator=Operator.CONTAINS, value=_tag(tag))
            )
        return [
            _stored_report(row) for row in await self._own_rows(where, limit, offset)
        ]

    async def cleanup(self, retention_days: float | None = None) -> int:
        days = self.retention_days if retention_days is None else retention_days
        if not math.isfinite(days) or days < 0:
            raise CatchFnValidationError("Invalid retention_days")
        before = int(self.now() - days * 86400000)
        where = self._where(
            [WhereClause(field="receivedAt", operator=Operator.LT, value=before)]
        )
        if self.app is None:
            return await self.db.delete_many(
                DeleteManyParams(model=self.table_name, where=where)
            )
        found: dict[tuple[str, str | None], list[str]] = {}
        # Pages follow the last id: an offset would skip rows when another cleanup
        # deletes some meanwhile.
        after: list[WhereClause] = []
        while True:
            page = await self.db.find_many(
                FindManyParams(
                    model=self.table_name,
                    where=[*where, *after],
                    select=["id", "app", "tags"],
                    orderBy=[OrderBy(field="id", direction=Direction.ASC)],
                    limit=_SCAN_PAGE,
                )
            )
            for row in page:
                if self._owns(row):
                    # An adapter may leave out a column that an old row never had.
                    found.setdefault(_same_row(row.get("tags")), []).append(row["id"])
            if len(page) < _SCAN_PAGE:
                break
            after = [
                WhereClause(field="id", operator=Operator.GT, value=page[-1]["id"])
            ]
        deleted = 0
        for (field, value), ids in found.items():
            # An id can be freed and taken by a new report. The delete itself checks that
            # the row is still old and still this application's.
            operator = Operator.IS_NULL if value is None else Operator.EQ
            same = WhereClause(field=field, operator=operator, value=value)
            for start in range(0, len(ids), _SCAN_PAGE):
                batch = ids[start : start + _SCAN_PAGE]
                clause = WhereClause(field="id", operator=Operator.IN, value=batch)
                deleted += await self.db.delete_many(
                    DeleteManyParams(
                        model=self.table_name, where=[*where, same, clause]
                    )
                )
        return deleted
