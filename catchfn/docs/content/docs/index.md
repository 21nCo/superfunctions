---
title: "CatchFn"
description: "Collect console, network and error evidence in the browser and Node, with redaction."
---

Console, network, breadcrumb, error and WebSocket collectors that record what happened in a
browser or Node process as versioned **evidence events**. The collectors run on
their own: no reporter client, widget or server is needed. Sending, storing and showing the
evidence is up to your application.

**Status:** `catchfn` 0.2.0 on npm. It is pre-1.0, so the API can change between minor releases.
0.2.0 moved console events to `schemaVersion` 2, which older validators reject. Runs in browsers
and Node.js 18.17 or later. There is no Python package for these collectors.

## Install

```sh
npm install catchfn
```

## Pages

- [Install](/docs/install)
- [Quick start](/docs/quick-start)
- [Evidence event formats](/docs/evidence-event-formats)
- [Time-window queries](/docs/time-window-queries)
- [Patching and `stop()`](/docs/patching-and-stop)
- [Patching edge cases](/docs/patching-details)
- [Serialization](/docs/serialization)
- [Redaction](/docs/redaction)
- [Packages](/docs/packages)

Source: [catchfn on GitHub](https://github.com/21nCo/superfunctions/tree/dev/catchfn).
