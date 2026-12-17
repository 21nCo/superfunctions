# devfn

<!-- include ../README.md#intro -->

## Install

```bash
npx devfn init           # run the CLI without installing anything
npm install devfn        # the library: import ... from "devfn"
```

DevFn needs Node 22 or newer. The `devfn` command runs the DevFn CLI at exactly this package's version: the copy
installed in the repository when there is one, or else one npm fetches the first time, as `npx` would. Installing
`devfn` as a library installs only `@devfn/core`, not the CLI.

## Commands

<!-- include ../cli/README.md#commands -->

## Use from code

<!-- include ../core/README.md#usage -->

`import ... from "devfn"` gives `@devfn/core` at the same version. Manifest loading and trust come from `@devfn/config`:
add it next to `devfn` at the same version to import it.

## Documentation

- [Configuration reference](../docs/configuration.md) and the [v0.1 contract](../SPEC.md)
- Docs: [getting started](../docs/content/docs/getting-started.md), [ports and localhost routes](../docs/content/docs/ports-and-proxy.md),
  [processes and Compose](../docs/content/docs/processes-and-compose.md), [lifecycle](../docs/content/docs/lifecycle.md)
  and [security](../docs/content/docs/security.md)
- The CLI's [security](../cli/SECURITY.md) and [migration](../cli/MIGRATION.md) guides

## Packages

`devfn` is the front door; the scoped packages remain for installing one part.

| Package | What it is |
| --- | --- |
| `devfn` | The DevFn runtime as `import "devfn"`, and the `devfn` command |
| `@devfn/core` | The lifecycle planner and orchestrator that `devfn` re-exports, at the same version |
| `@devfn/cli` | The command line that `npx devfn` runs, at the same version |
| `@devfn/config` | Manifest and policy validation, discovery and trust |
| `@devfn/ports` | Concurrency-safe port allocations, leases and inventory |
| `@devfn/processes` | Native process supervision and readiness |
| `@devfn/compose` | Worktree-scoped Compose infrastructure |
| `@devfn/proxy` | Shared Caddy route control |
| `@devfn/testing` | Deterministic fixtures and fake listeners |
