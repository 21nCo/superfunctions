---
title: Python packages
description: See which shared Superfunctions packages exist for Python and pick the ones your service needs.
---

The Python packages let you write route handlers and database code once, then connect them to the framework and database you use. They need Python 3.10 or later.

<!-- package-map -->

## Choose a package

| I need to | Start with |
| --- | --- |
| Write handlers and database code that do not depend on one framework | [`superfunctions-core`](/docs/packages/python/superfunctions-core) |
| Serve those handlers from a FastAPI app | [`superfunctions-fastapi`](/docs/packages/python/superfunctions-fastapi) |
| Serve those handlers from a Flask app | [`superfunctions-flask`](/docs/packages/python/superfunctions-flask) |
| Run the shared database operations on SQLAlchemy | [`superfunctions-sqlalchemy`](/docs/packages/python/superfunctions-sqlalchemy) |

The FastAPI and Flask packages install the core package for you. Install the core package on its own when you write a library and want each app to choose its framework.

## Functions with a Python SDK

These four are the shared packages. Some functions also have a Python SDK of their own. Check the docs of the function you want to use. [Functions](/docs/functions)
