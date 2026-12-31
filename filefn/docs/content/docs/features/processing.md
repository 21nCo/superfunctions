---
title: Processing
description: The filefn processing pipeline — thumbnails, PDF previews, OCR, image transforms, audio waveforms, video posters — with composable processors and stable artifacts.
---

# Processing

filefn ships an opt-in processing pipeline backed by `@filefn/processing`. Processors are functions that run after a successful upload, write artifacts, and emit `processing.*` events.

## Enabling

```ts
import { createFileFn } from "@filefn/server";
import { createThumbnailProcessor, createSvgRasterProcessor, createPdfPreviewProcessor } from "@filefn/processing";

const fileFn = createFileFn({
  database: db, storage,
  processing: {
    enabled: true,
    processors: [
      createThumbnailProcessor({
        sizes: [
          { name: "thumb", width: 256, height: 256 },
          { name: "preview", width: 1024, height: 1024 },
        ],
        format: "jpeg",
        quality: 80,
      }),
      createSvgRasterProcessor(),
      createPdfPreviewProcessor({
        sizes: [{ name: "preview", width: 1024, height: 1024 }],
      }),
    ],
  },
});
```

`enabled: false` (default) means the routes and events still exist, but uploads don't trigger processors.

`createSvgRasterProcessor` requires `@filefn/processing` 0.4.3 or later.

## Bundled processors

| Function | What it produces | Notes |
| --- | --- | --- |
| `createThumbnailProcessor` | One artifact per size in `sizes` (`thumbnail-<name>`) | Uses the runtime's image library; `sharp` on Node, native primitives on Bun. |
| `createSvgRasterProcessor` | `thumbnail-small`, `thumbnail-medium`, `thumbnail-large`, and `render-full` | Accepts `image/svg+xml` and emits transparent PNGs. |
| `createPdfPreviewProcessor` | One raster artifact per size (`pdf-preview-<name>`) | Renders the first page. |
| `createCompressionProcessor` | A `gzip` or `deflate` artifact (`compressed-<algorithm>`) | For text-heavy files. |
| `createOCRProcessor` | `ocr-text` (and optionally `ocr-hocr`, `ocr-json`) | Pluggable provider via `OCRProcessorProvider`. Bundled `createTesseractJsOCRProvider` works in Node. |
| `createImageTransformProcessor` | Per-operation artifacts (resize, crop, rotate) | Composable pipeline within a single processor. |
| `createVideoProcessor` | `video-poster`, `video-transcoded-<resolution>`, `video-metadata` | Pluggable provider via `VideoProcessorProvider`. Bundled `createCommandVideoProvider` shells out to `ffmpeg`. |
| `createAudioProcessor` | `audio-waveform`, `audio-transcoded-<codec>`, `audio-metadata` | Pluggable provider via `AudioProcessorProvider`. Bundled `createCommandAudioProvider` shells out to `ffmpeg`. |

Each processor declares `supportedMimeTypes` — the kernel only invokes processors that match the upload's MIME.

The processing container also enables `svg-raster` whenever `FILEFN_PROCESSORS` includes `thumbnail`. SVG rendering fits the image inside each output size, preserving aspect ratio. It lowers the render density when needed to keep the decoded canvas within 4096 × 4096 pixels and fails if the canvas still exceeds that limit.

The SVG renderer uses in-memory input, ignores script and event handlers, and has no base URL for loading resources outside the file. In an image-specific upload policy, add `image/svg+xml` explicitly because `image/*` excludes SVG. A policy that includes `*/*` or omits `contentTypes` allows SVG. The original SVG remains an attachment download.

## Anatomy of a processor

```ts
interface Processor {
  name: string;
  supportedMimeTypes: string[];
  process(input: ProcessorInput, getData: () => Promise<Uint8Array>): Promise<ProcessorResult>;
}

interface ProcessorResult {
  success: boolean;
  artifacts: ProcessorOutputArtifact[];
  error?: string;
}
```

`supportedMimeTypes` entries match a version's declared type exactly, except the `*/*` wildcard, which matches every type, and `image/svg+xml`, which also matches it ignoring case and parameters, so an upload declared `IMAGE/SVG+XML` reaches an SVG processor. A processor matched that way receives the lowercase type without parameters; `createSvgRasterProcessor` ignores case and parameters itself.

`getData()` lazily loads the file bytes. Processors that only need metadata can skip the call.

A custom processor:

```ts
const watermarkProcessor: Processor = {
  name: "watermark",
  supportedMimeTypes: ["image/png", "image/jpeg"],
  async process(input, getData) {
    const data = await getData();
    const watermarked = await applyWatermark(data, input.fileName);
    return {
      success: true,
      artifacts: [
        {
          kind: "watermarked",
          mimeType: input.mimeType,
          data: watermarked,
          storageKey: input.storageKey + ".watermarked",
        },
      ],
    };
  },
};
```

Pass it via `processing.processors`. It runs alongside the bundled processors.

## Inline vs. queued execution

By default, processing runs **inline** in the same request that completes the upload. That's fine for fast processors (thumbnails, PDF previews, OCR-via-API). It's not fine for ffmpeg transcoding.

For queued execution, configure `processing.flowFn`:

```ts
import { createFlowFnProvider } from "@flowfn/server";

const flowFn = createFlowFnProvider({ /* ... */ });

const fileFn = createFileFn({
  database: db, storage,
  processing: {
    enabled: true,
    processors: [/* ... */],
    flowFn,
  },
});
```

