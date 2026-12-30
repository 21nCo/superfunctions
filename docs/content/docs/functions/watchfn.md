---
title: WatchFn
description: Ingest, store, and query development telemetry events in memory, SQLite, or behind an HTTP router.
---

WatchFn is a lightweight event runtime for development telemetry. Your code ingests structured events explicitly, WatchFn writes them to an in-memory or SQLite storage adapter, and you query them back by time range, event type, and typed attributes. Nothing starts until you call `start()`. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You want explicit ingestion and typed attribute queries for development telemetry, SDK failures, or bug reports.
- You want a zero-dependency in-memory store for tests or durable SQLite storage via `@watchfn/core/sqlite`.
- You want an authorized HTTP ingestion and query router (`@watchfn/core/http`) you can mount in your existing server.

## When not to use it

- You need a full production monitoring platform with dashboards, APM, RUM, or alerting.
- You only need structured log formatting and HTTP log shipping. Use [LogFn](/docs/functions/logfn).

## Server pattern

WatchFn does not follow the two-step app-declaration `createServer({ database })` form of [the common pattern](/docs/common-pattern). You create a runtime with `createWatch({ storage })` and manage its lifecycle explicitly with `start()` and `stop()`. Its optional SQLite entry (`@watchfn/core/sqlite`) exports `getSchema()` so tools can inspect the `watchfn_events` table without opening a database.

## Install

Install the scoped core package (no unscoped `watchfn` package is published yet):

```sh
npm install @watchfn/core
```

The examples on this page need `@watchfn/core` 0.0.5 or newer. Version 0.0.5 was published to npm on December 29, 2026, so the command above installs it or a newer version. Version 0.0.4 is an older API without `createWatch`, `@watchfn/core/sqlite` or `@watchfn/core/http`.

Add `@watchfn/browser` for browser capture, or `@superfunctions/db` from the [package map](/docs/packages) for SQLite storage and bug-report issue delivery.

With the `@watchfn/core/http` 0.0.5 router, do not use the automatic tracking or `track()` of `@watchfn/browser` 0.0.4: the router rejects their events and the client discards them. Turn tracking off, point the client at `/ingest`, and send events in the WatchFn shape with `capture()`. Your router's `authorize` function decides which browser requests to accept:

```js
import { BrowserClient } from "@watchfn/browser";

const client = new BrowserClient({ endpoint: "/ingest", projectId: "checkout", autoTrack: false });
await client.capture({ type: "ui.click", attributes: { button: "save" } });
```

## Smallest example

Start an in-memory telemetry store, ingest one event, query it back, and stop cleanly:

```js
import { createMemoryStorage, createWatch } from "@watchfn/core";

const watch = createWatch({ storage: createMemoryStorage() });
await watch.start();

const receipt = await watch.ingest({
  type: "sdk.failure",
  attributes: { operation: "tasks.get", status: 503 },
  data: { message: "upstream unavailable" },
});

const { events } = await watch.query({ type: "sdk.failure" });
console.log(receipt.ok, events.length);
await watch.stop();
```

## What it works with

- [`@superfunctions/http`](/docs/packages/http) through `@watchfn/core/http` and framework adapters (Express, Fastify, Hono, Next.js, SvelteKit).
- `@superfunctions/db` from the [package map](/docs/packages) for SQLite storage (`@watchfn/core/sqlite`) and bug-report delivery (`@watchfn/core/bug-reports`).
- [CatchFn](/docs/functions/catchfn) for browser diagnostic evidence, sent as the `data` of a WatchFn event, and [ApiFn](/docs/functions/apifn) for per-endpoint telemetry, through an adapter you write. `@apifn/core` 0.3.0 calls `/api/events` and `/api/metrics` with its own payloads, which this router does not serve.

## Full documentation

Read the [WatchFn documentation](https://watchfn.com/docs) for SQLite storage, query filters, HTTP routes, and bug-report delivery, or return to [Functions](/docs/functions).
