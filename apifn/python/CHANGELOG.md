# ApiFn Python changelog

## 0.1.0

- FastAPI and Flask are optional. Install `apifn[fastapi]` or `apifn[flask]` to use the corresponding integration.
- `apifn[fastapi]` requires Python 3.11 or newer to use the FastAPI release that fixes [GHSA-f56c-v883-vx8r](https://github.com/fastapi/fastapi/security/advisories/GHSA-f56c-v883-vx8r) and a Starlette version that fixes [PYSEC-2026-249](https://github.com/pypa/advisory-database/blob/main/vulns/starlette/PYSEC-2026-249.yaml). The base package and Flask extra support Python 3.10 and newer.
- Runtime dependencies have bounded version ranges. `constraints.txt` records the versions tested in CI.
