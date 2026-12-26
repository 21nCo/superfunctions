# ApiFn for Python

ApiFn provides OpenAPI generation and diffing, collection handling, and integrations for FastAPI and Flask.

Run the install commands from this directory in a Superfunctions checkout.

```sh
python -m pip install .
python -m pip install '.[flask]'
python -m pip install '.[fastapi]'
```

The base `apifn` package and `apifn[flask]` support Python 3.10 and newer. `apifn[fastapi]` requires Python 3.11 or newer because the FastAPI release that fixes [GHSA-f56c-v883-vx8r](https://github.com/fastapi/fastapi/security/advisories/GHSA-f56c-v883-vx8r) requires it. Older FastAPI releases outside that advisory require versions of Starlette affected by [PYSEC-2026-249](https://github.com/pypa/advisory-database/blob/main/vulns/starlette/PYSEC-2026-249.yaml).

To reproduce the tested dependencies, pass `-c constraints.txt` to the install command. See the [changelog](https://github.com/21nCo/superfunctions/blob/dev/apifn/python/CHANGELOG.md) for upgrade notes.
