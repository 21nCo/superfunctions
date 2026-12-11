---
title: "LogFn"
description: "Structured logs for browser and server, with redaction and sampling."
---

LogFn is a structured logger for browser and server code. Each event passes
through the pipeline stages you configure (add context, redact secrets, sample
by level) and then to one or more sinks: the console, or an HTTP collector with
batching, retries and a bounded queue. A logger from `createLogger()` starts with an
empty pipeline, so its console output isn't redacted until you add a stage such as
`redactSecFn()`. `serverLogger()` adds that stage for you, and `sinkHttp()` redacts every event
before sending it whatever the pipeline holds. It has no runtime
dependencies.

**Status: not published yet.** The API on these pages is `@logfn/core` 0.1.2,
which is not on npm yet. npm has 0.1.1, an older API without the `/browser` and
`/server` entry points, so the examples here won't run against it. Use the
scoped name `@logfn/core`: the unscoped `logfn` package on npm belongs to
someone else. Python has an early `logfn` 0.0.1 on PyPI that these pages don't
cover.

Once 0.1.2 is released, install it with `npm install @logfn/core`. The
[source is on GitHub](https://github.com/21nCo/superfunctions/tree/dev/logfn/typescript).

## Pages

- [Quick start](/docs/quick-start): a console logger, and a logger that ships events to a collector.
- [Entry points](/docs/entry-points): the root, browser and server imports.
- [Logger](/docs/logger): levels, child loggers and flushing.
- [Redaction](/docs/redaction): what is removed before a sink sees an event.
- [Sinks](/docs/sinks): the console and HTTP sinks.
- [Other stages](/docs/other-stages): context, sampling and request ids.
