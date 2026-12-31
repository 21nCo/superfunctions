# Changelog

## Unreleased

### Added

- `sinkHttp({ offlineBuffer: "indexeddb" })` keeps undelivered events in the browser's IndexedDB across page loads and removes only those the collector accepted. In 0.2.0 the types did not accept this value; in 0.1.1 it had no effect. If your configuration still has it, it now takes effect: `sinkHttp` throws where IndexedDB is not available, as in server-side rendering, and requests are made without the browser's cookies.
- `offlineKey` names the stored queue, for example by an account id, never a secret. It is required in this mode when the sink has `auth`, `headers` or a URL with a query or fragment.
- `permanentRejections` lists the statuses (400, 413 or 422) by which your collector says that it will never accept an event. In this mode an event refused alone with such a status is dropped; without the option it stays stored.
- `logger.addSink(sink)` attaches a sink to a running logger and its family and returns a function that detaches it; with any sink, only events logged before the last `flush()` starts are sure to be delivered.

### Fixed

- In browsers, all open `keepalive` requests of `sinkHttp` on a page share one limit of 60,000 bytes; a body that does not fit is sent without `keepalive`.
- When a browser page is hidden or about to unload, `sinkHttp` hands the events of its memory queue to the browser as `keepalive` requests, as far as they fit in that limit. What does not fit, is not confirmed or fails stays queued instead of being dropped, and goes out when the page is visible again or stays open; `attachFlushHooks` starts no other request for this queue, and on a hidden page neither does `flush()`: it resolves with the rest still queued, and only `close()` still sends or drops everything. Events can still be lost when the page closes, and one can arrive twice.
- For this, `sinkHttp` adds browser listeners of its own again, for `visibilitychange` and `beforeunload`; 0.2.0 had none. It removes them on `close()`, so close a sink you no longer use. With `offlineBuffer: "indexeddb"` it adds none: stored events stay stored and go out later.
- Browser flushes wait for open requests containing their events, including when a sink wrapper awaits before forwarding a `beforeunload` flush. Hiding the page stops retry backoff and returns unconfirmed events to the memory queue once their requests settle.
- `attachFlushHooks` prints a fixed message when a flush fails on a visibility change, without the error.

## 0.2.0

`@logfn/core` 0.2.0, compared with 0.1.1.

### Migration

Entry points and options

- On Node.js, the package needs 18.17 or later.
- The entry points `@logfn/core/http/express`, `/http/fastify`, `/http/hono` and `/http/watch` are gone, and so are the optional peer dependencies they used. If you import one of them, stay on 0.1.1 or replace it:
  - For the three request loggers, write your own middleware: a `logger.child({ correlation })` per request. `parseW3CTraceContext` gives the trace and span ids; make the request id yourself. These ids are then top-level event fields, not in `ctx` as before, so update queries on `ctx.requestId`. Log the start and the end of a request yourself too, with the status and duration if you use them.
  - For `watchLogsHandler` from `/http/watch`, write your own POST handler. Check the caller's credentials and the batch size, and check each event with `isValidLogEvent`.
- `offlineBuffer: "indexeddb"` in `sinkHttp` and `header` in `withRequestIds` are no longer accepted by the types. Neither had an effect. Remove them.
- `createLogger` throws for an unknown `level`. `sinkHttp` throws for a URL that is relative, not http(s) or contains credentials, and for a batch, queue, retry or timeout value out of range. Use an absolute URL, and `auth` for credentials.

Presets and process signals

- `serverLogger({ url })` now sends events to that URL. In 0.1.1 the option did nothing. It also redacts its console output. Remove `url` if you don't want remote delivery.
- After SIGTERM or SIGINT, `registerProcessHandlers` exits with 143 or 130 instead of 0. A second signal while the flush is pending exits at once. Update a supervisor or script that expects 0.

Redaction

- `redactSecFn` also redacts by key name: a value of any type under a key such as `password`, `apiKey` or `authorization` becomes `"[redacted]"`. Exempt a field by its path in `allowlist`, or rename it.
- `redactSecFn` covers every event field, including tags, the logger name, ids and object keys. 0.1.1 covered the message, context values, `userId` and `tenantId`. If a sink routes or filters by a tag or a key that contains an email address or a credential, use a stable name instead.
- `allowlist` paths also name the other event fields: `msg` exempts the message as well as `ctx.msg`. Check your existing paths, and rename a context field that shares its name with an event field.
- In text, the name before a secret is kept: `token=abc` becomes `token=[redacted]`, where 0.1.1 wrote `[redacted]`. Update searches and alerts that match the old text. A name and value are matched when `=` or `:` stands between them, so for a form such as `token-abc` add your own entry to `patterns`, together with `DEFAULT_PATTERNS` to keep the email rule, or log the value under a credential key.
- `patterns` replaces only the additional patterns (email addresses by default). It no longer replaces the credential rules, so `patterns: []` doesn't turn redaction off. Remove the stage for that.
- `sinkHttp` always redacts what it sends, also without a redaction stage. Use its `redact.allowlist` for fields the collector needs.

