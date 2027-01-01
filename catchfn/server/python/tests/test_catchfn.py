import json

import pytest
from superfunctions.http import HttpMethod, Route, RouteContext

from catchfn import CatchFnService, create_catchfn_router

REPORT = {
    "id": "bug_1",
    "timestamp": 1,
    "title": "Checkout failed",
    "severity": "high",
    "breadcrumbs": [{"type": "navigation", "timestamp": 0, "message": "/checkout"}],
}


class MemoryAdapter:
    """The three adapter operations the service uses, called with parameter objects."""

    def __init__(self):
        self.tables = {}

    async def create(self, params):
        self.tables.setdefault(params.model, []).append(params.data)
        return params.data

    async def find_one(self, params):
        (clause,) = params.where
        assert clause.operator == "eq"
        rows = self.tables.get(params.model, [])
        return next((row for row in rows if row[clause.field] == clause.value), None)

    async def find_many(self, params):
        rows = list(self.tables.get(params.model, []))
        for order in reversed(params.order_by):
            rows.sort(key=lambda row: row[order.field], reverse=order.direction == "desc")
        return rows[params.offset : params.offset + params.limit]


class JsonRequest:
    headers = {}

    def __init__(self, body):
        self._body = body

    async def body(self):
        return json.dumps(self._body).encode()


@pytest.fixture
def adapter():
    return MemoryAdapter()


@pytest.fixture
def call(adapter):
    routes = {
        (route.method, route.path): route
        for route in create_catchfn_router(
            CatchFnService(adapter), authorize=lambda request: True
        )
    }
    assert all(isinstance(route, Route) for route in routes.values())
    assert set(routes) == {
        (HttpMethod.POST, "/bugs"),
        (HttpMethod.GET, "/bugs/:id"),
        (HttpMethod.GET, "/bugs"),
    }

    async def _call(method, path, body=None, params=None, query=None):
        context = RouteContext(
            params=params or {}, query=query or {}, url=f"http://localhost{path}", method=method
        )
        response = await routes[(method, path)].handler(JsonRequest(body), context)
        return response.status, json.loads(json.dumps(response.body))

    return _call


async def test_creates_and_reads_a_report(adapter, call):
    status, created = await call(HttpMethod.POST, "/bugs", REPORT)
    assert status == 201
    assert created["id"] == "bug_1"
    assert len(adapter.tables["catchfn_bugs"]) == 1

    status, bug = await call(HttpMethod.GET, "/bugs/:id", params={"id": "bug_1"})
    assert status == 200
    assert bug["title"] == "Checkout failed"
    assert bug["severity"] == "high"
    assert bug["breadcrumbs"][0]["message"] == "/checkout"
    assert bug["receivedAt"] > 0


async def test_stores_the_receipt_time_in_whole_milliseconds(adapter, call):
    await call(HttpMethod.POST, "/bugs", REPORT)
    (stored,) = adapter.tables["catchfn_bugs"]
    assert isinstance(stored["receivedAt"], int)


async def test_lists_reports_newest_first(call):
    for timestamp in (1, 3, 2):
        body = {**REPORT, "id": f"bug_{timestamp}", "timestamp": timestamp}
        assert (await call(HttpMethod.POST, "/bugs", body))[0] == 201

    status, bugs = await call(HttpMethod.GET, "/bugs")
    assert status == 200
    assert [bug["id"] for bug in bugs] == ["bug_3", "bug_2", "bug_1"]

    _, page = await call(HttpMethod.GET, "/bugs", query={"limit": "1", "offset": "1"})
    assert [bug["id"] for bug in page] == ["bug_2"]


@pytest.mark.parametrize("field", ["title", "severity"])
async def test_refuses_a_report_without_a_required_field(adapter, call, field):
    body = {key: value for key, value in REPORT.items() if key != field}
    assert (await call(HttpMethod.POST, "/bugs", body))[0] == 400
    assert adapter.tables == {}


async def test_unknown_report_is_not_found(call):
    assert (await call(HttpMethod.GET, "/bugs/:id", params={"id": "missing"}))[0] == 404
