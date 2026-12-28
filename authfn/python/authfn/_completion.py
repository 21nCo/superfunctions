"""Database coordination for challenge completion."""

from typing import Any, Awaitable, Callable, cast

from .types import AuthFnConfig, ConfigError, SessionRevokedError

CompletionWrite = Callable[[Any, dict[str, Any]], Awaitable[Any]]
PrepareCompletion = Callable[[dict[str, Any]], Awaitable[CompletionWrite]]


def require_update_many(database: Any, method: str) -> None:
    if not callable(getattr(database, "update_many", None)):
        raise ConfigError(f"{method} needs a database adapter with update_many for conditional writes")


def require_completion_transaction(config: AuthFnConfig, method: str) -> None:
    require_update_many(config.database, method)
    if not callable(getattr(config.database, "transaction", None)):
        raise ConfigError(f"{method} needs a database adapter with transaction()")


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
