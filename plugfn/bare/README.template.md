# plugfn

<!-- include ../README.md#intro -->

## Install

```bash
npm install plugfn @plugfn/providers @superfunctions/db @superfunctions/http
npx plugfn init
```

To mount the routes, also install the adapter for your framework: `@superfunctions/http-express`,
`@superfunctions/http-fastify` or `@superfunctions/http-hono`.

`import ... from "plugfn"` gives the PlugFn TypeScript runtime. The `plugfn` command runs the PlugFn CLI at exactly this
package's version: the copy installed in the project when there is one, or else one npm fetches the first time, as
`npx` would. Installing `plugfn` as a library installs only the runtime, not the CLI.

The runtime's subpaths, `@plugfn/core/credentials` and `@plugfn/core/scopes` (credential minters and scope grammars
that Workers code can load without the rest of PlugFn), come from `@plugfn/core` itself: to import them, add
`@plugfn/core` next to `plugfn` at the same version.

## Quick start

<!-- include ../core/README.md#usage -->

## Mounting routes

<!-- include ../core/README.md#routes -->

## Command line

<!-- include ../cli/README.md#commands -->

## Providers and readiness

<!-- include ../README.md#readiness -->

## Upgrading webhook workflows

<!-- include ../README.md#upgrading -->

## Documentation

- [Product contract and release conditions](../SPEC.md)
- [TypeScript runtime](../core/README.md): provider scope, credential scope envelopes, credential minters, OAuth migration, browser safety and webhook workflow bindings
- [Getting started](../docs/getting-started.md): setup and route mounting
- [Provider readiness matrix](../docs/provider-readiness-matrix.md)
- [Client SDK boundary](../docs/client-sdk-boundary.md)
- [Python runtime](../python/README.md) (experimental)

## Packages

`plugfn` is the front door; the scoped packages remain for installing one part.

| Package | What it is |
| --- | --- |
| `plugfn` | The TypeScript runtime as `import "plugfn"`, and the `plugfn` command |
| `@plugfn/core` | The TypeScript runtime that `plugfn` re-exports, at the same version |
| `@plugfn/cli` | The command line that `npx plugfn` runs, at the same version |
| `@plugfn/providers` | First-party provider implementations |
| `@plugfn/client` | Browser-safe client for PlugFn integrations |
| `@plugfn/admin` | Super Console administration capability for PlugFn |

## License

MIT
