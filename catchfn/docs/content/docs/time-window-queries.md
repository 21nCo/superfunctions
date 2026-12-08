---
title: "Time-window queries"
description: "Each collector keeps its events in a fixed-size ring buffer (the constructor's maxSize; 0 keeps nothing) and collect({ since, until }) returns the buffered events whose timestamp lies in the inclusive"
---

Each collector keeps its events in a fixed-size ring buffer (the constructor's
`maxSize`; `0` keeps nothing) and `collect({ since, until })` returns the
buffered events whose `timestamp` lies in the **inclusive** window, oldest
first. Either bound may be omitted, `since > until` matches nothing, and a
`NaN` or non-number bound throws a `RangeError`.
