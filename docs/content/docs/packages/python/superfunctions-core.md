---
package: "superfunctions-core"
registry: "pypi"
description: Write Python route handlers and database code that do not depend on one web framework or ORM.
---

<!-- package-facts -->

Use this package when you write a library that several apps share, or when you want handlers you can test without a web server. It does not start a server or open a database. An adapter package does that in your app.

## Install

```sh
pip install superfunctions-core
```

The package on PyPI is `superfunctions-core`, and you import it as `superfunctions`. PyPI also has an unrelated project named `superfunctions`. Do not install both in one environment, because they write to the same folder.

## Define a route

A handler receives a request and a context, and returns a `Response`. The context holds the path parameters, query, headers, URL and method. Save this as `projects.py`:

```python
from superfunctions.http import (
    HttpMethod,
    NotFoundError,
    Request,
    Response,
    Route,
    RouteContext,
)

projects = {"docs": "Documentation"}


async def get_project(request: Request, context: RouteContext) -> Response:
    name = projects.get(context.params["id"])
    if name is None:
        raise NotFoundError("Project not found")
    return Response(status=200, body={"name": name})


routes = [Route(method=HttpMethod.GET, path="/projects/:id", handler=get_project)]
```

The adapters turn `NotFoundError` and the other HTTP errors into a JSON response with the matching status. They also accept the `:id` form in a path, so the same list of routes works in both frameworks.

Mount `routes` in [FastAPI](/docs/packages/python/superfunctions-fastapi) or [Flask](/docs/packages/python/superfunctions-flask).

## Read from a database

Code that takes an `Adapter` does not need to know which database is behind it:

```python
from typing import Any

from superfunctions.db import Adapter, FindOneParams, WhereClause


async def find_user(adapter: Adapter, email: str) -> dict[str, Any] | None:
    return await adapter.find_one(
        FindOneParams(
            model="users",
            where=[WhereClause(field="email", value=email)],
        )
    )
```

The app creates the adapter and passes it in, for example with the [SQLAlchemy package](/docs/packages/python/superfunctions-sqlalchemy).

## Choose a module

| I need to | Import from |
| --- | --- |
| Define routes, responses, cookies, middleware and HTTP errors, or generate an OpenAPI document | `superfunctions.http` |
| Create, find, update, delete and count records through an adapter | `superfunctions.db` |
| Describe the signed-in user or service, and check that data | `superfunctions.auth` |
| Build an OAuth connection with your own state and token storage | `superfunctions.oauth` |

Browse the code on GitHub. [Source](https://github.com/21nCo/superfunctions/tree/dev/packages/python-core)
