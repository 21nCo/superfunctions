"""Keyed gateway request binding, shared vectors, and cross-language assertions."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from dataclasses import fields
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import pytest
from superfunctions.http import Response

from authfn.plugins import gateway_routing
from authfn.plugins.gateway_routing import (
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
from authfn.types import ConfigError

# Synthetic vectors and gateway payloads shared with the TypeScript package's tests.
FIXTURE_PATH = (
    Path(__file__).resolve().parents[2] / "core" / "src" / "__tests__" / "fixtures" / "gateway-request-binding.json"
)
FIXTURE: Dict[str, Any] = json.loads(FIXTURE_PATH.read_text("utf-8"))
AUTHORITY = "https://account.example.com"
KEY = RoutingSigningKey(FIXTURE["keyring"]["keyId"], FIXTURE["keyring"]["secret"])
KEYRING = RoutingKeyring(active=KEY)
CELL = FIXTURE["cell"]
PASSWORD = "test-password"
RESET_TOKEN = "test-reset-token"
PASSWORD_BODY = json.dumps({"email": "ada@example.com", "password": PASSWORD}, separators=(",", ":"))
SIGN_IN = "/auth/sign-in/password"


class Request:
    def __init__(self, url: str, *, method: str = "POST", body: str = "", headers: Optional[Dict[str, str]] = None):
        self.url = url
        self.method = method
        self.headers = dict(headers or {})
        self._payload = body.encode("utf-8")

    async def body(self) -> bytes:
        return self._payload


def b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def sign_encoded(payload_json: str, secret: str = KEY.secret) -> str:  # type: ignore[assignment]
    encoded = b64(payload_json.encode("utf-8"))
    signature = b64(hmac.new(secret.encode("utf-8"), encoded.encode("ascii"), hashlib.sha256).digest())
    return f"{encoded}.{signature}"


def sign(payload: Dict[str, Any]) -> str:
    return sign_encoded(json.dumps(payload, separators=(",", ":")))


def decode(token: str) -> Dict[str, Any]:
    encoded = token.split(".")[0]
    return dict(json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))))


def request_payload(request_id: str, issued_at: int) -> Dict[str, Any]:
    return {
        "kind": "request",
        "keyId": KEY.key_id,
        "identityKey": CELL["identityKey"],
        "regionId": CELL["regionId"],
        "epoch": CELL["epoch"],
        "requestId": request_id,
        "method": "POST",
        "audience": CELL["audience"],
        "issuedAt": issued_at,
        "expiresAt": issued_at + 20,
    }


def directory() -> InMemoryIdentityPlacementDirectory:
    return InMemoryIdentityPlacementDirectory(
        [IdentityPlacement(CELL["identityKey"], CELL["regionId"], CELL["epoch"], updated_at="2026-12-01T00:00:00Z")]
    )


def create_cell(
    *,
    region_id: Optional[str] = None,
    accept_legacy: Optional[bool] = None,
    keyring: Optional[RoutingKeyring] = None,
    placement_directory: Optional[InMemoryIdentityPlacementDirectory] = None,
    replay_store: Optional[Any] = None,
) -> Tuple[Any, List[str]]:
    region = region_id or CELL["regionId"]
    config = CanonicalRoutingConfig(
        mode="gateway",
        public_authority=AUTHORITY,
        placement_directory=placement_directory or directory(),
        cell_region_id=region,
        cell_audience=f"cell:{region}",
        keyring=keyring or KEYRING,
        replay_store=replay_store or InMemoryRoutingReplayStore(),
    )
    if accept_legacy is not None:
        config.accept_legacy_request_binding = accept_legacy
    middleware = create_cell_routing_middleware(config)
    effects: List[str] = []

    async def cell(request: Any) -> Response:
        async def execute(routed: Any, _context: Any) -> Response:
            effects.append(routed.path)
            return Response(status=200, body={"ok": True})

        return await middleware(request, None, execute)

    return cell, effects


async def route_through_gateway(
    binding: str,
    *,
    accept_legacy: Optional[bool] = None,
    url: str = f"{AUTHORITY}{SIGN_IN}",
    gateway_keyring: Optional[RoutingKeyring] = None,
    cell_keyring: Optional[RoutingKeyring] = None,
) -> Dict[str, Any]:
    placements = directory()
    cell, effects = create_cell(accept_legacy=accept_legacy, keyring=cell_keyring, placement_directory=placements)
    captured: Dict[str, Any] = {}

    async def dispatch(_target: Any, request: Any) -> Response:
        captured["assertion"] = request.headers[gateway_routing.ASSERTION_HEADER]
        captured["url"] = request.url
        return await cell(request)

    def resolve_identity(_request: Any, classification: Any) -> GatewayIdentity:
        captured["family"] = classification.family
        return GatewayIdentity(CELL["identityKey"])

    gateway = CanonicalGateway(
        CanonicalGatewayOptions(
            public_authority=AUTHORITY,
            placement_directory=placements,
            keyring=gateway_keyring or KEYRING,
            resolve_identity=resolve_identity,
            select_initial_region=lambda _identity, _request: CELL["regionId"],
            resolve_cell=lambda region: GatewayCell(region, f"cell:{region}", "cell"),
            dispatch=dispatch,
            request_binding=binding,
        )
    )
    response = await gateway.handle(
        Request(url, body=PASSWORD_BODY, headers={"content-type": "application/json", "x-request-id": "req_binding_route"})
    )
    return {
        "response": response,
        "assertion": captured["assertion"],
        "payload": decode(captured["assertion"]),
        "effects": effects,
        "url": captured["url"],
        "family": captured["family"],
    }


@pytest.mark.parametrize("target", FIXTURE["requestTargets"], ids=lambda target: repr(target["url"]))
def test_request_target_matches_the_whatwg_serialization(target: Dict[str, str]) -> None:
    python_form = target.get("pythonRequestTarget", target["requestTarget"])
    assert gateway_routing._request_target(target["url"]) == python_form
    # Forwarding either gateway's bound form changes nothing, so a cell binds what the gateway bound.
    for forwarded in (target["requestTarget"], python_form):
        assert gateway_routing._request_target(f"{AUTHORITY}{forwarded}") == forwarded


def test_shared_binding_vectors_match_and_every_nonce_gives_a_distinct_binding() -> None:
    macs = []
    for vector in FIXTURE["bindingVectors"]:
        mac = gateway_routing._keyed_request_binding(
            KEY.secret,
            nonce=vector["nonce"],
            method=vector["method"],
            path_and_query=vector["pathAndQuery"],
            body_digest=hashlib.sha256(vector["body"].encode("utf-8")).digest(),
        )
        assert gateway_routing._b64(mac) == vector["requestMac"], vector["name"]
        macs.append(vector["requestMac"])
    assert len(set(macs)) == len(macs)


async def check_vector_in_cell(vector: Dict[str, Any], issued_at: int) -> None:
    request_id = f"req_vector_{vector['nonce']}"
    token = sign(
        {
            **request_payload(request_id, issued_at),
            "method": vector["method"],
            "nonce": vector["nonce"],
            "bindingVersion": 2,
            "requestMac": vector["requestMac"],
        }
    )
    cell, effects = create_cell()

    def send(path_and_query: str, body: str) -> Any:
        return cell(
            Request(
                f"{AUTHORITY}{path_and_query}",
                method=vector["method"],
                body=body,
                headers={"x-request-id": request_id, gateway_routing.ASSERTION_HEADER: token},
            )
        )

    separator = "&" if "?" in vector["pathAndQuery"] else "?"
    assert (await send(vector["pathAndQuery"], vector["body"] + " ")).status == 401
    assert (await send(f"{vector['pathAndQuery']}{separator}x=1", vector["body"])).status == 401
    assert effects == []
    assert (await send(vector["pathAndQuery"], vector["body"])).status == 200, vector["name"]
    assert effects == [vector["pathAndQuery"].split("?")[0]]


@pytest.mark.asyncio
async def test_shared_binding_vectors_verify_in_a_python_cell() -> None:
    issued_at = int(time.time())
    for vector in FIXTURE["bindingVectors"]:
        await check_vector_in_cell(vector, issued_at)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "entry",
    FIXTURE["assertions"],
    ids=[f"{entry['origin']}-{entry['binding']}" for entry in FIXTURE["assertions"]],
)
async def test_python_cell_verifies_each_gateway_assertion_and_rejects_a_changed_request(
    entry: Dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(gateway_routing.time, "time", lambda: float(entry["issuedAt"]))
    token = sign_encoded(entry["payload"])
    request = entry["request"]

    def send(cell: Any, *, url: Optional[str] = None, method: Optional[str] = None, body: Optional[str] = None, request_id: Optional[str] = None) -> Any:
        return cell(
            Request(
                url or entry["forwardedUrl"],
                method=method or request["method"],
                body=request["body"] if body is None else body,
                headers={
                    "content-type": "application/json",
                    "x-request-id": request_id or request["requestId"],
                    gateway_routing.ASSERTION_HEADER: token,
                },
            )
        )

    changed, changed_effects = create_cell()
    other_region, _ = create_cell(region_id="eu-west-1")
    rejected = [
        await send(changed, body=request["body"].replace(PASSWORD, "test-other-password")),
        await send(changed, url=f"{entry['forwardedUrl']}&changed=1"),
        await send(changed, method="PUT"),
        await send(changed, request_id="req_fixture_changed"),
        await send(other_region),
    ]
    assert [response.status for response in rejected] == [401, 401, 401, 401, 401]
    assert changed_effects == []

    refusing, refusing_effects = create_cell(accept_legacy=False)
    keyed = entry["binding"] == "keyed"
    assert (await send(refusing)).status == (200 if keyed else 401)
    assert len(refusing_effects) == (1 if keyed else 0)

    accepting, accepting_effects = create_cell()
    assert (await send(accepting)).status == 200
    assert len(accepting_effects) == 1


@pytest.mark.asyncio
async def test_python_gateway_emits_the_same_payload_shape_as_the_shared_fixture() -> None:
    for binding in ("keyed", "legacy"):
        routed = await route_through_gateway(binding)
        expected = next(
            entry for entry in FIXTURE["assertions"] if entry["origin"] == "python" and entry["binding"] == binding
        )
        assert list(routed["payload"]) == list(json.loads(expected["payload"]))


@pytest.mark.asyncio
async def test_keyed_assertion_and_errors_keep_password_material_private() -> None:
    url = f"{AUTHORITY}/auth/password/reset/confirm?token={RESET_TOKEN}"
    routed = await route_through_gateway("keyed", url=url)
    assert routed["response"].status == 200
    decoded = base64.urlsafe_b64decode(routed["assertion"].split(".")[0] + "==").decode("utf-8")
    # The unkeyed body digest a v1 assertion would carry for PASSWORD_BODY. The legacy gateway
    # computes it below, which keeps this precomputed value tied to the fixture body.
    legacy_digest = "L6iEnpY8jVz0wj8QXCkp8uzffUEPCw4Kg65RIJQx51U"
    legacy = await route_through_gateway("legacy", url=url)
    assert legacy["payload"]["bodySha256"] == legacy_digest
    for material in (PASSWORD, RESET_TOKEN, "password/reset", legacy_digest):
        assert material not in decoded
    assert "path" not in routed["payload"]
    assert "bodySha256" not in routed["payload"]
    assert routed["payload"]["bindingVersion"] == 2

    cell, effects = create_cell()
    refused = await cell(
        Request(
            url,
            body=PASSWORD_BODY.replace(PASSWORD, "test-changed-password"),
            headers={"x-request-id": "req_binding_route", gateway_routing.ASSERTION_HEADER: routed["assertion"]},
        )
    )
    assert refused.status == 401
    assert effects == []
    observed = json.dumps([refused.body, refused.headers])
    for material in (PASSWORD, "test-changed-password", RESET_TOKEN, legacy_digest, routed["payload"]["requestMac"]):
        assert material not in observed


@pytest.mark.asyncio
async def test_every_rollout_stage_and_its_rollback_stay_safe() -> None:
    async def stage(binding: str, accept_legacy: bool) -> Dict[str, Any]:
        routed = await route_through_gateway(binding, accept_legacy=accept_legacy)
        response = routed["response"]
        payload = routed["payload"]
        return {
            "status": response.status,
            "code": None if response.status == 200 else response.body["error"]["code"],
            "effects": routed["effects"],
            # A cell from before the keyed binding requires the clear path and body digest.
            "pre_change_cell_accepts": isinstance(payload.get("path"), str) and isinstance(payload.get("bodySha256"), str),
        }

    executed = {"status": 200, "code": None, "effects": [SIGN_IN]}
    refused = {"status": 401, "code": "AUTHFN_ROUTING_ASSERTION_INVALID", "effects": []}
    # 1. Upgrade cells first: they accept both bindings, so gateways not yet upgraded keep working.
    assert await stage("legacy", True) == {**executed, "pre_change_cell_accepts": True}
    # 2. Switch gateways to the keyed binding; a cell not yet upgraded refuses it before execution.
    assert await stage("keyed", True) == {**executed, "pre_change_cell_accepts": False}
    # 3. Retire the legacy binding in cells.
    assert await stage("keyed", False) == {**executed, "pre_change_cell_accepts": False}
    # A gateway rolled back while cells refuse the legacy binding is refused before execution.
    assert await stage("legacy", False) == {**refused, "pre_change_cell_accepts": True}
    # Rollback re-enables the legacy binding in cells before any gateway goes back to it.
    assert await stage("legacy", True) == {**executed, "pre_change_cell_accepts": True}


@pytest.mark.asyncio
async def test_keyed_binding_made_with_a_previous_key_verifies_during_rotation() -> None:
    previous = RoutingSigningKey("routing-binding-previous", "test-previous-routing-secret-with-entropy")
    routed = await route_through_gateway(
        "keyed",
        gateway_keyring=RoutingKeyring(active=previous),
        cell_keyring=RoutingKeyring(active=KEY, previous=[previous]),
    )
    assert routed["response"].status == 200
    assert routed["effects"] == [SIGN_IN]


@pytest.mark.asyncio
async def test_cell_rejects_assertions_that_mix_alter_or_forge_a_binding() -> None:
    issued_at = int(time.time())
    vector = FIXTURE["bindingVectors"][0]
    request_id = f"req_vector_{vector['nonce']}"
    keyed = {
        **request_payload(request_id, issued_at),
        "nonce": vector["nonce"],
        "bindingVersion": 2,
        "requestMac": vector["requestMac"],
    }
    legacy = {
        **request_payload(request_id, issued_at),
        "nonce": vector["nonce"],
        "path": vector["pathAndQuery"],
        "bodySha256": b64(hashlib.sha256(vector["body"].encode("utf-8")).digest()),
    }
    without_mac = {key: value for key, value in keyed.items() if key != "requestMac"}
    forged = b64(hmac.new(b"test-unrelated-routing-secret-with-entropy", b"forged", hashlib.sha256).digest())
    cases = {
        "keyed with a clear path": {**keyed, "path": vector["pathAndQuery"]},
        "keyed with a body digest": {**keyed, "bodySha256": legacy["bodySha256"]},
        "unknown binding version": {**keyed, "bindingVersion": 3},
        "binding version as a string": {**keyed, "bindingVersion": "2"},
        "missing request MAC": without_mac,
        "request MAC from another key": {**keyed, "requestMac": forged},
        "request MAC of another nonce": {**keyed, "requestMac": FIXTURE["bindingVectors"][3]["requestMac"]},
        "request MAC that is not base64": {**keyed, "requestMac": "%%%"},
        "legacy with a request MAC": {**legacy, "requestMac": vector["requestMac"]},
    }

    async def send(payload: Dict[str, Any]) -> Tuple[Response, List[str]]:
        cell, effects = create_cell()
        response = await cell(
            Request(
                f"{AUTHORITY}{vector['pathAndQuery']}",
                body=vector["body"],
                headers={"x-request-id": request_id, gateway_routing.ASSERTION_HEADER: sign(payload)},
            )
        )
        return response, effects

    for name, payload in cases.items():
        response, effects = await send(payload)
        assert response.status == 401, name
        assert effects == [], name
    # The unchanged assertions are accepted, so each refusal above comes from its change.
    for payload in (keyed, legacy):
        response, effects = await send(payload)
        assert response.status == 200
        assert effects == [SIGN_IN]


def test_rejects_an_unknown_binding_selection_and_a_non_boolean_legacy_setting() -> None:
    with pytest.raises(ConfigError):
        CanonicalGateway(
            CanonicalGatewayOptions(
                public_authority=AUTHORITY,
                placement_directory=directory(),
                keyring=KEYRING,
                resolve_identity=lambda _request, _classification: None,
                select_initial_region=lambda _identity, _request: CELL["regionId"],
                resolve_cell=lambda _region: None,
                dispatch=lambda _target, _request: None,  # type: ignore[arg-type,return-value]
                request_binding="clear",
            )
        )
    with pytest.raises(ConfigError):
        create_cell(accept_legacy="false")  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_cell_verifies_a_global_route_that_carries_an_assertion() -> None:
    # Unsigned global requests still reach the global handler.
    cell, effects = create_cell()
    lookup = f"{AUTHORITY}/auth/regions/lookup"
    assert (await cell(Request(lookup, body="{}"))).status == 200
    assert effects == ["/auth/regions/lookup"]
    # A routed request whose path became a global route is verified like any other.
    routed = await route_through_gateway("keyed")
    cell, effects = create_cell()
    response = await cell(
        Request(
            lookup,
            body=PASSWORD_BODY,
            headers={"x-request-id": "req_binding_route", gateway_routing.ASSERTION_HEADER: routed["assertion"]},
        )
    )
    assert response.status == 401
    assert response.body["error"]["code"] == "AUTHFN_ROUTING_ASSERTION_INVALID"
    assert effects == []


def test_new_options_follow_every_existing_positional_field() -> None:
    assert fields(CanonicalGatewayOptions)[-1].name == "request_binding"
    assert fields(CanonicalRoutingConfig)[-1].name == "accept_legacy_request_binding"


@pytest.mark.asyncio
async def test_keyed_gateway_classifies_binds_and_forwards_one_request_target() -> None:
    routed = await route_through_gateway("keyed", url=f"{AUTHORITY}/auth/api-keys/k1/../../sign-in/./password")
    assert routed["response"].status == 200
    assert routed["family"] == "auth"
    assert routed["url"] == f"{AUTHORITY}{SIGN_IN}"
    assert routed["effects"] == [SIGN_IN]
    # The legacy binding keeps forwarding the target as received.
    legacy = await route_through_gateway("legacy", url=f"{AUTHORITY}/auth/api-keys/../sign-in/password")
    assert legacy["family"] == "api-key"
    assert legacy["url"] == f"{AUTHORITY}/auth/api-keys/../sign-in/password"


@pytest.mark.asyncio
async def test_cell_refuses_a_received_target_that_differs_from_the_bound_form() -> None:
    url = f"{AUTHORITY}{SIGN_IN}?next=/o'neil"
    routed = await route_through_gateway("keyed", url=url)
    assert routed["url"] == f"{AUTHORITY}{SIGN_IN}?next=/o%27neil"

    async def send(target: str) -> Tuple[int, List[str]]:
        cell, effects = create_cell()
        response = await cell(
            Request(
                f"{AUTHORITY}{target}",
                body=PASSWORD_BODY,
                headers={"x-request-id": "req_binding_route", gateway_routing.ASSERTION_HEADER: routed["assertion"]},
            )
        )
        return response.status, effects

    refused = [
        "/auth/api-keys/k1/../../sign-in/password?next=/o%27neil",
        "/auth/x/%2e%2e/sign-in/password?next=/o%27neil",
        "/auth\\sign-in/password?next=/o%27neil",
        "/auth/sign-in/password?next=/o%27neil%20",
        "/auth/sign-in/password?next=/o%27neil ",
        "/auth/sign-in/pass\tword?next=/o%27neil",
    ]
    for target in refused:
        assert await send(target) == (401, []), target
    # The same characters, encoded differently, are the bound request.
    for target in ("/auth/sign-in/password?next=/o'neil", "/auth/sign-in/password?next=/o%27neil"):
        assert await send(target) == (200, [SIGN_IN]), target


@pytest.mark.asyncio
@pytest.mark.parametrize("claim_seconds", [0, 2])
async def test_cell_refuses_a_replay_when_the_store_drops_claims_at_their_deadline(
    claim_seconds: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    entry = FIXTURE["assertions"][0]
    # The last second the cell accepts the assertion: its 20-second life and 5 seconds of skew.
    last_accepted = entry["issuedAt"] + 25
    clock = {"now": entry["issuedAt"]}
    monkeypatch.setattr(gateway_routing.time, "time", lambda: float(clock["now"]))

    class StrictReplayStore:
        """Takes `claim_seconds` for the second claim, then forgets claims at their deadline."""

        def __init__(self) -> None:
            self.deadlines: Dict[str, int] = {}
            self.requested: List[int] = []

        async def claim(self, nonce: str, expires_at: int) -> bool:
            if self.requested:
                clock["now"] += claim_seconds
            self.requested.append(expires_at)
            if self.deadlines.get(nonce, 0) > clock["now"]:
                return False
            self.deadlines[nonce] = expires_at
            return True

    store = StrictReplayStore()
    cell, effects = create_cell(replay_store=store)
    request = entry["request"]

    def send() -> Any:
        return cell(
            Request(
                entry["forwardedUrl"],
                method=request["method"],
                body=request["body"],
                headers={
                    "x-request-id": request["requestId"],
                    gateway_routing.ASSERTION_HEADER: sign_encoded(entry["payload"]),
                },
            )
        )

    assert (await send()).status == 200
    clock["now"] = last_accepted
    assert (await send()).status == 401
    assert store.requested == [last_accepted + 1, last_accepted + 1]
    assert len(effects) == 1
