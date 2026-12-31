---
title: SecFn
description: Self-hosted encrypted secrets vault, scoped runtime retrieval tokens, audit logging, and secret scanning.
---

SecFn stores encrypted application secrets in your own database and delivers them to trusted services through scoped service tokens. `@secfn/server` serves the admin and runtime routes and records audit events, with role checks you connect yourself and a rate limiter that is off by default; `@secfn/runtime` fetches secrets from a running service; and `@secfn/core` provides the encryption primitives and secret scanner. Check [Functions](/docs/functions) for current release status.

## When to use it

- You want tenant- and environment-scoped secrets stored encrypted in your own database with narrowly scoped service tokens and an audit trail.
- You need application-level secret storage, secret rotation, and runtime retrieval without adopting an external hosted secrets manager.
- You want standalone secret encryption helpers or source secret scanning from `@secfn/core`.

## When not to use it

- You already standardize on a cloud KMS or secrets manager (such as AWS Secrets Manager, GCP Secret Manager, or Vault) and do not need an application-embedded vault.
- You need a current Python client today; only the scoped TypeScript `@secfn/*` packages carry the current API.

## Install

```sh
npm install @secfn/server @superfunctions/db@^0.4.0
```

Use the scoped `@secfn/*` packages rather than the legacy unscoped `secfn` package on npm. `@superfunctions/db@^0.4.0` matches `@secfn/server`'s current peer range. Add `@secfn/runtime` in services that fetch secrets over HTTP. See [Package map](/docs/packages) for shared package releases.

## Smallest example

Start an in-memory SecFn server, store a secret, issue a scoped service token, and read the secret back through the runtime route:

```js
import { createSecFnServer } from "@secfn/server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const secfn = createSecFnServer({
  db: memoryAdapter({ debug: false }),
  basePath: "/secfn",
  encryption: { masterKey: "test-local-master-key-example", keyId: "local" },
  context: async (request) => {
    const tenantId = request.headers.get("x-secfn-tenant") ?? undefined;
    const namespace = tenantId ? request.headers.get("x-secfn-namespace") ?? undefined : undefined;
    return { tenantId, namespace };
  },
  namespaceProvider: (ctx) => ctx.namespace,
});

await secfn.vault.createSecret({
  tenantId: "acme",
  namespace: "app",
  environment: "development",
  key: "APP_GREETING",
  value: "hello-world",
  createdBy: "setup",
});

const { token } = await secfn.vault.createServiceToken({
  tenantId: "acme",
  namespace: "app",
  environment: "development",
  name: "local-app",
  scopes: ["secret:APP_GREETING"],
  createdBy: "setup",
});

const response = await secfn.router.handle(
  new Request("http://localhost/secfn/runtime/secrets/APP_GREETING?environment=development", {
    headers: {
      authorization: `Bearer ${token}`,
      "x-secfn-tenant": "acme",
      "x-secfn-namespace": "app",
    },
  }),
);
const body = await response.json();
console.log(response.status, body.data?.value === "hello-world");
```

Expect `200 true`. The response body is `{ ok: true, data: { key, value, environment, version } }`, with the plaintext secret in `body.data.value`. Never log that value or the whole body. Before production, use a transactional `@superfunctions/db` adapter and load the master key from an external secret store or `keyProvider`. On PostgreSQL, use version 15 or later and apply `migrations/0004_secret_set_environment.sql` from the `@secfn/server` package, also on a fresh installation: the generated schema alone does not stop duplicate secret sets when a tenant, namespace, or environment is empty. When several SecFn deployments share one database, first set `secfn.migration_schema` to the target schema on the migration connection; otherwise the migration fails because it finds more than one matching table.

Rate limiting is off by default, so the example does not limit requests. To turn it on, set `rateLimit: { enabled: true }` and return `ip` from `context`: runtime routes are counted only by IP address and stay unlimited without it. Take `ip` from the connection or a proxy you trust, never from a header the caller can set. Limits are kept per process unless you pass a shared `rateLimit.atomicStore`. Service tokens do not expire unless you pass `expiresAt` when you create them.

The example's `context` reads tenant and namespace from caller-controlled headers. Use that only for runtime routes, where a service token bound to both checks them. Before exposing admin routes, make `context` derive the admin tenant, namespace, and action grants from a verified session, never from those headers, and check the grants in an `authorize` callback. Without `authorize`, every admin route is denied; roles stored through `secfn.access` count only when your callback calls `secfn.access.check`.

## Server setup

Start the npm example in one step with `createSecFnServer({ db, encryption, ... })`. The current source also supports the [common pattern](/docs/common-pattern) through `secfn()`, which returns a declaration with the versioned schema and a `createServer({ database, ... })` method. Versions of `@secfn/server` up to 0.0.6 do not export `secfn()`.

## What it works with

- `@superfunctions/db` adapters (with transaction support required for production secret creation and rotation), `@superfunctions/middleware` for the optional rate limiter, and [`@superfunctions/http`](/docs/packages/http) adapters for mounting `secfn.router`.
- `@secfn/runtime` for remote secret retrieval over HTTP and `@secfn/core` for direct encryption and scanning.

## Full documentation

Read the [SecFn docs](https://secfn.com/docs) for server setup, migrations, scopes and permissions, audit logging, and runtime client guides. See [Functions](/docs/functions) for current release status.
