---
title: "Quick start"
description: "// Without sinks a logger writes to the local console only."
---

```typescript
import { createLogger, enrichContext, redactSecFn, sample, sinkHttp } from "@logfn/core";

// Without sinks a logger writes to the local console only.
const local = createLogger({ name: "my-app" });

// Remote delivery is always explicit.
const http = sinkHttp({ url: "https://collector.example.com/ingest", auth: { token } });
const logger = createLogger({
  name: "my-service",
  level: "info",
  pipeline: [enrichContext({ service: "billing" }), redactSecFn(), sample({ info: 0.1 })],
  sinks: [http],
});

logger.error("charge failed", new Error("card declined"));
await logger.flush();
```

`devLogger(name)` logs pretty, colored output at `debug`. `serverLogger({ name,
url?, level? })` logs redacted JSON to the console and adds an HTTP sink only
when `url` is given.
