---
title: "Entry points"
description: "What each WatchFn import contains, and which ones need a database driver or HTTP framework."
---

| Import | Formats | Contents | Runtime dependencies |
| --- | --- | --- | --- |
| `@watchfn/core` | ESM, CommonJS | `createWatch`, `createMemoryStorage`, `WatchError`, validation helpers and types | `node:crypto` only |
| `@watchfn/core/sqlite` | ESM, CommonJS | `createSqliteStorage`, a durable adapter on a `@superfunctions/db` SQLite adapter | none (it uses the adapter you pass in) |
| `@watchfn/core/http` | ESM only | `createWatchRouter`, HTTP routes on `@superfunctions/http` | `@superfunctions/http` (ESM only) |
| `@watchfn/core/collectors` | ESM, CommonJS | `processMetricsCollector`, an opt-in collector | none |

The main entry imports no HTTP framework, database driver or ORM. Framework adapters are not part of this package. To serve the routes from Express, Fastify, Hono, Next.js or SvelteKit, mount the router with the matching `@superfunctions/http-*` adapter.
