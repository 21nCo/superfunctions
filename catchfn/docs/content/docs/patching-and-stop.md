---
title: "Patching and `stop()`"
description: "What each collector replaces while it runs, and what stop() puts back."
---

Some collectors wrap global functions while they run. None of them change what your code
sends, receives or logs: calls pass through with the same arguments and results.

| Collector | What it replaces while running |
| --- | --- |
| `ConsoleCollector` | `console.log`, `info`, `warn`, `error` and `debug` |
| `NetworkCollector` | `fetch`, and `XMLHttpRequest.prototype.open` and `send` |
| `ErrorCollector` | nothing: it adds `error` and `unhandledrejection` listeners to the global |
| `WebSocketCollector` | the global `WebSocket` (with a `Proxy` of your class) and the `send` its sockets inherit |
| `BreadcrumbCollector` | nothing: you add breadcrumbs yourself |

## Stopping

Call `stop()` on each collector you started. Collectors of the same kind share one set of
wrappers, and the last one to stop restores the original functions and removes its listeners.

`stop()` restores a function only if CatchFn's wrapper is still the one installed. If another
library wrapped the same function after `start()`, CatchFn leaves that library's wrapper in place.
Its own wrapper stays in the call chain, passes calls through and records nothing.

`start()` can throw if the page has made a `console` method, `fetch` or an `XMLHttpRequest`
method read-only. Wrappers installed before the failure stay in place, and `stop()` can't remove
them. Start collectors early, before other code locks those functions down.

## What is recorded

- **Network:** the method, the URL (through `redactUrl`), request and response headers (through
  `redactHeaders`), `status`, `statusText` and `duration`. Bodies are never recorded. A URL or
  method CatchFn can't read safely is recorded as `UNREAD_URL` (`"[UNREAD_URL]"`) or
  `UNREAD_METHOD` (`"[UNREAD_METHOD]"`).
- **Errors:** the message, the error's `name`, `message` and `stack` (with URLs in the stack
  redacted), and the source file, line and column of uncaught errors. In plain Node, where the
  global isn't an event target, `ErrorCollector` records nothing.
- **WebSockets:** `open`, `close` and `error` events and each message's direction and size in
  bytes. Payloads are never recorded. Only sockets created while a collector runs are observed.

## Things to know

- On Node 18.17 a `URL` object passed to `fetch` is recorded as `[UNREAD_URL]`. Pass a string,
  or use a newer Node, to get the URL.
- On Node a `Blob` sent over a WebSocket is recorded without `size`.
- Node 22 doesn't fire a `close` event after a refused WebSocket handshake; browsers and Node 24
  do. CatchFn records what the runtime emits.
- When `fetch` returns a plain platform `Promise`, CatchFn returns a promise derived from it that
  settles one microtask later with the same value. Unhandled rejections are still reported once.

[Patching edge cases](/docs/patching-details) covers exactly what each collector reads, and the
limits when other page code patches the same APIs.
