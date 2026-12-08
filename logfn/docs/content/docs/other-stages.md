---
title: "Other stages"
description: "Other stages in LogFn."
---

- `enrichContext(static, dynamic?)`: adds fields; event context wins.
- `sample(rates, { random })`: per-level keep rate (defaults: error, fatal,
  warn 1; info 0.1; debug 0.01; trace 0).
- `withRequestIds({ generate })`: adds W3C-sized trace, span and request ids
  when the event has none. `parseW3CTraceContext(header)` validates a
  `traceparent` value.
