"""Database coordination for challenge completion."""

import logging
from datetime import datetime
from typing import Any, Awaitable, Callable, cast

from .types import AuthFnConfig, ConfigError, InternalError, SessionRevokedError

CompletionWrite = Callable[[Any, dict[str, Any]], Awaitable[Any]]
PrepareCompletion = Callable[[dict[str, Any]], Awaitable[CompletionWrite]]

logger = logging.getLogger(__name__)


def require_update_many(database: Any, method: str) -> None:
    if not callable(getattr(database, "update_many", None)):
        raise ConfigError(f"{method} needs a database adapter with update_many for conditional writes")


def require_completion_transaction(config: AuthFnConfig, method: str) -> None:
    require_update_many(config.database, method)
    if not callable(getattr(config.database, "transaction", None)):
        raise ConfigError(f"{method} needs a database adapter with transaction()")


def require_scoped_update_many(database: Any, method: str) -> None:
    if not callable(getattr(database, "update_many", None)):
        logger.error("%s completion: update_many is missing inside the adapter's transaction", method)
        raise InternalError("Internal server error")


async def lock_completion_user(
    database: Any, namespace: str, user_id: str, method: str, *, updated_at: datetime
) -> dict[str, Any]:
    require_scoped_update_many(database, method)
    where = [{"field": "id", "operator": "eq", "value": user_id}]
    # The write serializes completion with concurrent user updates.
    try:
        count = await database.update_many(
            model="users", where=where, data={"updatedAt": updated_at}, namespace=namespace
        )
    except Exception as error:
        logger.error("%s failed to update the user row during completion", method)
        raise InternalError("Internal server error") from error
    if type(count) is not int or count not in (0, 1):
        logger.error("%s got no usable row count from update_many for the user row", method)
        raise InternalError("Internal server error")
    if count == 0:
        raise SessionRevokedError("User is disabled")
    user = await database.find_one(model="users", where=where, namespace=namespace)
    if user is None:
        raise SessionRevokedError("User is disabled")
    return cast(dict[str, Any], user)
