---
title: DataFn
description: Full-stack data framework with declarative queries, offline-first sync, reactive signals, and multi-tenant isolation.
---

DataFn is a self-hosted data framework built around a shared schema and declarative query language (DFQL). Define your resources once to get a server runtime with queries, idempotent mutations, transactions, incremental sync, optional REST endpoints, and typed clients. Check [Functions](/docs/functions) for current release status.

## When to use it

- You want offline-first sync (`clone`, `pull`, `push`, `reconcile`) and reactive client queries backed by your own database.
- You need per-user or per-tenant namespace isolation, record sharing, optimistic concurrency, and idempotent mutations in one layer.
- You want web and Apple clients speaking the same query and sync contract to a Node.js or Python backend.

## When not to use it

- You only need direct SQL or ORM access on a server without client sync or a declarative query API; start with `@superfunctions/db` from the [Package map](/docs/packages).
- You want a thin CRUD layer over custom SQL queries and stored procedures rather than schema-driven resources.

## Install

```sh
npm install @datafn/server @superfunctions/db@^0.4.4
```

The published `@datafn/server` 0.10.2 depends on `@superfunctions/db` 0.4.4, so the `^0.4.4` range installs one shared copy. Add `@datafn/client` (and `@datafn/svelte` for Svelte apps) for browser clients, or `@datafn/cli` for schema code generation. See [Package map](/docs/packages) for shared package releases.

## Smallest example

Start an in-memory DataFn server and query its status endpoint with a standard web `Request`:

```js
import { createDatafnServer } from "@datafn/server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const server = await createDatafnServer({
  schema: {
    resources: [
      {
        name: "tasks",
        version: 1,
        fields: [
          { name: "id", type: "string", required: true, unique: true },
          { name: "title", type: "string", required: true },
          { name: "completed", type: "boolean", required: true, default: false },
        ],
      },
    ],
  },
  database: memoryAdapter({ debug: false }),
  authorize: async () => true,
});

const response = await server.router.handle(new Request("http://localhost/datafn/status"));
console.log(response.status, await response.text());
```

Expect HTTP 200 with the computed `schemaHash`, supported DFQL and sync capabilities, and default limits. Replace `memoryAdapter` with a durable `@superfunctions/db` adapter and enforce real authorization rules in `authorize` before production.

## Server setup

DataFn does not yet follow the full [common pattern](/docs/common-pattern). The published server starts with `createDatafnServer({ schema, database, ... })`; its `datafn()` helper does not yet expose the shared CLI declaration metadata and common migration schema format.

## What it works with

- Shared `@superfunctions/db` database adapters (Drizzle, Postgres, SQLite, or memory) and [`@superfunctions/http`](/docs/packages/http) framework adapters for mounting `server.router`.
- [SearchFn](/docs/functions/searchfn) through `@searchfn/datafn-provider` for cross-resource search, and [AuthFn](/docs/functions/authfn) for request authentication and namespace isolation.
- Optional Python server packages, Swift Apple runtime products, and `@datafn/admin` for [Super Console](/docs/super-console).

## Full documentation

Read the [DataFn docs](https://datafn.dev/docs) for quickstarts, DFQL queries, sync setup, and schema CLI guides. See [Functions](/docs/functions) for current release status.
