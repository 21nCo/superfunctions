---
package: "@superfunctions/observability"
description: Collect request-scoped events, metrics, and spans across shared libraries.
---

Create an observability instance when several pieces of a request need to emit events or record timings in the same scope. The application supplies channels or a logger and can read the request's summary when the handler finishes.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/observability
```

## Measure an operation within a request

The example uses Web Crypto to generate a request ID. Run it on Node.js 20 or later, or enable Web Crypto on Node.js 18 with `--experimental-global-webcrypto`. If your application already has an ID, pass it as `requestId` to `startRequest`.

```ts
import { createObservability, readObservationGroup } from "@superfunctions/observability";

const observability = createObservability({ service: "catalog" });
const request = observability.startRequest({ method: "GET", path: "/health" });

await observability.runWithRequest(request, () => {
  const span = observability.span({ kind: "handler", operation: "health" });
  span.end({ ok: true });
});

const summary = request.finish({ status: 200 });
console.log(readObservationGroup(summary, "handler").count); // 1
```

## Main exports

| Export | Use |
| --- | --- |
| `createObservability` | Create an instance with shared labels, a logger, and optional event and metric sinks. |
| `normalizeObservability` | Resolve a logger, config, or existing instance. Falsy configuration disables instrumentation. |
| `RequestObservation`, `RequestObservationSnapshot` | Work with request context and report totals, timings, and error counts grouped by metric kind. |
| `instrumentMethods` | Wrap a dependency to record method duration and success or failure. |
| `readObservationGroup`, `roundObservationMs` | Get a summary for one kind or format durations to two decimal places. |
| `createAsyncLocalRequestContext` | Supply an explicit async request context from the `/node` subpath. |

Start a request at the handler boundary, use `runWithRequest` while serving it, and finish it once the status is known. Use `child` to add a service or component scope to shared instrumentation. The Node runtime uses async-local context by default. In a runtime that only provides synchronous scope, pass a compatible `requestContext` to retain scope across `await`, or call methods directly on the request observation.

For simple event tracking, see [Metrics](/docs/packages/runtime/metrics). See the [package source](https://github.com/21nCo/superfunctions/tree/dev/packages/observability) for the event, metric, and trace contracts.
