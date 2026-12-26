"""A root key the TypeScript kernel stored in the shared table is no customer credential here."""

from __future__ import annotations

import pytest

from authfn.plugins.api_keys import _hash_secret
from authfn.types import UnauthorizedError

from .test_api_keys import MockRequest, _owned_key_setup
from .test_placement_context import _add_api_key, _api_key_row, _setup

ROOT_KINDS = ["root-tenant", "root-installation"]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ROOT_KINDS)
async def test_root_key_does_not_authenticate(kind: str) -> None:
    db, service, created, request = await _owned_key_setup(owner={"id": "user_owner"})
    row = db.storage["api_keys"][0]
    assert await service.authenticate(request) is not None
    row["lastUsedAt"] = used_at = None

    # What issueRootApiKey stores: the kind in front of the secret's hash.
    row["secretHash"] = f"{kind}:{_hash_secret(created['secret'])}"
    assert await service.authenticate(request) is None
    for text in (row["secretHash"], f"{kind}:{created['secret']}"):
        assert await service.authenticate(MockRequest({"authorization": f"Bearer {text}"})) is None
    assert row["lastUsedAt"] == used_at


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ROOT_KINDS)
async def test_root_key_gets_no_placement_context(kind: str) -> None:
    setup = await _setup()
    request = await _add_api_key(setup, "key_1", user_id=setup.user["id"])
    assert (await setup.issuer.derive(request)).actor_type == "api-key"

    row = _api_key_row(setup, "key_1")
    row["secretHash"] = f"{kind}:{row['secretHash']}"
    with pytest.raises(UnauthorizedError):
        await setup.issuer.derive(request)
