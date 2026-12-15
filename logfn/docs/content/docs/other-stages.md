---
title: "Other stages"
description: "Pipeline stages for adding context, sampling by level and attaching request ids."
---

- `enrichContext(static, dynamic?)`: adds fields; `dynamic()` fields override
  `static` ones, and the event's own context overrides both.
- `sample(rates, { random })`: per-level keep rate (defaults: error, fatal,
  warn 1; info 0.1; debug 0.01; trace 0).
- `withRequestIds({ generate })`: adds trace, span and request ids when the
  event has none of them; an event that already has any one is left alone.
  The default generator makes W3C-sized ids. `parseW3CTraceContext(header)` validates a
  `traceparent` value.
