"""A key disabled from the TypeScript kernel gets no placement context here."""

from __future__ import annotations

import pytest

from authfn import UnauthorizedError

from .test_placement_context import _add_api_key, _api_key_row, _setup


@pytest.mark.asyncio
async def test_disabled_api_key_gets_no_context_until_it_is_enabled() -> None:
    setup = await _setup()
    request = await _add_api_key(setup, "key_off", user_id=setup.user["id"])
    _api_key_row(setup, "key_off")["enabled"] = False
    with pytest.raises(UnauthorizedError):
        await setup.issuer.derive(request)

    _api_key_row(setup, "key_off")["enabled"] = True
    assert (await setup.issuer.derive(request)).actor_type == "api-key"
