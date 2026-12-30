---
package: "superfunctions-fastapi"
registry: "pypi"
description: Serve shared Superfunctions route handlers from a FastAPI app.
---

<!-- package-facts -->

Use this package when your app runs on FastAPI and you want handlers that do not import FastAPI. You can add a whole list of routes at once, or one handler at a time.

## Install

```sh
pip install superfunctions-fastapi uvicorn
```

This also installs FastAPI and [`superfunctions-core`](/docs/packages/python/superfunctions-core). Uvicorn is the server that runs the examples.

## Add a list of routes

`create_router` turns shared routes into a FastAPI router. Save this as `main.py`:

```python
from fastapi import FastAPI
from superfunctions.http import HttpMethod, Response, Route
from superfunctions_fastapi import create_router


async def get_account(request, context):
    return Response(status=200, body={"accountId": context.params["id"]})


routes = [Route(method=HttpMethod.GET, path="/accounts/:id", handler=get_account)]

app = FastAPI()
app.include_router(create_router(routes, prefix="/api", tags=["accounts"]))
```

Start the app:

```sh
uvicorn main:app
```

Then open `http://127.0.0.1:8000/api/accounts/42`. It returns `{"accountId":"42"}`.

## Add one handler

`to_fastapi_handler` wraps a single handler for a route that you declare yourself. Pass the path parameters by name:

```python
from fastapi import FastAPI, Request
from superfunctions.http import Response
from superfunctions_fastapi import to_fastapi_handler


async def get_account(request, context):
    return Response(status=200, body={"accountId": context.params["id"]})


app = FastAPI()
account_handler = to_fastapi_handler(get_account)


@app.get("/accounts/{id}")
async def account(request: Request, id: str):
    return await account_handler(request, id=id)
```

## Know what the adapter does

- Middleware on a `Route` runs with `create_router`. `to_fastapi_handler` takes only the handler, so it runs no route middleware.
- An HTTP error such as `NotFoundError` becomes a JSON response with its status. Any other exception is logged and returns status 500 without its message.
- Header names in `context.headers` are lower case here. Flask keeps capital letters, so compare names without case in a handler that both frameworks use.

Browse the code on GitHub. [Source](https://github.com/21nCo/superfunctions/tree/dev/packages/python-fastapi)
