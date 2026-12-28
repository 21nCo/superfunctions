---
title: Getting started
description: Run a SecFn server, store a secret and read it back with the runtime client.
---

SecFn has three packages. `@secfn/server` stores encrypted secrets and serves the admin and runtime routes. `@secfn/runtime` reads secrets from a trusted process with a service token. `@secfn/core` holds the encryption, scanner and shared types; the server installs it for you.

Use the scoped names: the unscoped `secfn` package on npm is an early release from before the current design.

## Install

```sh
npm install @secfn/server @secfn/runtime @superfunctions/db hono @hono/node-server
```

`@superfunctions/db` is the server's database peer. Hono is only for this example; any framework that can pass a web `Request` to a handler works.

## Run a server and read a secret

Call `secfn()` to describe the app. Pass the database and runtime options to
`createServer()`. This example uses the in-memory database.

```ts
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { secfn } from "@secfn/server";
import { createSecFnRuntime } from "@secfn/runtime";

const secrets = secfn().createServer({
  database: memoryAdapter(),
  basePath: "/secfn",
  encryption: { masterKey: process.env.SECFN_MASTER_KEY!, keyId: "local" },
  // Runtime callers send their tenant and namespace as headers. The server checks
  // them against the service token's own bindings.
  context: async (request) => {
    const tenantId = request.headers.get("x-secfn-tenant") ?? undefined;
    const namespace = tenantId ? request.headers.get("x-secfn-namespace") ?? undefined : undefined;
    return { tenantId, namespace };
  },
  namespaceProvider: (ctx) => ctx.namespace,
});

// 1. Store a secret. In production you do this through the admin routes.
await secrets.vault.createSecret({
  tenantId: "acme",
  namespace: "app",
  environment: "development",
  key: "DATABASE_URL",
  value: "postgres://localhost/app",
  createdBy: "setup",
});

// 2. Issue a service token that may read only that secret.
const { token } = await secrets.vault.createServiceToken({
  tenantId: "acme",
  namespace: "app",
  environment: "development",
  name: "local app",
  scopes: ["secret:DATABASE_URL"],
  createdBy: "setup",
});

// 3. Mount the router.
const app = new Hono();
app.all("/secfn/*", (c) => secrets.router.handle(c.req.raw));
serve({ fetch: app.fetch, port: 3000 });

// 4. Read the secret from another process with the token.
const runtime = createSecFnRuntime({
  endpoint: "http://localhost:3000/secfn",
  apiKey: token,
  tenantId: "acme",
  namespace: "app",
  environment: "development",
});
console.log(await runtime.get("DATABASE_URL"));
```

Set `SECFN_MASTER_KEY` to a long random string before you run it. Token scopes are `secret:<key>`, `set:<name>`, `secret:*`, `set:*` or `*`.

Existing apps can still use the deprecated `createSecFnServer()` with either
`database` or its deprecated alias `db`. If you supply both, use the same
adapter for each.

This example has no admin access: without an `authorize` callback every admin route is denied. Before you expose admin routes, add `authorize` and a real session check, and take the admin tenant, namespace and allowed actions from the verified session in `context`. Keep the `x-secfn-*` headers for runtime calls only: callers control them, and only runtime routes check them against a service token. See [server setup](/docs/server).

## Before production

- Use a database adapter with transactions (secret creation and rotation need them) and apply the [schema and migrations](/docs/migrations). The in-memory adapter loses everything on restart.
- Keep the master key, or a `keyProvider`, out of your code and logs. See [operations and limits](/docs/operations-and-limits).
- Bind every service token to a tenant and a namespace.
- Configure [scope and permissions](/docs/scope-and-permissions) and, if you run more than one instance, a shared rate-limit store.

For encryption without a server, `@secfn/core` exports `buildSecretAad`, `encryptSecret` and `decryptSecret`. For secret scanning, see [scanning](/docs/scanning).
