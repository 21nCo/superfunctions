# catchfn

Python server implementation for CatchFn bug reporting.

## Installation

Install it from a checkout of the repository, with Python 3.10 or later:

```bash
git clone --depth 1 https://github.com/21nCo/superfunctions.git
pip install "./superfunctions/catchfn/server/python[sqlalchemy]" superfunctions-fastapi uvicorn
```

The 0.0.1 on PyPI is older than this page: it has no `authorize`, `get_sqlalchemy_table` or `sqlalchemy` extra, and it serves every caller. The example below runs with any later version. Once PyPI has one, `pip install "catchfn[sqlalchemy]>0.0.1" superfunctions-fastapi uvicorn` installs it.

## Usage

### FastAPI Example

```python
import os

from catchfn import CatchFnService, create_catchfn_router, get_sqlalchemy_table
from fastapi import FastAPI
from sqlalchemy import MetaData, create_engine
from superfunctions_fastapi import create_router
from superfunctions_sqlalchemy import SQLAlchemyAdapter

# Any SQLAlchemy database. In production, create the table with your migrations.
engine = create_engine("sqlite:///reports.sqlite")
metadata = MetaData()
get_sqlalchemy_table(metadata)
metadata.create_all(engine)
db = SQLAlchemyAdapter(engine)

app = FastAPI()
service = CatchFnService(db, app="my-app")  # app is optional


async def authorize(request) -> bool:
    # Your own check, such as a signed-in user
    return request.headers.get("x-report-key") == os.environ["REPORT_KEY"]


routes = create_catchfn_router(service, authorize=authorize)

# Mount the routes
app.include_router(create_router(routes, prefix="/api/catchfn"))
```

Save it as `main.py`, start it, and send a first report from a second terminal:

```bash
REPORT_KEY=example-report-key uvicorn main:app
```

```bash
curl http://127.0.0.1:8000/api/catchfn/bugs \
  -H 'x-report-key: example-report-key' -H 'content-type: application/json' \
  -d '{"id":"bug-1","timestamp":1700000000000,"title":"Save fails","severity":"high"}'
```

## Routes

- `POST /bugs` creates a report. `id`, `timestamp` (whole epoch milliseconds), `title` and `severity` (`critical`, `high`, `medium` or `low`) are required. `BugReportEvent` lists the optional fields.
- `GET /bugs` lists reports, newest first. It accepts `limit` (1 to 200, default 50), `offset`, `app`, `severity`, `sessionId`, `replayId`, `issueId`, a repeated `tag`, and `from` and `to` in epoch milliseconds.
- `GET /bugs/:id` returns one report.

Errors carry a fixed message: 400 for an invalid request, with the name of the wrong report field, 401, 404, 409 for an id that exists with other content, 413 for a body over the limit, and 500. Sending the same report again returns the stored one.

## Features

- Works with `superfunctions` abstractions
- Stores bug reports with full context, with secrets removed first
- Pydantic models for type safety

## Table

`get_sqlalchemy_table(metadata)` adds the table and its indexes to your own SQLAlchemy metadata and migrations. The TypeScript package `@catchfn/server` serves the same routes from the same table.

## Access control

`authorize` is required. It runs on every request to a route above, sync or async, and anything but `True`, or an error, answers 401.

One service is one trust boundary: everybody `authorize` admits can read and create every report in its reach. `app` narrows that to one application and does not replace `authorize`. Take it from your own configuration, never from the request. The service leaves out other applications' rows that a database comparing text without case returns. Report ids are unique across the table, so an id that another application holds answers 409.

## Limits

A request body and a stored report may each hold 256 KiB (`max_body_bytes` and `max_payload_size`), and a list 200 reports. FastAPI and Flask read the whole body before the router sees it, so also set a request size limit there or in your proxy, for example `MAX_CONTENT_LENGTH` in Flask.

## What is stored

Reports are validated, and fields the models do not name are kept. Before a report is stored, values under sensitive names, credential headers such as `Cookie` and `Set-Cookie`, user information and sensitive query parameters in URLs, the `Referer` header included, and numbers that look like a payment card are replaced, the last also in the report `id`. Use the `id` from the answer. Secrets in free text, such as a log line, are not found. An attachment's `url` must be `http:`, `https:` or a relative path without user information, and its `dataUrl` a `data:` URL; both are kept as sent.

Errors carry a fixed message and never text from the database. `await service.cleanup()` deletes reports received more than `retention_days` (default 30) ago.
