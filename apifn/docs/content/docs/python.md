---
title: Python package
description: The Python helpers for OpenAPI generation, diffing, collections, FastAPI and Flask. Not published yet.
---

**Not published yet.** There is no `apifn` package on PyPI from this project, so `pip install apifn` won't find it. The source is in [`apifn/python`](https://github.com/21nCo/superfunctions/tree/dev/apifn/python), at version 0.0.1. To try it, install it from a checkout:

```sh
git clone https://github.com/21nCo/superfunctions.git
pip install ./superfunctions/apifn/python
```

It needs Python 3.10 or newer. Its modules cover OpenAPI generation (`apifn.openapi`), spec diffing (`apifn.diff`), collections (`apifn.collections`), configuration (`apifn.config`), and FastAPI and Flask integrations (`apifn.fastapi`, `apifn.flask`).

The Python package has its own versions, separate from the npm packages. Both read the same OpenAPI contract, but don't assume their release numbers match.
