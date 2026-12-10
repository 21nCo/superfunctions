# Getting Started

Probefn is a local-first browser evidence framework for coding agents and humans who need deterministic browser automation, runtime debugging evidence, design audits, and visual regression checks without shipping artifacts to a remote service.

## Prerequisites

- Node.js `>=22.13.0` (the artifact store uses `node:sqlite`).
- `npm` `10.2+` (root workspace)
- A local checkout of the repository.

## Install

From the repository root:

```bash
npm ci # from the Superfunctions repository root
npx turbo run build --filter=@probefn/workspace...
npm exec --workspace=@probefn/workspace -- playwright install chromium
```

## Run The Golden Vectors

Use the repo-root vector suite to verify the local framework contract:

```bash
npm run test:vectors --workspace=@probefn/workspace
```

The vector suite resets the `sess_healthy` run it uses, so run it before capturing evidence in that session, not after.

To focus on a specific local fixture:

```bash
npm run test:vectors --workspace=@probefn/workspace -- --fixture vite-healthy
npm run test:vectors --workspace=@probefn/workspace -- --fixture vite-auth
```

## Start A Local Session

All core workflows are local-first. Sessions start from a repository-relative config file, write artifacts under `.artifacts/`, and do not require cloud auth, remote storage, or hosted orchestration.

```bash
npm run --silent probefn --workspace=@probefn/workspace -- session start \
  --config test/fixtures/vite-healthy/probefn.config.ts \
  --mode mixed \
  --browser chromium \
  --json
```

The healthy fixture returns deterministic fixture identifiers:

- session: `sess_healthy`
- run: `run_healthy`

## Core Session Lifecycle

Continue with the `sess_healthy` session started above.

```bash
npm run --silent probefn --workspace=@probefn/workspace -- checkpoint create --session sess_healthy --name landing --json
npm run --silent probefn --workspace=@probefn/workspace -- audit design --session sess_healthy --checkpoint chk_landing --json
npm run --silent probefn --workspace=@probefn/workspace -- report export --session sess_healthy --format json
```

For visual regressions:

```bash
npm run --silent probefn --workspace=@probefn/workspace -- baseline record --session sess_healthy --checkpoint chk_landing --key home.desktop.chromium.light.1440x900.utc --json
npm run --silent probefn --workspace=@probefn/workspace -- baseline compare --session sess_healthy --checkpoint chk_landing --key home.desktop.chromium.light.1440x900.utc --json
```

## Fixture Configs

The repository ships local configs for the key deterministic scenarios used by the spec:

- `test/fixtures/vite-healthy/probefn.config.ts`
- `test/fixtures/vite-overflow/probefn.config.ts`
- `test/fixtures/vite-token-drift/probefn.config.ts`
- `test/fixtures/vite-regression/probefn.config.ts`
- `test/fixtures/vite-console-error/probefn.config.ts`
- `test/fixtures/vite-auth/probefn.config.ts`

Each config uses only repository-relative paths and local fixture servers.

## Full Repo Verification

Before shipping changes, run:

```bash
npm run test:vectors --workspace=@probefn/workspace
npx turbo run test typecheck --filter=@probefn/workspace
```

Those commands verify the golden vectors plus the workspace package tests and typechecking from the repository root.
