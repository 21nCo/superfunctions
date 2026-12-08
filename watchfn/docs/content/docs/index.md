---
title: "WatchFn"
description: "Ingest, store and query development telemetry events."
---

A small event runtime for development telemetry. You ingest events explicitly, the runtime writes them to the storage adapter you chose, and you query them back by time range, type and attributes. Nothing starts until you call `start()`. No collector, timer or process handler runs unless you register one.

This is not a monitoring platform. There is no dashboard, APM, RUM, synthetics or alerting.

## Install

```sh
npm install @watchfn/core
```

## Pages

- [Entry points](/docs/entry-points)
- [Quick start](/docs/quick-start)
- [Behaviour](/docs/behaviour)
- [Provenance and versions](/docs/provenance-and-versions)

Source: [watchfn on GitHub](https://github.com/21nCo/superfunctions/tree/dev/watchfn).
