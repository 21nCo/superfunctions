---
title: "Evidence event formats"
description: "Every event has a schemaVersion, a kind (\"console\", \"network\", \"breadcrumb\", \"error\" or \"websocket\"), a seq capture-order number and a timestamp in epoch milliseconds, plus the fields of its kind."
---

Every event has a `schemaVersion`, a `kind` (`"console"`, `"network"`,
`"breadcrumb"`, `"error"` or `"websocket"`), a `seq` capture-order number and a `timestamp` in epoch
milliseconds, plus the fields of its kind. The format is closed: extra fields
are invalid. Check an event with `validateEvidenceEvent(event)` (returns a list
of problems, empty when valid) or with any JSON Schema 2020-12 validator and
the exported `evidenceEventSchema`. Integer fields (`seq`, `timestamp`,
`argumentCount`, `status`, `lineno`, `colno`, `size`, `code`) are safe integers in both, and nested records (`data`, header
records, and objects in legacy `args`) must be plain or null-prototype objects without a
callable `toJSON`.

| kind | fields |
| --- | --- |
| `console` | `level` (`log`, `info`, `warn`, `error`, `debug`), `argumentCount`, `source` (`console`), optional `lineno` and `colno` |
| `network` | `transport` (`fetch`, `xhr`), `method`, `url`, optional `status`, `statusText`, `duration`, `requestHeaders`, `responseHeaders` |
| `breadcrumb` | `type` (`navigation`, `console`, `network`, `user`, `custom`), optional `message`, `data`, `category`, `level` (`debug`, `info`, `warning`, `error`) |
| `error` | `source` (`error`, `unhandledrejection`), `message`, optional `name`, `stack`, `filename`, `lineno`, `colno`, `value` |
| `websocket` | `type` (`open`, `message`, `close`, `error`), `url`, optional `direction` (`sent`, `received`) and `size` (messages), `code` and `wasClean` (close) |

Captured events are frozen.

Starting with 0.2.0, console collectors record metadata with `schemaVersion: 2`.
The other collectors continue to emit version 1. Use `argumentCount`
to show how many arguments were passed. The original console call receives
the arguments unchanged, and the collector never inspects their contents.
Wrapped calls omit coordinates and never request a stack. If your instrumentation
already knows the numeric call site, use `collector.record(level, argumentCount,
lineno, colno)` to record it directly. This method can be used without starting
the console wrappers. The current validators accept saved v1 events with `args`
from earlier releases. Update validators before consuming the new console events.
