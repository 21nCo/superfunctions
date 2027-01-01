---
title: PlugFn
description: Self-hosted integration runtime for third-party OAuth connections, encrypted token storage, verified webhooks, and provider actions.
---

PlugFn is a self-hosted integration runtime for connecting your application to third-party services such as GitHub, Linear, ClickUp, Gmail, and Notion. It handles provider registration, OAuth token storage, webhook signature verification, provider actions, workflows, and sync jobs while your app keeps ownership of users, database tables, and authorization. Check [Functions](/docs/functions) for current release status.

## When to use it

- Your product connects user or tenant accounts to multiple third-party APIs and needs one place for OAuth lifecycles, encrypted credentials, and webhook verification.
- You want integration routes and workflow actions mounted inside your own backend rather than routing user tokens through a hosted integration vendor.
- You need per-tenant isolation and explicit provider readiness guarantees before enabling a connector.

## When not to use it

- You only need a single OAuth login or installation flow without provider actions, webhooks, or sync jobs; use `@superfunctions/oauth-flow` from the [Package map](/docs/packages).
- The provider you need is not yet supported at your required maturity level; check the provider readiness matrix in the PlugFn docs first.

## Install

```sh
npm install plugfn @plugfn/providers @superfunctions/db@0.3.4
```

`plugfn` re-exports `@plugfn/core`, and `@superfunctions/db@0.3.4` matches its current peer dependency. Add `@plugfn/client` for browser calls to your mounted routes, or `@plugfn/cli` for CLI tasks. See [Package map](/docs/packages) for shared package releases.

## Smallest example

Start an in-memory PlugFn runtime, register the GitHub provider, and list registered providers through its router:

```js
import { createPlugFnRouter, plugFn } from "plugfn";
import { githubProvider } from "@plugfn/providers";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const plug = plugFn({
  database: memoryAdapter({ debug: false }),
  auth: {
    authenticate: async () => ({ userId: "demo-user", tenantId: "demo-org" }),
  },
  baseUrl: "http://localhost:3000",
  encryptionKey: "0".repeat(64), // Replace with a 32-byte hex key from your secret manager.
  integrations: {},
});

plug.providers.register(githubProvider);
await plug.ready;

const router = createPlugFnRouter(plug);
const response = await router.handle(new Request("http://localhost:3000/providers"));
console.log(response.status, await response.text());
```

Expect HTTP 200 with the registered `github` provider metadata. In production, supply a durable `@superfunctions/db` adapter with provisioned `getSchema()` tables, real `auth.authenticate`, provider OAuth credentials, and a persistent 32-byte hex encryption key.

## Server setup

The published `plugfn` 0.3.2 does not yet follow the [common pattern](/docs/common-pattern). It starts in one step with `plugFn({ database, auth, baseUrl, encryptionKey, integrations })`, awaits `plug.ready`, and creates routes with `createPlugFnRouter(plug)`. `getSchema()` is exported separately for migrations.

The current source does support the common pattern: `plugfn()` returns a declaration with `getSchema()` and `createServer({ database, ... })`, and `plugFn()` is deprecated there. The PlugFn docs describe this newer form, which 0.3.2 does not export.

## What it works with

- `@superfunctions/db` adapters, `@superfunctions/auth` authentication hooks, `@superfunctions/oauth-*` and `@superfunctions/webhooks` primitives, and [`@superfunctions/http`](/docs/packages/http) adapters for mounting the router.
- [AuthFn](/docs/functions/authfn) for request authentication and `@plugfn/admin` for [Super Console](/docs/super-console).
- An experimental Python package (`plugfn`) for Python services.

## Full documentation

Read the [PlugFn docs](https://plugfn.com/docs) for provider readiness, OAuth connection setup, webhook workflows, and security boundaries. See [Functions](/docs/functions) for current release status.