HTTP delivery

- `sinkHttp` drops a batch when delivery fails, instead of putting it back in the queue. Watch `onDrop`, `onError` or `stats()`, and raise `retry.attempts` to try for longer.
- Each request holds at most `batch` events. In 0.1.1 one request held the whole queue.
- 408, 429, timeouts and 5xx are retried. Other 4xx responses are not. Redirects are not followed, so give the final URL.
- With `auth.secretHeader`, the token is sent in that header only, no longer in `Authorization` as well. Set `Authorization` in `headers` if the collector needs both.
- `sinkHttp` no longer adds its own browser listeners. Call `attachFlushHooks(logger)` to flush when the page is hidden or unloaded. This is best effort: it uses `fetch` instead of `sendBeacon`, with `keepalive` for a body of at most 60,000 bytes. Flush earlier when delivery matters.
- The sink's timers no longer keep a Node.js process alive. Call `await logger.flush()` before a short script ends.

Events, stages and sinks

- A pipeline stage that throws drops the event. In 0.1.1 the event continued without that stage. Handle errors inside a stage whose failure must not lose events.
- A custom sink receives events without a size limit; 0.1.1 cut the context of a large event first. Call `validateAndSerialize(event)` in the sink if it needs the limit. The two built-in sinks do this themselves.
- Each sink gets its own copy of an event, so a change made by one sink is not seen by the next.
- A context that is not a record is kept under a key: an `Error` as `ctx.error`, a string, array or date as `ctx.value`.
- Numbers and booleans in tags become text. An event without tags has no `tags` field, and a child without context adds no empty `ctx`.
- `NaN` and `Infinity` become text instead of `null`, and binary data becomes `"[unserializable]"`.
- The built-in sinks and `validateAndSerialize` keep the whole event within 64 KB of UTF-8 JSON. A larger event loses its whole context, which is replaced by a marker with `_truncated`, `_reason` and `_originalSize`. If the event without its message is then still over 32 KB, long metadata is cut, and tags are removed if that is not enough. Last, the message is shortened if needed. 0.1.1 kept the message whole.
- Values nested deeper than 32 levels become `"[max-depth]"`, and one walk over a field such as `ctx` copies at most about 256,000 values and characters. Past that, a value becomes `"[max-size]"` and later entries can be left out. The message is not subject to this limit.
- `captureBrowserErrors` writes the error as `ctx.error` (`name`, `message`, `stack`) instead of `ctx.stack`.
- `logger.flush()` no longer rejects when a sink fails to flush. The failure goes to `onError`. It also waits for async sink calls, so don't await it inside a sink of the same logger: the two would wait for each other.
- `parseW3CTraceContext` returns `null` for ids that are not lowercase hex or are all zeros, and for flags that are not two lowercase hex digits. `isValidLogEvent` accepts an empty message and refuses an unknown level and wrong types in the optional fields.

### Added

- `trustedContext` on `createLogger` and `child()` puts facts your program has checked into their own event field, `trusted`, which context can't write to. `trustedAllowlist` exempts such facts from redaction.
- `correlation` on `createLogger` and `child()` sets `traceId`, `spanId`, `requestId`, `userId` and `tenantId` as top-level event fields.
- A versioned event for decisions about API keys: `createKeyDecisionEvent`, `validateKeyDecisionEvent`, `toKeyDecisionLogEvent` and `fromKeyDecisionLogEvent`, with shared fixtures in `@logfn/core/conformance/key-decision-events.json`.
- `logger.stats()` counts lost events by sink and reason. `onError` on `createLogger` receives stage and sink failures.
- `sinkHttp` has `close()`, `stats()`, `onDrop`, `onError`, `redact` and a `fetch` option.
- The entry points `@logfn/core/browser` and `@logfn/core/server`, and CommonJS builds of every entry point.
- `redactSecFn` accepts `keys` and `replacement`. `redactEvent`, `isSensitiveKey` and `sanitizeEvent` are exported, and the shared redaction vectors are in `@logfn/core/conformance/redaction-vectors.json`.
- `sinks` is optional: without it a logger writes to the console. `error()` and `fatal()` accept an `Error` as context, with its `cause`.
- `sample(rates, { random })` accepts a random source.

### Fixed

- A context with a cycle is logged with `"[circular]"` at the point where it repeats. In 0.1.1 the logging call threw.
- `flush()` waits for async sink calls and for every event accepted before it.
