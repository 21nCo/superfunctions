---
package: "superfunctions-sqlalchemy"
registry: "pypi"
description: Run the shared Superfunctions database operations on a SQLAlchemy engine.
---

<!-- package-facts -->

Use this package when your app already has a SQLAlchemy engine and you want to call code that takes a shared database adapter. It works with tables that exist. It does not create or migrate them.

## Install

**The release on PyPI does not work yet.** It installs an unrelated project named `superfunctions` instead of the core package, and importing it fails. Until a fixed release is on PyPI, install the package from its public source. This needs Git:

```sh
pip install "superfunctions-sqlalchemy @ git+https://github.com/21nCo/superfunctions#subdirectory=packages/python-sqlalchemy"
```

If you installed the PyPI release before, use a new virtual environment. This also installs SQLAlchemy and [`superfunctions-core`](/docs/packages/python/superfunctions-core). Install the driver for your database as well. SQLite needs none.

## Create and find a record

Pass your engine to `create_adapter`. This example makes a SQLite file with one table, so you can run it as it is:

```python
import asyncio

from sqlalchemy import create_engine, text
from superfunctions.db import CreateParams, FindOneParams, WhereClause
from superfunctions_sqlalchemy import create_adapter

engine = create_engine("sqlite:///app.db")
with engine.begin() as connection:
    connection.execute(
        text("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT)")
    )

adapter = create_adapter(engine)


async def main():
    await adapter.create(CreateParams(model="users", data={"email": "ada@example.com"}))
    user = await adapter.find_one(
        FindOneParams(
            model="users",
            where=[WhereClause(field="email", value="ada@example.com")],
        )
    )
    print(user)  # {'id': 1, 'email': 'ada@example.com'}


asyncio.run(main())
```

`model` is the name of the table. The adapter reads the columns from the database.

## Change several records together

Pass an async function to `transaction` and use the adapter it receives. If the function raises an error, none of its changes are kept:

```python
async def add_team(adapter):
    async def add_users(transaction):
        for email in ["grace@example.com", "alan@example.com"]:
            await transaction.create(CreateParams(model="users", data={"email": email}))

    await adapter.transaction(add_users)
```

## Know the limits

- Use a normal engine from `create_engine`. Async engines are not supported, and a call holds the event loop until the database answers.
- Joins, nested transactions and creating a schema are not supported.
- `update_many` and `delete_many` need at least one `where` clause.

Browse the code on GitHub. [Source](https://github.com/21nCo/superfunctions/tree/dev/packages/python-sqlalchemy)
