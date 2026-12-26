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

service = CatchFnService(db)
routes = create_catchfn_router(service)

# Mount the routes
app.include_router(create_router(routes, prefix="/api/catchfn"))
```

## Features

- Works with `superfunctions` abstractions
- Stores bug reports with full context
- Pydantic models for type safety

## Access control

The routes have no authentication, tenant scoping or redaction of their own. Mount them behind your app's own access check.
