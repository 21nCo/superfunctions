---
title: LogFn
description: Emit structured logs in browsers and servers with secret redaction, sampling, and bounded HTTP delivery.
---

LogFn is a zero-dependency structured logger for browsers and Node.js servers. Events flow through composable pipeline stages—context enrichment, secret redaction, sampling, and request IDs—into console or batched HTTP sinks with bounded queues and retries. In the published `@logfn/core` 0.2.0, the HTTP sink queues events in memory only, so events not yet delivered can be lost when a page reloads or a process exits. IndexedDB buffering is not released yet. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You want one structured logging API across browser (`@logfn/core/browser`) and server (`@logfn/core/server`) code.
- You need built-in credential redaction (`redactSecFn()` and mandatory redaction inside `sinkHttp`), trusted context separation, and bounded event sizes.
- You want validated key-decision audit events (`createKeyDecisionEvent`) for API key checks.

## When not to use it

- You need to capture console calls, network requests made with the global `fetch` or `XMLHttpRequest`, uncaught browser errors, or WebSocket activity (connection events and each message's direction and size, never its payload) automatically. Use [CatchFn](/docs/functions/catchfn). It records only the breadcrumbs your app adds.
- You need a log storage backend or query UI. LogFn emits and ships logs to the collector you supply.

## Server pattern

LogFn does not follow [the common pattern](/docs/common-pattern). It is a standalone logging library with no server and no database tables.

## Install

Use the scoped package name because the unscoped `logfn` package on npm belongs to another project:

```sh
npm install @logfn/core
```

A Python `logfn` package is also published on PyPI.

## Smallest example

Enrich and redact a structured log event before flushing:

```js
import { createLogger, enrichContext, redactSecFn } from "@logfn/core";

const logger = createLogger({
  name: "billing-api",
  level: "info",
  pipeline: [enrichContext({ service: "billing" }), redactSecFn()],
});

logger.info("request handled", {
  apiKey: "example-api-key",
  status: 200,
});
await logger.flush();
```

## What it works with

- Browsers and Node.js runtimes with zero runtime dependencies.
- [AuthFn](https://authfn.com/docs) for structured API key-decision events and [ApiFn](/docs/functions/apifn) for collection run reporting. The `logfnReporter` in `@apifn/core` 0.3.0 does not take a LogFn logger as is: pass it a `LogFnClient` adapter you write, which turns `child(context)` into LogFn's `child({ ctx: context })` and `error(event, error, payload)` into `error(event, { ...payload, error })`. The reporter passes request URLs, failed assertions, and error text without sanitizing them, and printing them to the console exposes any credential they hold. Add `redactSecFn()` to that logger's pipeline before any sink, and keep credentials out of URLs and assertion values, because pattern-based redaction does not catch every secret.
- HTTP collector endpoints that accept a `{ "events": [...] }` JSON body, via `sinkHttp`, plus [WatchFn](/docs/functions/watchfn) for development telemetry storage, behind an adapter you write. Its `/ingest` route rejects LogFn batches, so the adapter must accept them and map each event to a WatchFn event.

## Full documentation

Read the [LogFn documentation](https://logfn.com/docs) for sinks and their in-memory queue, redaction rules, and key-decision events, or return to [Functions](/docs/functions).
