---
package: "@superfunctions/metrics"
description: Emit named events through an application-owned telemetry sink.
---

Use an emitter when a library needs to report simple events such as job completion or throttling without choosing a telemetry vendor. The application supplies a tracking callback and can add a namespace so event names stay consistent.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/metrics
```

## Track a queue event

```ts
import { createMetricsEmitter, createNamespacedEmitter } from "@superfunctions/metrics";

const sink = createMetricsEmitter((event, properties) => console.log(event, properties));
const metrics = createNamespacedEmitter("queue", sink);

metrics.track("completed", { jobType: "refresh-catalog" });
```

## Main exports

| Export | Use |
| --- | --- |
| `MetricsEmitter` | Pass a `track(event, properties?)` contract into a component. |
| `createMetricsEmitter` | Wrap a sync or async tracking callback. Omit the callback for a no-op emitter. |
| `createNamespacedEmitter` | Prefix names with a dot-separated namespace. An already prefixed name keeps its existing prefix. |

The wrapper created by `createMetricsEmitter` ignores callback failures so telemetry cannot interrupt the caller's work. `track` does not wait for the sink to finish. Use it for best-effort metrics and use a durable application workflow for records that must be retained.

Use [Observability](/docs/packages/runtime/observability) when you also need spans or request-scoped aggregation. See the [package source](https://github.com/21nCo/superfunctions/tree/dev/packages/metrics).
