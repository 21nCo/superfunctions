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
  retries as that takes, and never rejects (on a hidden browser page events can
  stay queued, see below); events logged while it waits keep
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
  browsers the request uses `keepalive` when the body fits in 60,000 bytes of
  UTF-8, a limit shared by all open `keepalive` requests of the page's HTTP
  sinks; otherwise it is sent without `keepalive`.
- When a browser page is hidden or about to unload, a sink with the default
  memory queue hands its undelivered events to the browser at once, as
  `keepalive` requests with the usual headers, cookies and redirect rule, as
  far as they fit in what is left of those 60,000 bytes. They count as sent
  only once the collector confirms them. What does not fit, is not confirmed or
  fails stays queued, and `attachFlushHooks` starts no other request for it.
  While the page is hidden, the sink sends only what fits in this way, also of
  events logged meanwhile, and the rest goes out when the page is visible
  again. A `flush()` on a hidden page keeps to this too: it waits for the
  requests that are open and resolves with the rest still queued. Only
  `close()` still sends or drops everything. On a page that stays open after
  all, the usual delivery goes on. Events can still be lost when the page
  closes, and an event can arrive twice. A configured `fetch` that ignores its
  abort `signal` may still deliver an event after `timeoutMs`, even one already
  counted as dropped. The sink listens for these page events until `close()`,
  so close a sink you no longer use.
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

### Keep events across page loads (`offlineBuffer: "indexeddb"`)

By default undelivered events wait in memory and can be lost when the page closes.
A browser app can store them in IndexedDB instead:

```typescript
const http = sinkHttp({
  url: "https://collector.example.com/ingest",
  auth: { token },
  offlineBuffer: "indexeddb",
  offlineKey: accountId, // stored as is: an id, never a secret
});
```

- Events are stored before they are sent, already redacted, and only the exact
  events the collector accepted are removed. A new sink for the same queue
  sends what an earlier page left behind after `flushIntervalMs`, or on
  `flush()`.
- Delivery is at least once. The collector can receive an event twice: when
  two tabs share a queue, or when the page closes between the response and the
  removal.
- When delivery fails after all attempts, the events stay stored, `onError` is
  called, and the sink tries again after 30 seconds (or `flushIntervalMs` when
  that is longer), on `flush()`, or on the next page load.
- `flush()` and `close()` reject when events could not be stored, sent or
  removed after sending. After a failed `close()` the sink accepts no new
  events, but `close()` can be called again.
- `flush()` and `close()` cover every event stored before the call and the
  events the sink itself accepted before it. When tabs share a queue, they may
  also cover, and reject for, an event that another tab stores around the call.
- While `flush()` cannot read the store, `onError` is called for the first
  failure only, so it may call `flush()` itself. The others go to
  `console.error`, and each `flush()` still rejects.
- A collector that answers 400, 413 or 422 may refuse the content of an event.
  The batch is split until the refused events are alone, and the others are
  delivered. After ten refusals that leave events stored, with no acceptance
  between them, delivery pauses. The next delivery resumes after those rows.
  A refused event stays stored and is retried like a failed delivery. A proxy can
  give the same answer for a reason that passes. Until it is accepted or
  displaced by newer events, `flush()` and `close()` reject, and new events
  wait up to 30 seconds (or `flushIntervalMs` when that is longer) for the
  next try.
- When your collector uses one of these statuses only for events it will never
  accept, list it: `permanentRejections: [422]`. An event refused alone with
  that status is then dropped as `delivery_failed`.
- The queue keeps the newest `maxQueue` events, counted over all tabs that share
  it. The sink whose write exceeds the limit counts the drop (`queue_full`), and
  `stats().queued` includes the stored events as of its last access.
- A queue belongs to `url` plus `offlineKey`. A sink with `auth`, `headers` or
  a url with a query or fragment must set `offlineKey`; use one per account, and
  per destination when headers or a secret select it, so that no event is sent
  with another account's credentials or to another project. The path is stored
  too, so do not use this mode with a secret in the path. The query is stored
  only as a hash, and another query is another queue.
- `sinkHttp` throws for a url parameter named like a credential (`token`,
  `sid`, or a name in `redact.keys`): it could be a secret or select the
  destination. Send a secret in `auth` or `headers`. When the value is public,
  add the parameter in a custom `fetch` and make it part of `offlineKey`.
- Requests are made with `credentials: "omit"`: the browser's cookies can belong
  to another account by the time stored events are sent. Authenticate with
  `auth` or `headers`. A custom `fetch` must keep this setting.
- `sinkHttp` throws when IndexedDB is not available, as in server-side
  rendering. Events that cannot be stored later (for example on a full disk)
  are lost and not sent: the storage error goes to `onError`, and the promise
  returned by the sink call rejects. The sink's `stats()` leaves them out; a
  logger counts them as `sink_failed`.
- An event logged just before the page closes can be lost while its write is
  still running.
- Events that `onDrop`, `onError` or `fetch` log synchronously to the same sink
  are stored too, and count towards `maxQueue`. They are sent after
  `flushIntervalMs` or with other events, and neither callback is called when
  only such events are lost.
