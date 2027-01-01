# catchfn

Python server implementation for CatchFn bug reporting.

## Installation

```bash
pip install catchfn superfunctions-fastapi
```

## Usage

### FastAPI Example

```python
from fastapi import FastAPI
from catchfn import CatchFnService, create_catchfn_router
from superfunctions_fastapi import create_router

app = FastAPI()
db = ...  # Your superfunctions.db adapter

service = CatchFnService(db, app="my-app")  # app is optional


async def authorize(request) -> bool:
    return await is_signed_in(request)  # Your own check


routes = create_catchfn_router(service, authorize=authorize)

# Mount the routes
app.include_router(create_router(routes, prefix="/api/catchfn"))
```

## Features

- Works with `superfunctions` abstractions
- Stores bug reports with full context, with secrets removed first
- Pydantic models for type safety

## Table

`get_sqlalchemy_table(metadata)` adds the table and its indexes to your own SQLAlchemy metadata and migrations. Install `catchfn[sqlalchemy]` for it. The TypeScript package `@catchfn/server` serves the same routes from the same table.

## Access control

`authorize` is required. It runs on every request, sync or async, and anything but `True`, or an error, answers 401.

One service is one trust boundary: everybody `authorize` admits can read and create every report in its reach. `app` narrows that to one application and does not replace `authorize`. Take it from your own configuration, never from the request. The service leaves out other applications' rows that a database comparing text without case returns. Report ids are unique across the table, so an id that another application holds answers 409.

## Limits

A request body and a stored report may each hold 256 KiB (`max_body_bytes` and `max_payload_size`), and a list 200 reports. FastAPI and Flask read the whole body before the router sees it, so also set a request size limit there or in your proxy, for example `MAX_CONTENT_LENGTH` in Flask.

## What is stored

Reports are validated, and fields the models do not name are kept. Before a report is stored, values under sensitive names, credential headers such as `Cookie` and `Set-Cookie`, user information and sensitive query parameters in URLs, and numbers that look like a payment card are replaced, the last also in the report `id`. Use the `id` from the answer. Secrets in free text, such as a log line, are not found. An attachment's `url` must be `http:`, `https:` or a relative path without user information, and its `dataUrl` a `data:` URL; both are kept as sent.

Errors carry a fixed message and never text from the database. `await service.cleanup()` deletes reports received more than `retention_days` (default 30) ago.
