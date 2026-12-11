---
title: "Time-window queries"
description: "Each collector keeps its newest events in a fixed-size buffer, and collect({ since, until }) returns those in a time window."
---

Each collector keeps its events in a fixed-size ring buffer (the constructor's
`maxSize`; `0` keeps nothing) and `collect({ since, until })` returns the
buffered events whose `timestamp` lies in the **inclusive** window, oldest
first. Either bound may be omitted, `since > until` matches nothing, and a
`NaN` or non-number bound throws a `RangeError`.

Starting with 0.3.0, every collector also offers `collectWithStats(window?)`. It returns the same
`events` with `evictions: { count, exact }` from the same snapshot. The count
covers recorded events that the collector's FIFO overwrote, using each
event's capture timestamp. When `exact` is false, the count is a lower bound.
The collector keeps the latest 512 eviction timestamps and summarizes older
ones by count and time range. A window that contains the whole older range
includes its count. A window that partially overlaps it can only count
matching recent evictions. A count that reaches its tracking limit is also
reported as a lower bound, capped at `Number.MAX_SAFE_INTEGER`.
If an overwritten event's timestamp cannot be recorded, any non-inverted
window reports a lower bound until the collector is cleared.

Reads are repeatable. `clear()` resets both events and eviction history, and
`maxSize: 0` results in zero evictions. Activity that never entered the buffer
is outside the count. If you filter retained events again, report those
omissions separately because eviction statistics contain no event details for
applying another filter.
