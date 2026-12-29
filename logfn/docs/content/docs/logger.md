---
title: "Logger"
description: "Create a logger, log at each level, add child loggers and flush pending sink calls."
---

- Levels: `trace`, `debug`, `info`, `warn`, `error`, `fatal`. The default is
  `info` when `NODE_ENV` is `production`, otherwise `debug`.
- `child({ name, level, ctx, trustedContext, tags, correlation })` inherits sinks, pipeline,
  context and correlation ids.
- An `Error` context is logged as `ctx.error`; any other non-record context
  (string, array, `Date`, `String` wrapper, bytes) as `ctx.value`, never
  spread. Non-array tags (also `baseTags` and child `tags`) are ignored; a child without `ctx` adds none.
- `trustedContext` (logger and `child` option) holds facts the program has
  checked itself, such as who acted and where. Every event carries them in its
  own top-level field `trusted`, beside `ctx`:

  ```ts
  const logger = createLogger({ name: "api", trustedContext: { region: "eu" } });
  logger.child({ trustedContext: { requestId } }).info("saved", { region: "us" });
  // { ..., ctx: { region: "us" }, trusted: { region: "eu", requestId } }
  ```

  A reader that needs to know who did something, or where, must use `trusted`
  only, never `ctx`: base, child and call context and `enrichContext` can write
  any name into `ctx`, but nothing into `trusted`. Only a pipeline stage of the
  program itself can change it. Read it from the structured event or the JSON
  output, not from the pretty console text, which a message can imitate.
  - A child inherits the fields and its own value wins; a value of `undefined`
    is left out, also when the child would inherit one. Values are read once, when the logger or child is created,
    into a JSON-safe copy, and each event gets its own copy of that.
  - The `trusted` record the logger puts into an event holds at most 8 KB of
    JSON, measured before any stage or redaction, which can make the sent field
    larger. Past that it gets `_truncated: true`
    and the room is given out in key order: a value that no longer fits becomes
    `"[max-size]"`, and later ones that fit are kept. A name that does not fit
    even with that marker is left out, so put the facts you need most first.
    A child applies the limit to its own merged facts: one the parent had to
    cut is whole again when the child makes room for it.
  - It is redacted like `ctx`, but `allowlist` does not apply to it: exempt a
    fact with `trustedAllowlist: ["trusted.region"]`, which in turn does not
    exempt a `region` in `ctx.trusted`. Redaction never renames the field
    or hides its size marks. An app that lists `trusted` as a sensitive key
    (`keys: ["trusted"]`) hides the checked facts too: the whole field becomes
    `"[redacted]"`, a text instead of a record, unless `allowlist` names `trusted`.
    The same happens when a redactor's own rules would change the name `trusted`
    to one it treats as sensitive. Another field that redaction renames to
    `trusted` or `trusted#<n>` is kept under a numbered name such as
    `trusted#2`. If that is not the name it had before, its value is always
    masked, also when `allowlist` names it.
  - It counts towards the 64 KB event limit, but an oversized event loses its
    `ctx`, not `trusted`.
