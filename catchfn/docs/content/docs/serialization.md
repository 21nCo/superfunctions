---
title: "Serialization"
description: "How CatchFn snapshots captured values: the forms it keeps, its size bounds and what it drops."
---

Captured values are snapshotted under a closed set of forms:

- JSON primitives (strings, finite numbers, booleans, `null`) are kept;
- `Error` becomes `{ name, message, stack, ...own properties }`;
- plain objects and arrays are copied at most 5 container levels deep (deeper
  containers become `"[Max Depth]"`) with at most 200 keys or items each,
  a truncation marker included;
- a container that refers back to one of its ancestors becomes `"[Circular]"`;
- DOM nodes become `"<tag#id.class>"`;
- everything else becomes `String(value)`, or `"[Unserializable]"` when that
  conversion throws.

One entry is at most 10 KB of UTF-8 JSON; strings are cut and containers stop
early with a `"[Truncated]"` marker (the last array item, or a record key
whose value counts the omitted keys; `"[Truncated 2]"`, ... when the record
already holds that key). A breadcrumb's `data` and
`message`, a network event's `url` and each header record, an error event's
`message`, `filename` and thrown value (an `Error`'s name, message and stack
together, or `value`), and a websocket event's `url`, are entries.
