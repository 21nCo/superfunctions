"""The canonical gateway removes caller-identity headers a client sends."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import pytest
from superfunctions.http import Response

from authfn.plugins.gateway_routing import (
    ASSERTION_HEADER,
    CanonicalGateway,
    CanonicalGatewayOptions,
    CanonicalRoutingConfig,
    GatewayCell,
    GatewayIdentity,
    IdentityPlacement,
    InMemoryIdentityPlacementDirectory,
    InMemoryRoutingReplayStore,
    RoutingKeyring,
    RoutingSigningKey,
    create_cell_routing_middleware,
)

from .support import TestRequest

AUTHORITY = "https://account.example.com"
IDENTITY_KEY = "person:ada"
GLOBAL_ROUTE = "/auth/environment"
IDENTITY_ROUTE = "/auth/session"
KEYRING = RoutingKeyring(
    active=RoutingSigningKey("routing-test", "test-routing-secret-with-enough-entropy")
)

# Headers a client owns, which must reach the backend unchanged.
CLIENT_HEADERS = {
    "authorization": "Bearer test-bearer-ada",
    "x-api-key": "test-api-key",
    "cookie": "authfn_session=test-session",
    "x-authfn-csrf": "test-csrf",
    "x-authfn-callers": "kept",
    "x-caller-note": "kept",
}

PLAIN_FIELDS = {
    "x-authfn-caller-identity": "person:forged",
    "x-authfn-caller-key-id": "forged-key-id",
    "x-authfn-caller-scopes": "forged:admin",
}

FORMS = {
    "lower case": PLAIN_FIELDS,
    "mixed case": {
        name.replace("x-authfn-caller", "X-AuthFn-CALLER"): value
        for name, value in PLAIN_FIELDS.items()
    },
    "repeated in different cases": {
        spelling: value
        for name, value in PLAIN_FIELDS.items()
        for spelling in (name, name.upper(), name.title())
    },
    "underscored": {name.replace("-", "_"): value for name, value in PLAIN_FIELDS.items()},
    "partly underscored": {
        name.replace("caller-", "caller_"): value for name, value in PLAIN_FIELDS.items()
    },
    # The whole prefix is reserved, not only the names a gateway sets today.
    "unlisted name": {"x-authfn-caller-tenant": "forged-tenant"},
}

each_form = pytest.mark.parametrize("fields", list(FORMS.values()), ids=list(FORMS))


def placement(region_id: str, epoch: int) -> IdentityPlacement:
    return IdentityPlacement(IDENTITY_KEY, region_id, epoch, updated_at="2026-12-26T00:00:00Z")


def forged_headers(headers: Dict[str, str]) -> Dict[str, str]:
    return {
        name: value
        for name, value in headers.items()
        if name.lower().replace("_", "-").startswith("x-authfn-caller-") or "forged" in value
    }


class Harness:
    """A gateway whose host callbacks and cells record the headers of every request they get."""

    def __init__(self) -> None:
        self.directory = InMemoryIdentityPlacementDirectory([placement("us-east-1", 1)])
        self.resolved: List[Dict[str, str]] = []
        self.handled_globally: List[Dict[str, str]] = []
        self.dispatched: List[Dict[str, str]] = []
        self.regions: List[str] = []
        self.cells = {region: self._cell(region) for region in ("us-east-1", "eu-west-1")}
        self.gateway = CanonicalGateway(
            CanonicalGatewayOptions(
                public_authority=AUTHORITY,
                placement_directory=self.directory,
                keyring=KEYRING,
                resolve_identity=self._resolve_identity,
                select_initial_region=lambda _identity, _request: "us-east-1",
                resolve_cell=lambda region: GatewayCell(region, f"cell:{region}", region),
                dispatch=self._dispatch,
                handle_global=self._handle_global,
                placement_cache_ttl_seconds=60,
            )
        )

    def _cell(self, region_id: str) -> Any:
        return create_cell_routing_middleware(
            CanonicalRoutingConfig(
                mode="gateway",
                public_authority=AUTHORITY,
                placement_directory=self.directory,
                cell_region_id=region_id,
                cell_audience=f"cell:{region_id}",
                keyring=KEYRING,
                replay_store=InMemoryRoutingReplayStore(),
            )
        )

    def _resolve_identity(self, request: Any, _classification: Any) -> Optional[GatewayIdentity]:
        self.resolved.append(dict(request.headers))
        if request.headers.get("authorization") != CLIENT_HEADERS["authorization"]:
            return None
        return GatewayIdentity(IDENTITY_KEY)

    def _handle_global(self, request: Any, _classification: Any) -> Response:
        self.handled_globally.append(dict(request.headers))
        return Response(status=200, body={"ok": True})

    async def _dispatch(self, region_id: str, request: Any) -> Response:
        self.dispatched.append(dict(request.headers))
        self.regions.append(region_id)

        async def execute(_request: Any, _context: Any) -> Response:
            return Response(status=200, body={"executedIn": region_id})

        response: Response = await self.cells[region_id](request, None, execute)
        return response

    async def send(self, path: str, headers: Dict[str, str]) -> Response:
        return await self.gateway.handle(
            TestRequest("GET", f"{AUTHORITY}{path}", headers=headers)
        )


@each_form
async def test_removes_the_fields_before_the_resolver_and_the_first_dispatch(
    fields: Dict[str, str],
) -> None:
    harness = Harness()

    response = await harness.send(IDENTITY_ROUTE, {**CLIENT_HEADERS, **fields})

    assert response.status == 200
    assert len(harness.resolved) == len(harness.dispatched) == 1
    for headers in (*harness.resolved, *harness.dispatched):
        assert forged_headers(headers) == {}
        assert CLIENT_HEADERS.items() <= headers.items()


@each_form
async def test_removes_the_fields_before_the_global_handler(fields: Dict[str, str]) -> None:
    harness = Harness()

    response = await harness.send(GLOBAL_ROUTE, {**CLIENT_HEADERS, **fields})

    assert response.status == 200
    assert harness.dispatched == []
    [headers] = harness.handled_globally
    assert forged_headers(headers) == {}
    assert CLIENT_HEADERS.items() <= headers.items()


@each_form
async def test_removes_the_fields_from_the_retry_after_a_stale_placement(
    fields: Dict[str, str],
) -> None:
    harness = Harness()
    # The gateway caches this placement, so the next request goes to the old region first.
    assert (await harness.send(IDENTITY_ROUTE, CLIENT_HEADERS)).status == 200
    await harness.directory.compare_and_set(
        identity_key=IDENTITY_KEY,
        expected_epoch=1,
        expected_state="active",
        placement=placement("eu-west-1", 2),
    )

    response = await harness.send(IDENTITY_ROUTE, {**CLIENT_HEADERS, **fields})

    assert response.body == {"executedIn": "eu-west-1"}
    assert harness.regions == ["us-east-1", "us-east-1", "eu-west-1"]
    for headers in harness.dispatched:
        assert forged_headers(headers) == {}
        assert CLIENT_HEADERS.items() <= headers.items()


@each_form
async def test_the_fields_cannot_stand_in_for_an_identity(fields: Dict[str, str]) -> None:
    harness = Harness()

    response = await harness.send(IDENTITY_ROUTE, dict(fields))

    assert response.status == 400
    assert [forged_headers(headers) for headers in harness.resolved] == [{}]
    assert harness.dispatched == []


async def test_removes_an_underscored_routing_assertion() -> None:
    harness = Harness()

    response = await harness.send(
        IDENTITY_ROUTE, {**CLIENT_HEADERS, "x_authfn_routing_assertion": "forged"}
    )

    assert response.status == 200
    [headers] = harness.dispatched
    assert "x_authfn_routing_assertion" not in headers
    assert headers[ASSERTION_HEADER] != "forged"
    assert all("x_authfn_routing_assertion" not in seen for seen in harness.resolved)
