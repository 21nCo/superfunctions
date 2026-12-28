"""Gateway classification and cell verification of request targets."""

from __future__ import annotations

from typing import Any, Dict, List, Tuple

import pytest
from superfunctions.http import Response

from authfn.plugins.gateway_routing import ASSERTION_HEADER

from .test_gateway_request_binding import (
    AUTHORITY,
    PASSWORD_BODY,
    SIGN_IN,
    Request,
    create_cell,
    route_through_gateway,
)


async def send_to_cell(routed: Dict[str, Any], url: str) -> Tuple[Response, List[str]]:
    cell, effects = create_cell()
    response = await cell(
        Request(
            url,
            body=PASSWORD_BODY,
            headers={
                "x-request-id": routed["payload"]["requestId"],
                ASSERTION_HEADER: routed["assertion"],
            },
        )
    )
    return response, effects


@pytest.mark.parametrize("binding", ["keyed", "legacy"])
@pytest.mark.parametrize("path", ["/auth/regions/lookup", "/auth/sign-out"])
@pytest.mark.parametrize("suffix", [";format=json", ";"])
async def test_gateway_classifies_parameterized_paths_as_identity_auth(
    binding: str, path: str, suffix: str
) -> None:
    target = f"{path}{suffix}"
    url = f"{AUTHORITY}{target}"
    routed = await route_through_gateway(binding, url=url)

    # TypeScript compares the full pathname, so neither exact route matches with parameters.
    assert routed["family"] == "auth"
    assert routed["url"] == url
    if binding == "legacy":
        assert routed["payload"]["path"] == path
        assert routed["response"].status == 401
        assert routed["response"].body["error"]["code"] == "AUTHFN_ROUTING_ASSERTION_INVALID"
        assert routed["effects"] == []
    else:
        assert routed["response"].status == 200
        assert routed["effects"] == [target]


async def test_cell_accepts_a_relative_target_with_an_absolute_url_in_its_query() -> None:
    target = f"{SIGN_IN}?next=https://example.com/welcome"
    routed = await route_through_gateway("keyed", url=f"{AUTHORITY}{target}")

    response, effects = await send_to_cell(routed, target)

    assert response.status == 200
    assert effects == [SIGN_IN]


@pytest.mark.parametrize(("bound", "received"), [("^", "%5E"), ("%5E", "^")])
async def test_cell_requires_the_caret_spelling_bound_by_the_gateway(bound: str, received: str) -> None:
    routed = await route_through_gateway("keyed", url=f"{AUTHORITY}{SIGN_IN}{bound}")
    assert routed["response"].status == 200
    assert routed["effects"] == [f"{SIGN_IN}{bound}"]

    response, effects = await send_to_cell(routed, f"{AUTHORITY}{SIGN_IN}{received}")

    assert response.status == 401
    assert response.body["error"]["code"] == "AUTHFN_ROUTING_ASSERTION_INVALID"
    assert effects == []
