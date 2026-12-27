# Changelog

## 0.2.0

`@logfn/core` 0.2.0, compared with 0.1.1.

### Migration

Entry points and options

- On Node.js, the package needs 18.17 or later.
- The entry points `@logfn/core/http/express`, `/http/fastify`, `/http/hono` and `/http/watch` are gone, and so are the optional peer dependencies they used. If you import one of them, stay on 0.1.1, or replace it with your own middleware: a `logger.child({ correlation })` per request, with ids from `parseW3CTraceContext`.
- `offlineBuffer: "indexeddb"` in `sinkHttp` and `header` in `withRequestIds` are no longer accepted by the types. Neither had an effect. Remove them.
- `createLogger` throws for an unknown `level`. `sinkHttp` throws for a URL that is relative, not http(s) or contains credentials, and for a batch, queue, retry or timeout value out of range. Use an absolute URL, and `auth` for credentials.

Presets and process signals

- `serverLogger({ url })` now sends events to that URL. In 0.1.1 the option did nothing. It also redacts its console output. Remove `url` if you don't want remote delivery.
- After SIGTERM or SIGINT, `registerProcessHandlers` exits with 143 or 130 instead of 0. A second signal while the flush is pending exits at once. Update a supervisor or script that expects 0.

Redaction

- `redactSecFn` also redacts by key name: a value of any type under a key such as `password`, `apiKey` or `authorization` becomes `"[redacted]"`. Exempt a field by its path in `allowlist`, or rename it.
- In text, the name before a secret is kept: `token=abc` becomes `token=[redacted]`, where 0.1.1 wrote `[redacted]`. Update searches and alerts that match the old text.
- `patterns` replaces only the additional patterns (email addresses by default). It no longer replaces the credential rules, so `patterns: []` doesn't turn redaction off. Remove the stage for that.
- `sinkHttp` always redacts what it sends, also without a redaction stage. Use its `redact.allowlist` for fields the collector needs.

HTTP delivery

- `sinkHttp` drops a batch when delivery fails, instead of putting it back in the queue. Watch `onDrop`, `onError` or `stats()`, and raise `retry.attempts` to try for longer.
- Each request holds at most `batch` events. In 0.1.1 one request held the whole queue.
- 408, 429, timeouts and 5xx are retried. Other 4xx responses are not. Redirects are not followed, so give the final URL.
- With `auth.secretHeader`, the token is sent in that header only, no longer in `Authorization` as well. Set `Authorization` in `headers` if the collector needs both.
- `sinkHttp` no longer adds its own browser listeners. Call `attachFlushHooks(logger)` to flush when the page is hidden or unloaded.
- The sink's timers no longer keep a Node.js process alive. Call `await logger.flush()` before a short script ends.

Events, stages and sinks

- A pipeline stage that throws drops the event. In 0.1.1 the event continued without that stage. Handle errors inside a stage whose failure must not lose events.
- A custom sink receives events without a size limit; 0.1.1 cut them to 64 KB first. Call `validateAndSerialize(event)` in the sink if it needs the limit. The two built-in sinks do this themselves.
- Each sink gets its own copy of an event, so a change made by one sink is not seen by the next.
- A context that is not a record is kept under a key: an `Error` as `ctx.error`, a string, array or date as `ctx.value`.
- Numbers and booleans in tags become text. An event without tags has no `tags` field, and a child without context adds no empty `ctx`.
- `NaN` and `Infinity` become text instead of `null`, and binary data becomes `"[unserializable]"`.
- An event over 64 KB loses its whole context, which is replaced by a marker with `_truncated`, `_reason` and `_originalSize`. The limit counts UTF-8 bytes.
- `captureBrowserErrors` writes the error as `ctx.error` (`name`, `message`, `stack`) instead of `ctx.stack`.
- `logger.flush()` no longer rejects when a sink fails to flush. The failure goes to `onError`.
- `parseW3CTraceContext` returns `null` for ids that are not lowercase hex or are all zeros. `isValidLogEvent` accepts an empty message and refuses an unknown level and wrong types in the optional fields.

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