- Logging calls and `flush()` never throw. Pipeline and sink failures go to
  `onError` (default `console.error`). `flush()` first waits for pending
  async sink calls, including calls made through child loggers and, for up to
  16 rounds, calls that an `onError` handler starts while it waits. Then it
  flushes every sink.
  Reading a sink's `flush` or a sink's or stage's `name` is inside the same
  isolation: a throwing getter is reported, and sibling sinks still flush.
  An `onError` that logs through a failing sink, or calls `flush()` while a
  sink's flush fails, is never called for the failure it caused, whether the
  sink throws at once or its promise rejects later (also through child
  loggers or another logger's `onError`); that failure goes to
  `console.error` instead, so one error cannot start a loop.
- `stats()` shows what was lost, for the logger, its parent and its children
  together: `{ dropped, sinks: [{ sink, pending, failedFlushes, dropped }] }`.
  - The outer `dropped` counts events lost before any sink, because a pipeline
    stage or the logger failed. Sampled events are not counted.
  - `sinks` has one entry per distinct configured or attached sink. Its `dropped` counts events by reason:
    `sink_failed` (the sink threw or rejected) and the `sinkHttp` reasons
    `queue_full`, `delivery_failed`, `closed` and `redaction_failed`, which
    cover every logger that uses that sink. A custom sink can report those too,
    from a synchronous `stats()` that returns `droppedByReason`. It must leave
    out events whose call threw or rejected: the logger counts those.
  - `pending` counts async calls that have not settled. It keeps rising when a
    custom sink never settles, so bound the queue of such a sink yourself.
  - Reasons are a fixed list and values are numbers, so the counts hold no event
    content and do not grow with traffic. Read them from a health check or a
    metrics job; they start at zero with each process.
- `registerProcessHandlers(logger)` (server entry): on SIGTERM or SIGINT it
  logs the signal, flushes once, logs nothing after that flush and exits
  with 143 or 130 (128 + the signal number). A second signal while that
  flush is pending exits at once with its own code, so a sink whose flush
  never settles cannot block shutdown. It returns an unregister function.
- A pipeline stage that throws drops the event, so a failing redaction stage
  cannot let an unredacted event through.
- Events are sanitized after the pipeline: errors become `{ name, message,
  stack, cause }`, cycles become `"[circular]"` and unserializable values
  become `"[unserializable]"`. One walk copies at most `MAX_TRAVERSAL` (256K) values and string or key characters; past it values become `"[max-size]"` and object entries stop unread (no later getter runs), so objects shared many times cannot expand exponentially. `ctx`, `trusted` and each schema field (`ts`, `level`, ids) have their own budget; other fields share one. Listing an object's own keys stays linear in their number (JavaScript has no lazy key enumeration); value reads, copies and output are bounded by `MAX_TRAVERSAL`. A date is written as its built-in ISO text (no caller `toISOString` override runs) and is charged like a string, as is each tag on the tags budget. Binary data (`Buffer`, typed arrays,
  `DataView`, `ArrayBuffer`, `SharedArrayBuffer`) becomes `"[unserializable]"`
  too, also in the redaction stage: no text rule could find a secret in its
  bytes.
- Sinks bound the size, after their own redaction, so truncation can never
  cut a secret's delimiter before `sinkHttp` redacts it. Both built-in sinks
  (`validateAndSerialize`) keep every event within 64 KB of UTF-8 JSON: an
  oversized event loses its context; if its other fields are still large,
  metadata is cut to the schema fields of at most 256 characters and tags are
  removed; then the message is shortened. `trusted` is kept, unless a stage
  or redaction made it so large that the event still does not fit: then the same marker as
  for `ctx` replaces it. A `trusted` over `MAX_TRAVERSAL` gets that marker
  already when the event is sanitized, without `_originalSize`. A custom sink receives the
  sanitized event without a size bound.

## Correlation and per-sink event copies

```typescript
const requestLog = logger.child({ correlation: { requestId: "request-123", userId: "user-7" } });
requestLog.info("request accepted"); // requestId and userId are top-level event fields
```

- `correlation` (`traceId`, `spanId`, `requestId`, `userId`, `tenantId`), on
  `createLogger` or `child()`, is copied from the object's own fields. A child's
  values are merged over its parent's, and `undefined` clears an inherited
  value. IDs are strings. Other values are written as text, like tags.
  `userId` and `tenantId` are hidden only by the pipeline's or sinks' redaction.
- Each TypeScript sink receives its own copy of an event, so a sink may change it.

## Add a sink to a running logger

```typescript
const events: LogEvent[] = [];
const detach = logger.addSink((batch) => {
  events.push(...batch); // events of the logger, its parents and its children
});
logger.info("import started");
detach();
```

- In TypeScript, `addSink(sink)` attaches a sink to every logger that shares the same root,
  including siblings and children created later. It returns a detach function
  that may be called more than once.
- A sink that is attached twice, or also listed in `sinks`, receives each event
  once. It keeps receiving events until every attachment is detached, and after
  that only if it is in `sinks`.
- Detaching affects later events only. A flush already in progress can still
  flush the sink. A later `flush()` waits for pending calls, and flushes the
  sink only if it is still configured or attached. Flush a buffering sink
  before detaching it.
- When logging continues during `flush()`, an attached sink can flush in up
  to 16 rounds, each after pending calls settle. With every sink, attached or configured,
  only events logged before the last `flush()` starts are sure to be delivered:
  an event logged while it runs can stay behind when a sink is slow.
- `stats()` lists the attached sinks after the configured ones.

In Python, `logger.add_sink(sink)` follows the same attachment and detach rules.
`add_sink` is available in versions after 0.1.0.
For example, `detach = logger.add_sink(events.extend)` attaches to the same
logger family and `detach()` removes that attachment. Use `await logger.flush()`
before detaching a buffering sink.
A sink call that is still running on another thread when `flush()` ends is not
waited for; its event is written with the next flush, so stop logging, or wait
for your own threads, before the last flush.
