---
title: "Provenance and versions"
description: "Ported from watchfn/typescript in 21nCo/super-functions.next at 523c66ae8cf981ff8331d56386cec1f81c704182."
---

Ported from `watchfn/typescript` in `21nCo/super-functions.next` at `523c66ae8cf981ff8331d56386cec1f81c704182`. The port keeps the event runtime, storage, query, HTTP and process-metrics concepts and reimplements them against the contract above. In particular, the `next` query handler always returned an empty result. This version's `/query` returns persisted events.

The package version stays at `0.0.3`, the `next` version, because `@memoryfn/core` in this workspace declares an optional peer on `@watchfn/core@0.0.3`. Version `0.0.3` on the npm registry is the old `next` build with a different API. Before publishing this package, bump its version and update that peer range together.

`@superfunctions/db` is an optional peer at `^0.3.2 || ^0.4.0`. Its SQL adapters expose `rawSql` starting in 0.3.2. You need it only for `@watchfn/core/sqlite`.
