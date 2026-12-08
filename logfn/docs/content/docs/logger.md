---
title: "Logger"
description: "Create a logger, log at each level, add child loggers and flush pending sink calls."
---

- Levels: `trace`, `debug`, `info`, `warn`, `error`, `fatal`. The default is
  `info` when `NODE_ENV` is `production`, otherwise `debug`.
- `child({ name, level, ctx, tags })` inherits sinks, pipeline and context.
- An `Error` context is logged as `ctx.error`; any other non-record context
  (string, array, `Date`, `String` wrapper, bytes) as `ctx.value`, never
  spread. Non-array tags (also `baseTags` and child `tags`) are ignored; a child without `ctx` adds none.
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
- `registerProcessHandlers(logger)` (server entry): on SIGTERM or SIGINT it
  logs the signal, flushes once, logs nothing after that flush and exits
  with 143 or 130 (128 + the signal number). A second signal while that
  flush is pending exits at once with its own code, so a sink whose flush
  never settles cannot block shutdown. It returns an unregister function.
- A pipeline stage that throws drops the event, so a failing redaction stage
  cannot let an unredacted event through.
- Events are sanitized after the pipeline: errors become `{ name, message,
  stack, cause }`, cycles become `"[circular]"` and unserializable values
  become `"[unserializable]"`. One walk copies at most `MAX_TRAVERSAL` (256K) values and string or key characters; past it values become `"[max-size]"` and object entries stop unread (no later getter runs), so objects shared many times cannot expand exponentially. `ctx` and each schema field (`ts`, `level`, ids) have their own budget; other fields share one. Listing an object's own keys stays linear in their number (JavaScript has no lazy key enumeration); value reads, copies and output are bounded by `MAX_TRAVERSAL`. A date is written as its built-in ISO text (no caller `toISOString` override runs) and is charged like a string, as is each tag on the tags budget. Binary data (`Buffer`, typed arrays,
  `DataView`, `ArrayBuffer`, `SharedArrayBuffer`) becomes `"[unserializable]"`
  too, also in the redaction stage: no text rule could find a secret in its
  bytes.
- Sinks bound the size, after their own redaction, so truncation can never
  cut a secret's delimiter before `sinkHttp` redacts it. Both built-in sinks
  (`validateAndSerialize`) keep every event within 64 KB of UTF-8 JSON: an
  oversized event loses its context; if its other fields are still large,
  metadata is cut to the schema fields of at most 256 characters and tags are
  removed; then the message is shortened. A custom sink receives the
  sanitized event without a size bound.
