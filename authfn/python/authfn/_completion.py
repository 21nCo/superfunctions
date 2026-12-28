"""Database coordination for challenge completion."""

import asyncio
from threading import Thread
from typing import Any, Awaitable, Callable, cast

from .types import AuthFnConfig, ConfigError, SessionRevokedError

CompletionWrite = Callable[[Any, dict[str, Any]], Awaitable[Any]]
PrepareCompletion = Callable[[dict[str, Any]], Awaitable[CompletionWrite]]

_STARTUP_PROBE_TIMEOUT = 1.0


def require_update_many(database: Any, method: str) -> None:
    if not callable(getattr(database, "update_many", None)):
        raise ConfigError(f"{method} needs a database adapter with update_many for conditional writes")


def require_completion_transaction(config: AuthFnConfig, method: str) -> None:
    require_update_many(config.database, method)
    if not callable(getattr(config.database, "transaction", None)):
        raise ConfigError(f"{method} needs a database adapter with transaction()")


def check_startup_transaction(config: AuthFnConfig, methods: str) -> None:
    missing_update_many = False

    async def inspect_adapter(database: Any) -> None:
        nonlocal missing_update_many
        missing_update_many = not callable(getattr(database, "update_many", None))

    async def probe() -> None:
        try:
            await asyncio.wait_for(
                config.database.transaction(inspect_adapter), timeout=_STARTUP_PROBE_TIMEOUT
            )
        except (Exception, asyncio.CancelledError):
            # Connectivity and loop affinity do not establish adapter support.
            # Completion still checks its scoped adapter before writing.
            pass

    # Startup is synchronous and may run inside a running event loop. Bound the
    # caller's wait even if a driver blocks before the probe can be cancelled.
    thread = Thread(target=lambda: asyncio.run(probe()), daemon=True)
    thread.start()
    thread.join(timeout=_STARTUP_PROBE_TIMEOUT)
    if missing_update_many:
        raise ConfigError(f"{methods} transaction needs update_many for conditional writes")


async def lock_completion_user(
    database: Any, namespace: str, user_id: str, method: str
) -> dict[str, Any]:
    require_update_many(database, f"{method} transaction")
    where = [{"field": "id", "operator": "eq", "value": user_id}]
    # A write, even with the same id, serializes with concurrent user updates.
    count = await database.update_many(
        model="users", where=where, data={"id": user_id}, namespace=namespace
    )
    if type(count) is not int or count != 1:
        raise SessionRevokedError("User is disabled")
    user = await database.find_one(model="users", where=where, namespace=namespace)
    if user is None:
        raise SessionRevokedError("User is disabled")
    return cast(dict[str, Any], user)
