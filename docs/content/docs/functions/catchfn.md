---
title: CatchFn
description: Collect console, network (global fetch and XMLHttpRequest), and breadcrumb evidence events in browsers and Node.js, uncaught errors in browsers, and WebSocket activity where a global WebSocket exists, with limited automatic redaction.
---

CatchFn provides standalone, zero-dependency collectors that capture console calls, network requests made with the global `fetch` or `XMLHttpRequest`, breadcrumbs your app adds, uncaught errors, and WebSocket activity as versioned, frozen evidence events. Requests made with `node:http`, `node:https`, or a client built on them are not recorded. Uncaught errors and unhandled rejections are captured in browsers; in plain Node.js, `ErrorCollector` records nothing. `WebSocketCollector` needs a global `WebSocket` constructor and records only sockets created through it while the collector is running, so it records nothing for a WebSocket client you import from a package. Each collector uses a bounded ring buffer and needs no hosted backend or widget. Automatic redaction is limited: captured network and WebSocket URLs, captured network headers, error filenames, and `addNetwork` URLs have known credential fields redacted. `addNavigation`, `addConsole`, `addUser`, and `add` keep the URLs and text you pass, so remove credentials before recording them, and review evidence before sharing it. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You want to record recent client or Node.js runtime activity in memory so your app can attach that evidence to bug reports or support bundles.
- You need strict, schema-validated event records with time-window queries and eviction counts.
- You want safe `start()` and `stop()` lifecycle restoration with no third-party reporter SDK.

## When not to use it

- You need structured application logging with pipelines and batched HTTP shipping. Use [LogFn](/docs/functions/logfn).
- You need a server-side event store and query runtime. Use [WatchFn](/docs/functions/watchfn).

## Server pattern

CatchFn does not follow [the common pattern](/docs/common-pattern). It is a standalone browser and Node.js collector library with no server and no database tables.

## Install

```sh
npm install catchfn
```

## Smallest example

Redact the URLs, record a navigation breadcrumb, query the buffer, and validate the captured evidence event:

```js
import { BreadcrumbCollector, redactUrl, validateEvidenceEvent } from "catchfn";

const breadcrumbs = new BreadcrumbCollector(50);
breadcrumbs.addNavigation(
  redactUrl("/cart"),
  redactUrl("/checkout?token=example-token"),
);

const events = breadcrumbs.collect();
const problems = validateEvidenceEvent(events[0]);
console.log(events.length, problems);
```

## What it works with

- Browsers and Node.js 18.17 or newer with zero runtime dependencies. WebSocket capture needs a global `WebSocket`, which Node.js provides by default from version 22.
- [WatchFn](/docs/functions/watchfn) as a telemetry store. It does not accept a CatchFn event as is: send it as the `data` of a WatchFn event, for example `watch.ingest({ type: "catchfn.breadcrumb", data: event })`, or include it in a valid WatchFn bug report.
- [LogFn](/docs/functions/logfn) when you want structured application logs alongside ring-buffered runtime evidence.

## Full documentation

Read the [CatchFn documentation](https://catchfn.com/docs) for collector semantics, time-window queries, serialization limits, and redaction rules, or return to [Functions](/docs/functions).
