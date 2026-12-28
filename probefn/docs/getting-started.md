# Getting Started

Probefn is a local-first browser evidence framework for coding agents and humans who need deterministic browser automation, runtime debugging evidence, design audits, and visual regression checks without shipping artifacts to a remote service.

## Prerequisites

- Node.js `>=22.13.0` (the artifact store uses `node:sqlite`).
- pnpm 12.18.0 (root workspace)
- A local checkout of the repository.

## Install

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@probefn/workspace...
pnpm --filter @probefn/workspace exec playwright install chromium
```

## Run The Golden Vectors

Use the repo-root vector suite to verify the local framework contract:

```bash
pnpm --filter @probefn/workspace run test:vectors
```

The vector suite resets the `sess_healthy` run it uses, so run it before capturing evidence in that session, not after.

To focus on a specific local fixture:

```bash
pnpm --filter @probefn/workspace run test:vectors --fixture vite-healthy
pnpm --filter @probefn/workspace run test:vectors --fixture vite-auth
```

## Start A Local Session

All core workflows are local-first. Sessions start from a repository-relative config file, write artifacts under `.artifacts/`, and do not require cloud auth, remote storage, or hosted orchestration.

```bash
pnpm --silent --filter @probefn/workspace run probefn session start \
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
pnpm --silent --filter @probefn/workspace run probefn checkpoint create --session sess_healthy --name landing --json
pnpm --silent --filter @probefn/workspace run probefn audit design --session sess_healthy --checkpoint chk_landing --json
pnpm --silent --filter @probefn/workspace run probefn report export --session sess_healthy --format json
```

For visual regressions:

```bash
pnpm --silent --filter @probefn/workspace run probefn baseline record --session sess_healthy --checkpoint chk_landing --key home.desktop.chromium.light.1440x900.utc --json
pnpm --silent --filter @probefn/workspace run probefn baseline compare --session sess_healthy --checkpoint chk_landing --key home.desktop.chromium.light.1440x900.utc --json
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
pnpm --filter @probefn/workspace run test:vectors
pnpm exec turbo run test typecheck --filter=@probefn/workspace
```

Those commands verify the golden vectors plus the workspace package tests and typechecking from the repository root.
