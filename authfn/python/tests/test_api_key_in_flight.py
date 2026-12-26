"""A key disabled or revoked while a request authenticates is refused for that request."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import pytest

from authfn import ApiKeyRevokedError, UnauthorizedError

from .test_api_keys import _owned_key_setup
from .test_placement_context import _add_api_key, _setup

DISABLED = {"enabled": False}
REVOKED = {"revokedAt": datetime(2026, 9, 2, tzinfo=timezone.utc)}


def _store_during_owner_lookup(db: Any, change: Dict[str, Any], monkeypatch: Any) -> None:
    """Store ``change`` after the key's first read and before its use is recorded."""
    find_one = db.find_one

    async def find_one_copy(
        *, model: str, where: List[Dict[str, Any]], namespace: str
    ) -> Optional[Dict[str, Any]]:
        row = await find_one(model=model, where=where, namespace=namespace)
        if model == "users":
            db.storage["api_keys"][0].update(change)
        # A database returns a copy: the row read first never shows the change.
        return dict(row) if row is not None else None

    monkeypatch.setattr(db, "find_one", find_one_copy)


@pytest.mark.asyncio
async def test_key_disabled_during_authentication_gets_no_session(monkeypatch: Any) -> None:
    db, service, _created, request = await _owned_key_setup(owner={"id": "user_owner"})
    _store_during_owner_lookup(db, {}, monkeypatch)
    assert await service.authenticate(request) is not None

    _store_during_owner_lookup(db, DISABLED, monkeypatch)
    assert await service.authenticate(request) is None


@pytest.mark.asyncio
async def test_key_revoked_during_authentication_gets_no_session(monkeypatch: Any) -> None:
    db, service, _created, request = await _owned_key_setup(owner={"id": "user_owner"})
    _store_during_owner_lookup(db, REVOKED, monkeypatch)

    with pytest.raises(ApiKeyRevokedError):
        await service.authenticate(request)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("change", "error"), [(DISABLED, UnauthorizedError), (REVOKED, ApiKeyRevokedError)]
)
async def test_key_changed_during_issuance_gets_no_placement_context(
    change: Dict[str, Any], error: type[Exception], monkeypatch: Any
) -> None:
    setup = await _setup()
    request = await _add_api_key(setup, "key_race", user_id=setup.user["id"])
    db = setup.config.database
    _store_during_owner_lookup(db, {}, monkeypatch)
    assert (await setup.issuer.derive(request)).actor_type == "api-key"

    _store_during_owner_lookup(db, change, monkeypatch)
    with pytest.raises(error):
        await setup.issuer.derive(request)
