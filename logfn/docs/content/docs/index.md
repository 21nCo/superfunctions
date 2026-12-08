---
title: "LogFn"
description: "Structured logs for browser and server, with redaction and sampling."
---

Structured logging for browser and server with redaction, enrichment, sampling
and bounded transports. No runtime dependencies.

This is the reusable LogFn event pipeline on `dev`, ported from
`21nCo/super-functions.next` at `523c66ae8cf981ff8331d56386cec1f81c704182`
(`logfn/typescript`). The HTTP framework middleware (`http/express`,
`http/fastify`, `http/hono`, `http/watch`) and the LogFn admin product are not
part of this package.

> These pages describe `@logfn/core` on the `dev` branch. The version on npm (0.1.1) predates it: it has no `./browser` or `./server` entry points. Use the source until the next release.

## Install

Until the next npm release, build `@logfn/core` from source and install the packed tarball:

```sh
git clone https://github.com/21nCo/superfunctions.git
cd superfunctions
npm ci
npm run build --workspace @logfn/core
npm pack --workspace @logfn/core
# then, in your project:
npm install /path/to/superfunctions/logfn-core-*.tgz
```

## Pages

- [Entry points](/docs/entry-points)
- [Quick start](/docs/quick-start)
- [Logger](/docs/logger)
- [Redaction](/docs/redaction)
- [Sinks](/docs/sinks)
- [Other stages](/docs/other-stages)
- [Development](/docs/development)

Source: [logfn on GitHub](https://github.com/21nCo/superfunctions/tree/dev/logfn).
