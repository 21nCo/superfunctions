# reviewfn

<!-- include ../README.md#intro -->

## Install

```bash
npx reviewfn help        # run the CLI without installing anything
npm install reviewfn     # the library: import ... from "reviewfn"
```

The `reviewfn` command runs the ReviewFn CLI at exactly this package's version: the copy installed in the repository
when there is one, or else one npm fetches the first time, as `npx` would. Installing `reviewfn` as a library installs
only the core, not the CLI.

## Quick start

<!-- include ../README.md#quickstart -->

## Commands

<!-- include ../cli/README.md#commands -->

## Panel review

<!-- include ../README.md#panel -->

## Library

<!-- include ../core/README.md#usage -->

## Guarantees

<!-- include ../README.md#guarantees -->

## Documentation

- [Configuration](../docs/configuration.md)
- [Security](../docs/security.md), including the pinned test image and credential isolation
- [GitHub setup](../docs/github-action.md): identity checks, concurrency, retries and permissions for a publishing job
- [Report contract](../docs/report-schema.md) and [panel report contract](../docs/panel-report-schema.md)
- [Panel review](../docs/panel.md) and [evaluation](../docs/evaluation.md)

## Packages

`reviewfn` is the front door; each scoped package installs one part.

| Package | What it is |
| --- | --- |
| `reviewfn` | The core as `import "reviewfn"`, and the `reviewfn` command |
| `@superfunctions/reviewfn-core` | Contracts, identity, policy, orchestration, validation, artifacts and rendering; `reviewfn` re-exports it at the same version |
| `@superfunctions/reviewfn-cli` | The command line that `npx reviewfn` runs, at the same version |
| `@superfunctions/reviewfn-harness-codex` | Codex CLI capability checks, bounded execution, JSONL normalization and structured output |
| `@superfunctions/reviewfn-harness-claude-code`, `@superfunctions/reviewfn-harness-cli` | Optional harness adapters for `claude-code` and generic CLI panel slots |
| `@superfunctions/reviewfn-context-composio` | Explicit-account Linear issue, comment and document snapshots through the Composio CLI |
| `@superfunctions/reviewfn-github` | Exact Git snapshots and idempotent GitHub summary and check publication |
| `@superfunctions/reviewfn-testing` | Fake adapters, deterministic fixtures, replay metrics and comparison-confound reporting |
