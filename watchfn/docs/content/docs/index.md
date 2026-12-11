---
title: "WatchFn"
description: "Ingest, store and query development telemetry events."
---

A small event runtime for development telemetry. You ingest events explicitly, the runtime writes them to the storage adapter you chose, and you query them back by time range, type and attributes. Nothing starts until you call `start()`. No collector, timer or process handler runs unless you register one.

This is not a monitoring platform. There is no dashboard, APM, RUM, synthetics or alerting.

**Status: not published yet.** The API on these pages is not on npm yet. `@watchfn/core` 0.0.4 on npm is an older monitoring API with alerts and anomaly detectors, and it has no `createWatch` and no `./sqlite` or `./http` entry points, so the examples here won't run against it. Once the new version is released, install it with `npm install @watchfn/core`. The [source is on GitHub](https://github.com/21nCo/superfunctions/tree/dev/watchfn/typescript).

Its dependency `@superfunctions/http` installs from npm. The SQLite storage (`@watchfn/core/sqlite`) also needs `@superfunctions/db` (`^0.3.2 || ^0.4.0`) and a SQLite adapter; the [quick start](/docs/quick-start) uses `drizzle-orm` and `better-sqlite3`.

