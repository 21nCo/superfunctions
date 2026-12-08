---
title: "WatchFn"
description: "Ingest, store and query development telemetry events."
---

A small event runtime for development telemetry. You ingest events explicitly, the runtime writes them to the storage adapter you chose, and you query them back by time range, type and attributes. Nothing starts until you call `start()`. No collector, timer or process handler runs unless you register one.

This is not a monitoring platform. There is no dashboard, APM, RUM, synthetics or alerting.

> These pages describe `@watchfn/core` on the `dev` branch. The version on npm (0.0.4) has a different API and no `./sqlite` or `./http` entry points. Use the source until the next release.

## Install

Until the next npm release, build `@watchfn/core` and the workspace packages it depends on from source, then pack and install them together, as the package's own packed-install check does, so every package comes from the same `dev` checkout:

```sh
git clone https://github.com/21nCo/superfunctions.git
cd superfunctions
npm ci
npx turbo run build --filter=@watchfn/core...
npm pack --workspace @watchfn/core --workspace @superfunctions/http --workspace @superfunctions/observability --workspace @superfunctions/db
# then, in your project:
npm install /path/to/superfunctions/watchfn-core-*.tgz /path/to/superfunctions/superfunctions-http-*.tgz /path/to/superfunctions/superfunctions-observability-*.tgz
# for the SQLite storage, also:
npm install /path/to/superfunctions/superfunctions-db-*.tgz drizzle-orm better-sqlite3
```

## Pages

- [Entry points](/docs/entry-points)
- [Quick start](/docs/quick-start)
- [Behaviour](/docs/behaviour)
- [Provenance and versions](/docs/provenance-and-versions)

Source: [watchfn on GitHub](https://github.com/21nCo/superfunctions/tree/dev/watchfn).
