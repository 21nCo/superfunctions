from __future__ import annotations

from importlib import import_module
from typing import Any

from .config import ApifnConfig
from .openapi import augment_openapi


def introspect_fastapi(app: Any, config: ApifnConfig) -> dict[str, Any]:
    """Use FastAPI's native OpenAPI generation and augment with ApiFn metadata."""
    try:
        import_module("fastapi")
    except ModuleNotFoundError as error:
        if error.name != "fastapi":
            raise
        raise ImportError('FastAPI integration requires "apifn[fastapi]" and Python 3.11 or newer.') from error

    raw = app.openapi()
    return augment_openapi(raw, config)