When configured, `complete` enqueues a job on the `filefn.processing` queue (`PROCESSING_QUEUE_NAME`) instead of running processors inline. The consumer passes each job to `createProcessingJobHandler(fileFn)`, which runs the configured processors and records their artifacts through that FileFn instance, once per job idempotency key.

You can swap `@flowfn/server` for any provider whose `getQueue(name)` returns a queue that implements:

```ts
interface FlowFnQueue {
  name: string;
  add(job: unknown): Promise<{ jobId: string }>;
}
```

For Cloudflare Queues, `@filefn/processing/queues/cloudflare` provides `createCloudflareFlowFnProvider`.

## Backfilling existing versions

Versions stored before a processor could handle them, such as SVGs uploaded before `createSvgRasterProcessor` was enabled, have no artifacts until they are processed. `fileFn.services.processing.backfillMissingRenders()` processes them from your own server code; it has no HTTP route.

```ts
let after: string | undefined;
do {
  const page = await fileFn.services.processing.backfillMissingRenders({ limit: 100, after });
  console.log(page.triggered, page.skipped, page.failed);
  after = page.next ?? undefined;
} while (after);
```

It walks current file versions in `fileId` order whose type is one of `mimeTypes` (default `['image/svg+xml']`, matched ignoring case and parameters). It skips a version that already has a `render-full` artifact of an inline-safe raster type (the marker the SVG processor writes) or that no configured processor supports, counts one deleted during its run as skipped, and triggers processing for the rest. A type whose processors write no `render-full` artifact, such as `image/png` with the thumbnail processor, is processed again on every call. With a queue, `triggered` counts jobs enqueued: the consumer acknowledges a job whose idempotency key (the version and its processor names) already completed as a duplicate, so a processor that gains `render-full` without changing its name does not run again for versions it already processed. With a queue configured it enqueues a job with the usual idempotency key; without one it runs each version's processors to completion before moving on, so it never starts background work. `limit` (default 100, at most 1000) caps the versions handled per call; a call also stops after reading ten times that many files, so it can return fewer with a cursor. It returns `{ triggered, skipped, failed, next }`; pass `next` back as `after` until it is `null`.

The operation changes no file, version or original object, and is safe to stop and re-run: a version processed by an earlier run is skipped, and two runs over the same versions leave one set of artifacts. With processing disabled it returns zero counts. It throws if the database adapter returns rows at or before the cursor, rather than reporting an unfinished walk as done.

## Routes

| Route | Description |
| --- | --- |
| `GET /:fileId/artifacts` | List all artifacts for the current version. |
| `GET /:fileId/artifacts/:artifactId/download` | Resolve a download URL. |
| `GET /proxy/files/:fileId/artifacts/:artifactId/download` | Proxy-mode download. |
| `POST /:fileId/process` | Manually trigger processors (re-process / lazy mode). |

With a queue configured, `POST /:fileId/process` enqueues a job with the same idempotency key as the upload's job: the file version and its processor names. If every processor already finished for that key and the job's completion was recorded, the consumer acknowledges the job as a duplicate and emits no `processing.completed` or `processing.failed` after its `processing.started`. If recording the completion failed (FileFn only logs a warning), the re-triggered job emits `processing.completed` again and then records it. To re-run processors that already finished for a version, send `{ "force": true }`: it needs write access to the file, runs every processor that supports the version's type again, and replaces client-supplied artifacts of the kinds they emit. For the Cloudflare Queues consumer, see [Cloudflare Workers › Queued processing](https://filefn.com/docs/recipes/cloudflare-workers#queued-processing).

A trigger that a service wrapped around FileFn's passes on during the process route runs for the file FileFn handed out while the service's getters authorized that request (`files.getFile`, `files.canReadFile`, `files.canWriteFile` or the processing getters). A wrapper that rebuilds the trigger and sends it later on its own is not bound to the request: use `deferProcessing(service, input, ctx)` with FileFn's own processing service, called before the wrapper's own `triggerProcessing` returns. It returns a function that starts exactly that run once. The function starts nothing when its file has been replaced, and rejects with `FILEFN_PROCESSING_NOT_AUTHORIZED`. The function works only inside the same process and cannot be serialized or stored; for work that leaves the process, configure FileFn's own queue (`flowFn`).

```ts
import { deferProcessing } from '@filefn/server';

const service = {
  ...processing,
  async triggerProcessing(input, ctx) {
    const start = deferProcessing(processing, input, ctx);
    worker.push(start); // your own in-process worker calls start() later
    return { enqueued: false };
  },
};
```

## Events

```ts
fileFn.events.on("processing.started", (e) => /* upload finished, processors kicked off */);
fileFn.events.on("processing.completed", (e) => /* all processors finished, e.artifactsCreated */);
fileFn.events.on("processing.failed", (e) => /* something errored */);
```

A failure in one processor doesn't block others. Each processor's success/error is recorded in the artifact list (or absent, with the error in `processing.failed`).

## See also

- [Recipes › Custom processor](https://filefn.com/docs/recipes/custom-processor) — an end-to-end walkthrough.
- [Recipes › Virus scanning](https://filefn.com/docs/recipes/virus-scanning) — pair processing with ClamAV.
- [Render intents](https://filefn.com/docs/core-concepts/render-intents) — how artifacts feed render-intent resolution.
