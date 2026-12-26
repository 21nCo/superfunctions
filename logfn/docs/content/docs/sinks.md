---
title: "Sinks"
description: "The console sink and the batching HTTP sink, with their queue, retry and redirect rules."
---

## `sinkConsole({ json, color, levelColors })`

Writes synchronously to the console; `error` and `fatal` go to `console.error`,
`warn` to `console.warn`.

## `sinkHttp(options)`

Posts `{"events": [...]}` to `url` in batches.

- Constructing the sink performs no I/O; the url must be absolute http(s)
  and must not embed credentials.
- Every event is made JSON-safe, redacted (every field, keys included) and
  size-bounded before it is queued, so the request body is exactly what was
  redacted (`redact` adds options; it cannot be turned off).
- The queue holds at most `maxQueue` events (default 5000); the oldest are
  dropped beyond that. A full `batch` (default 50) is sent at once, a partial
  one after `flushIntervalMs` (default 1000).
- Each attempt times out after `timeoutMs` (default 3000; must be above 0).
  The response body is never read: it is cancelled and the request aborted
  once the status is known, so a collector that holds a body open keeps no
  connection. Network errors,
  timeouts, 408, 429 and 5xx are retried up to `retry.attempts` (default 5)
  with exponential backoff from `retry.backoffMs` (default 200). Other
  responses, and exhausted retries, drop the batch. Redirects are never
  followed (`redirect: "manual"`): a 3xx drops the batch without a retry, so
  the body and credentials cannot reach another origin.
- Calling the sink never throws or waits. `flush()` resolves once every event
  accepted before the call is sent or dropped, across as many batches and
  retries as that takes, and never rejects; events logged while it waits keep
  their interval timer. `close()` drops later events and settles everything
  accepted before it. `stats()` returns
  `{ queued, inFlight, sent, dropped, droppedByReason, failedBatches }`; `onDrop(count, reason)`
  and `onError(error)` report losses. `reason` is `queue_full` (the queue was
  over its limit), `delivery_failed` (a batch could not be delivered: its retries ran out, or the
  failure is permanent, such as a 401 response or no `fetch` to send with),
  `closed` (logged after `close()` started) or
  `redaction_failed` (the event could not be redacted).
- Background timers are unref'd so they do not keep a Node process alive;
  while a caller awaits `flush()` or `close()` the retry backoff and request
  timeout do, so the awaited batch is sent or dropped before exit. In
  browsers the request uses `keepalive` when the body is at most 60,000 bytes
  of UTF-8.
- `fetch` can be supplied; by default `globalThis.fetch` is used per request.
  An instrumented `fetch`, `onDrop` or `onError` may log to the same sink or
  call its `flush()`/`close()`: those calls join the running delivery and
  settle with it. A `fetch` that awaits its own sink's `flush()` before
  responding waits on itself, so that attempt ends only at `timeoutMs`.
  A drop or error caused while `onDrop` or `onError` runs (for example by
  logging to a closed or full sink) is counted in `stats()` but not reported
  to that callback again, so a callback is never re-entered. Events that
  `onDrop` or `onError` logs to the same sink synchronously (directly or
  through a logger) are their diagnostics: when a batch made only of them
  later fails or is dropped, it is counted, its error goes to
  `console.error`, and neither callback is called, so a collector that
  always fails cannot turn one event into an endless chain of requests. A
  batch that also holds an independent event is reported as usual. Events a
  callback logs later (after an `await` or a timer) are not recognized as
  its diagnostics. Events the sink's own `fetch` logs synchronously are diagnostics too: a queue holding only them is sent
  after `flushIntervalMs`, so such a `fetch` adds at most one request per interval. Events it logs after an `await` are ordinary events,
  so with a small `batch` (such as 1) each starts the next request at once, an endless chain: do not, or log through a logger without that sink.
- Redaction runs synchronously in the logging call over the whole,
  untruncated event (linear in its size; about 0.5-1.2 s for a 10 MiB
  message), so keep very large payloads out of log calls.
