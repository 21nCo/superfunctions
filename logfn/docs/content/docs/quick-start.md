---
title: "Quick start"
description: "Log to the console, then ship redacted, sampled events to a collector."
---

These examples need `@logfn/core` 0.2.0 or later (`npm install @logfn/core`). The root import below works in any runtime; import from `@logfn/core/browser` or `@logfn/core/server` when you want only that runtime's helpers.

```typescript
import { createLogger, enrichContext, redactSecFn, sample, sinkHttp } from "@logfn/core";

// Without sinks a logger writes to the local console only.
const local = createLogger({ name: "my-app" });

// Remote delivery is always explicit.
const http = sinkHttp({ url: "https://collector.example.com/ingest" });
const logger = createLogger({
  name: "my-service",
  level: "info",
  pipeline: [enrichContext({ service: "billing" }), redactSecFn(), sample({ info: 0.1 })],
  sinks: [http],
});

logger.error("charge failed", new Error("card declined"));
await logger.flush();
```

To authenticate to the collector, pass `auth: { token }` to `sinkHttp`; the token is sent as `Authorization: Bearer <token>`.

`devLogger(name)` logs pretty, colored output at `debug`. `serverLogger({ name,
url?, level? })` logs redacted JSON to the console and adds an HTTP sink only
when `url` is given.
