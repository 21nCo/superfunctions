# plugfn

PlugFn is the shared, self-hosted integration runtime for Superfunctions apps. It centralizes provider registration, connection lifecycle, OAuth/webhook route exposure, and workflow execution so apps such as nucleus can reuse one integration substrate instead of rebuilding provider glue per app.

## Current status

- PlugFn does not make blanket production-ready claims across every provider or vertical module.
- Production claims are provider-specific and only valid on commits where `npm run gate:plugfn-release` passes and the provider is marked `production` in [docs/provider-readiness-matrix.md](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/provider-readiness-matrix.md).
- Inbound email account connections and ingestion are part of the PlugFn runtime contract. Email products, outbound delivery, and app-specific interpretation remain outside PlugFn or optional vertical surfaces.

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

```ts
import { createPlugFnRouter, plugFn } from 'plugfn';
import { githubProvider, linearProvider } from '@plugfn/providers';
// From your app: `adapter` is its @superfunctions/db adapter, `authProvider` resolves who a request acts for.
import { adapter, authProvider } from './app';

const plug = plugFn({
  database: adapter,
  auth: authProvider,
  baseUrl: 'https://app.example.com',
  encryptionKey: process.env.ENCRYPTION_KEY!,
  integrations: {
    github: {
      clientId: process.env.GITHUB_CLIENT_ID!,
      clientSecret: process.env.GITHUB_CLIENT_SECRET!,
    },
    linear: {
      clientId: process.env.LINEAR_CLIENT_ID!,
      clientSecret: process.env.LINEAR_CLIENT_SECRET!,
    },
  },
});

plug.providers.register(githubProvider);
plug.providers.register(linearProvider);

const router = createPlugFnRouter(plug);
```

The PlugFn CLI loads this runtime from `plugfn.config.ts`: put the setup there and export it, as `export const plug` or
as the default export.

## Mounting routes

`createPlugFnRouter(plug)` returns a `@superfunctions/http` router; mount it with that framework's adapter.

### Express

```ts
import express from 'express';
import { toExpress } from '@superfunctions/http-express';
import { createPlugFnRouter } from 'plugfn';

const app = express();
// Pass the original request bytes through: signed webhook deliveries are verified against them. Keep the limit in
// step with the router's request body limit (2 MiB by default).
app.use('/api/plugfn', express.raw({ type: '*/*', limit: '2mb' }), toExpress(createPlugFnRouter(plug)));
```

### Fastify

```ts
import Fastify from 'fastify';
import { toFastify } from '@superfunctions/http-fastify';
import { createPlugFnRouter } from 'plugfn';

const app = Fastify();
app.register(toFastify(createPlugFnRouter(plug)), { prefix: '/api/plugfn' });
```

Fastify parses JSON bodies before the adapter sees them, and the adapter serializes them again, so a signed webhook
delivery can fail verification through this mount. Serve PlugFn's webhook routes through a mount that passes the
original bytes (Express with `express.raw`, or Hono).

### Hono

```ts
import { Hono } from 'hono';
import { toHono } from '@superfunctions/http-hono';
import { createPlugFnRouter } from 'plugfn';

const app = new Hono();
app.route('/api/plugfn', toHono(createPlugFnRouter(plug)));
```

## Command line

Commands that inspect or exercise a runtime load it from the project's `plugfn.config.ts` (or `.js`, `.mjs`, `.cjs`),
which exports the configured `plugFn(...)` runtime as `plug` or as its default export (the file `init` writes leaves the
database and auth to fill in). Every inspection command takes `--json` for machine-readable output.

```bash
npx plugfn init                                          # project structure, plugfn.config.ts, .env.example, example code
npx plugfn init --directory ./my-project
npx plugfn add-provider --name shopify --auth api-key    # provider template in ./src/providers/shopify
npx plugfn doctor                                        # validate the runtime wiring
npx plugfn providers list
npx plugfn providers inspect github
npx plugfn connections list --user-id user-123 --provider github
echo '{"owner":"acme","repo":"app"}' > params.json   # the action's input
npx plugfn test --provider github --user-id user-123 --action issues.list --params-file ./params.json
npx plugfn test --provider github --user-id user-123 --action issues.list --params-file ./params.json --connection-id conn-123
npx plugfn sync backfill --provider gmail --connection gmail-conn-456 --resource messages
npx plugfn webhooks replay --receipt receipt-123
```

| Command | What it does |
| --- | --- |
| `init` | Creates the project structure, `plugfn.config.ts`, `.env.example` and example code (`--directory`, default `.`) |
| `add-provider` | Creates a provider from a template (`--name`, `--auth` oauth2, api-key, jwt or basic, `--output` default `./src/providers`) |
| `doctor` | Validates the PlugFn runtime wiring |
| `providers list`, `providers inspect <provider>` | Lists the providers the runtime registers, or describes one |
| `connections list` | Lists a user's connections (`--user-id`, optional `--provider`) |
| `test` | Tests a provider action for a user's connection: `--provider`, `--user-id` and `--action` are required; `--connection-id` picks one of the user's connections, `--params-file` supplies the action's input, `--webhook-fixture` a webhook diagnostic fixture; `--live` is accepted but for now only recorded in the report |
| `sync backfill` | Starts a full backfill sync job (`--provider`, `--connection`, `--resource`: a resource the provider syncs, such as Gmail's `messages`, which needs the Gmail provider registered and a tenant-scoped Gmail connection) |
| `webhooks replay` | Inspects a persisted webhook receipt and its deliveries (`--receipt`) |

`test` is still being hardened; don't treat a passing run as proof that a provider is production-ready.

## Providers and readiness

- Core provider set tracked by the release gate: `github`, `linear`, `clickup`, `gmail`, `notion`
- Additional providers, including inbound email connectors outside the gated core set, may remain `beta`, `experimental`, `vertical-only`, or `unsupported`; inclusion in runtime scope does not imply production readiness
- Unlisted providers are unsupported by default

See:

- [docs/provider-readiness-matrix.md](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/provider-readiness-matrix.md)
- [docs/client-sdk-boundary.md](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/client-sdk-boundary.md)
- [docs/operations/release-gates.md](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/operations/release-gates.md)

## Upgrading webhook workflows

A delivery in flight when tenant binding is enabled may run its listener twice. Signed, bound deliveries start a separate receipt history for the signing authority that verified them.

Make listeners idempotent by storing a durable key for each side effect, scoped to the provider and relevant tenant or connection. Use a stable event ID from the verified payload when available, or an application key for the same business operation. Enforce uniqueness in the same database transaction as a local side effect. For an external side effect, pass the stable key to the downstream service as its idempotency key when supported.

## Documentation

- [Product contract and release conditions](https://github.com/21nCo/superfunctions/blob/dev/plugfn/SPEC.md)
- [TypeScript runtime](https://github.com/21nCo/superfunctions/blob/dev/plugfn/core/README.md): provider scope, credential scope envelopes, credential minters, OAuth migration, browser safety and webhook workflow bindings
- [Getting started](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/getting-started.md): setup and route mounting
- [Provider readiness matrix](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/provider-readiness-matrix.md)
- [Client SDK boundary](https://github.com/21nCo/superfunctions/blob/dev/plugfn/docs/client-sdk-boundary.md)
- [Python runtime](https://github.com/21nCo/superfunctions/blob/dev/plugfn/python/README.md) (experimental)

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
