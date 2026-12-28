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

**Status:** beta. Install it with `npm install @logfn/core`. These pages describe
version 0.2.0 and later. Coming from 0.1? The
[changelog](https://github.com/21nCo/superfunctions/blob/dev/logfn/typescript/CHANGELOG.md)
lists what to change. Use the scoped name `@logfn/core`: the unscoped `logfn`
package on npm belongs to someone else. The Python package is
[`logfn` on PyPI](https://pypi.org/project/logfn/); these pages don't cover it.

The [source is on GitHub](https://github.com/21nCo/superfunctions/tree/dev/logfn/typescript).

## Pages

- [Quick start](/docs/quick-start): a console logger, and a logger that ships events to a collector.
- [Entry points](/docs/entry-points): the root, browser and server imports.
- [Logger](/docs/logger): levels, child loggers and flushing.
- [Redaction](/docs/redaction): what is removed before a sink sees an event.
- [Sinks](/docs/sinks): the console and HTTP sinks.
- [Other stages](/docs/other-stages): context, sampling and request ids.
