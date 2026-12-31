---
title: Events
description: Every filefn event with its payload, when it fires, and what's redacted.
---

# Events

filefn emits seven typed events. Subscribe via `fileFn.events.on(name, listener)`.

## Lifecycle

| Event | Fires | Payload (key fields) |
| --- | --- | --- |
| `upload.started` | After `POST /upload/init` succeeds. | `uploadSessionId`, `fileName`, `size`, `mimeType`, `policy`, `principalId`, `tenantId` |
| `part.recorded` | After `POST /upload/:id/parts/:n/complete` succeeds. | `uploadSessionId`, `partNumber`, `size` |
| `file:uploaded` | After `POST /upload/:id/complete` succeeds. | `fileId`, `versionId`, `fileName`, `size`, `mimeType`, `ownerId`, `tenantId` |
| `file:deleted` | After `DELETE /:fileId` succeeds. | `fileId`, `ownerId`, `tenantId` |

## Processing

| Event | Fires | Payload (key fields) |
| --- | --- | --- |
| `processing.started` | After upload completes; processors begin. | `fileId`, `versionId` |
| `processing.completed` | After all processors finish. For a queued job it is at least once: a delivery that fails or is evicted after the last processor finished, but before the job recorded its completion, leaves the next delivery to emit it; overlapping deliveries of one job can each emit it; a delivery that finds the completion recorded emits nothing. For a queued job, `artifactsCreated` counts the job's artifacts across its deliveries. Artifacts and run rows are still written once per idempotency key. | `fileId`, `versionId`, `artifactsCreated` |
| `processing.failed` | A processor threw / returned `success: false`, or its result was refused or could not be stored. Without a queue, a run triggered in the background emits it once with every error, after the run's `processing.completed`, which counts the artifacts that were stored. A run without a queue whose file version is deleted before it finishes emits neither event and publishes no artifact, also when the same object was imported again meanwhile. For a queued job (`createProcessingJobHandler`), only on the final delivery, once the queue's retries are used up, and never for a job whose file version was deleted (a cleanup of that version's output that fails on the final delivery is logged as an error and not retried). A job queued without marks by an earlier server for a marked version emits it on its first delivery. Nothing is emitted when FileFn cannot confirm that the version is still stored; that failure is only logged. | `fileId`, `versionId`, `error?` |

## Common envelope fields

```ts
interface FileFnEvent {
  type: string;          // "upload.started"
  timestamp: string;     // ISO 8601
  requestId?: string;    // request correlation id
}
```

Plus the per-event payload fields.

## Redaction

The kernel sanitises event payloads before emitting. Tokens, signatures, signed URLs, `Authorization` headers, and live-token strings (`upls_live_*`) are replaced with `[REDACTED]`. You can subscribe to events without worrying about leaking secrets to your logger / queue.

## Wiring

```ts
fileFn.events.on("file:uploaded", (event) => {
  console.log("uploaded", event.fileId, event.versionId);
  // Persist to audit log, kick off downstream pipelines, etc.
});

fileFn.events.on("processing.completed", (event) => {
  if (event.artifactsCreated > 0) {
    invalidateRenderCache(event.fileId);
  }
});

fileFn.events.on("processing.failed", (event) => {
  alertOps({ fileId: event.fileId, error: event.error });
});
```

## Authoring custom events

For domain-specific events (share-clicked, virus-detected, sentiment-scored), emit them from your processors / hooks via your own emitter. The kernel doesn't ship hooks for arbitrary event injection — keep custom events in your own observability layer.

## See also

- [Core Concepts › Events](https://filefn.com/docs/core-concepts/events).
- [Core Concepts › Observability](https://filefn.com/docs/core-concepts/observability).
