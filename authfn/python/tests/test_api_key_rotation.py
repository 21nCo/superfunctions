"""Keys rotated in the TypeScript kernel: both work until the old one is retired."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from authfn import ApiKeyRevokedError
from authfn.plugins.api_keys import _hash_secret

from .test_api_keys import MockRequest, _owned_key_setup
from .test_placement_context import _add_api_key, _api_key_row, _setup

RETIRED = datetime(2026, 3, 22, tzinfo=timezone.utc)


@pytest.mark.asyncio
async def test_rotated_key_authenticates_and_retired_key_is_refused() -> None:
    db, service, created, old_request = await _owned_key_setup(owner={"id": "user_owner"})
    old = db.storage["api_keys"][0]
    new_id = f"{created['keyId']}_rot2"
    # What rotateApiKey stores: the old key's row with its own ID and secret.
    db.storage["api_keys"].append(
        {**old, "id": new_id, "secretHash": _hash_secret("test-rotated-key"), "enabled": True}
    )
    new_request = MockRequest({"authorization": "Bearer test-rotated-key"})
    for request, key_id in ((old_request, created["keyId"]), (new_request, new_id)):
        session = await service.authenticate(request)
        assert session is not None
        assert (session.id, session.actor_id) == (key_id, "user_owner")

    old["revokedAt"] = RETIRED
    with pytest.raises(ApiKeyRevokedError):
        await service.authenticate(old_request)
    assert await service.authenticate(new_request) is not None


@pytest.mark.asyncio
async def test_rotated_key_gets_a_placement_context_and_retired_key_does_not() -> None:
    setup = await _setup()
    old_request = await _add_api_key(setup, "key_1", user_id=setup.user["id"])
    new_request = await _add_api_key(setup, "key_1_rot2", user_id=setup.user["id"])
    for request in (old_request, new_request):
        assert (await setup.issuer.derive(request)).actor_type == "api-key"

    _api_key_row(setup, "key_1")["revokedAt"] = RETIRED
    with pytest.raises(ApiKeyRevokedError):
        await setup.issuer.derive(old_request)
    assert (await setup.issuer.derive(new_request)).actor_type == "api-key"
