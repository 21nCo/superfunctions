---
package: "superfunctions-flask"
registry: "pypi"
description: Serve shared Superfunctions route handlers from a Flask app.
---

<!-- package-facts -->

Use this package when your app runs on Flask and you want handlers that do not import Flask. You can add a whole list of routes at once, or one handler at a time.

## Install

```sh
pip install superfunctions-flask
```

This also installs Flask and [`superfunctions-core`](/docs/packages/python/superfunctions-core).

## Add a list of routes

`create_blueprint` turns shared routes into a Flask blueprint. Save this as `app.py`:

```python
from flask import Flask
from superfunctions.http import HttpMethod, Response, Route
from superfunctions_flask import create_blueprint


async def get_account(request, context):
    return Response(status=200, body={"accountId": context.params["id"]})


routes = [Route(method=HttpMethod.GET, path="/accounts/:id", handler=get_account)]

app = Flask(__name__)
app.register_blueprint(create_blueprint(routes, name="accounts", url_prefix="/api"))
```

Start the app:

```sh
flask run
```

Then open `http://127.0.0.1:5000/api/accounts/42`. It returns `{"accountId":"42"}`.

Give each blueprint its own `name` when you register more than one in the same app.

## Add one handler

`to_flask_handler` wraps a single handler for a route that you declare yourself. Pass the path parameters by name:

```python
from flask import Flask
from superfunctions.http import Response
from superfunctions_flask import to_flask_handler


async def get_account(request, context):
    return Response(status=200, body={"accountId": context.params["id"]})


app = Flask(__name__)
account_handler = to_flask_handler(get_account)


@app.get("/accounts/<id>")
def account(id):
    return account_handler(id=id)
```

## Know what the adapter does

- Handlers are `async` functions, and the adapter runs them for you. You do not need Flask's `async` extra.
- Middleware on a `Route` runs with `create_blueprint`. `to_flask_handler` takes only the handler, so it runs no route middleware.
- An HTTP error such as `NotFoundError` becomes a JSON response with its status. Any other exception is logged and returns status 500 without its message.
- Header names in `context.headers` keep capital letters, such as `X-Role`. FastAPI makes them lower case, so compare names without case in a handler that both frameworks use.

Browse the code on GitHub. [Source](https://github.com/21nCo/superfunctions/tree/dev/packages/python-flask)
