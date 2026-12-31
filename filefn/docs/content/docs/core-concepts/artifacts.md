---
title: Artifacts
description: How filefn models processing output — thumbnails, PDF previews, OCR text, transcoded video, audio waveforms — as first-class file rows.
---

# Artifacts

Whenever a [Processor](https://filefn.com/docs/features/processing) produces output, the kernel writes a `fileArtifacts` row. Artifacts are first-class:

- They have stable IDs (`art_…`).
- They're addressable by `(fileId, kind)` and downloadable via `/:fileId/artifacts/:artifactId/download`.
- They participate in [render intents](https://filefn.com/docs/core-concepts/render-intents) — the resolver picks the right artifact for the requested intent.
- They can land in a different storage target than the original (`policy.artifactStorageTarget`).

## Shape

```ts
interface FileArtifactRecord {
  artifactId: string;
  fileId: string;
  versionId: string;
  kind: string;          // "thumbnail-256" | "thumbnail-1024" | "pdf-preview" | "ocr-text" | "video-poster" | …
  storageKey: string;
  mimeType: string;
  size?: number;
  metadata?: Record<string, unknown>;
  createdAt: string;
}
```

A processor's `storageKey` is only a suggestion. FileFn stores each generated artifact under a key of its own, `filefn/generated-artifacts/<id>-<kind><extension>`, where `<kind>` has any character other than letters, digits, `_` and `-` replaced by `_`, `<extension>` is the processor key's final extension when it is a dot and up to 10 letters or digits (otherwise omitted), and `<id>` is `art_v2` and 32 characters derived from the namespace, the file's tenant and owner, the file, its version, the processor's name and position among the processors with that name, the kind, and the source version's generation mark when it has one (the ID is separate from the row's `artifactId`). A standalone `createProcessingService` host that keeps no FileFn file rows passes the owner to `runProcessing` as `{ owner: { ownerId, tenantId } }`. Without it the signed-in caller counts as the owner, in the caller's own tenant, so a worker that processes files of several owners or tenants must pass it. With no owner and no signed-in caller, or when the input's `tenantId` is not that caller's tenant, the artifacts are refused before anything is stored. For a file FileFn itself stores, the owner is always the one on its row, never the caller, and the run keeps the marks of the file and version it was authorized for. Re-importing a deleted object can reuse the file and version IDs but gives them a new mark. A late artifact row from the old run is invisible because its mark differs from the authorized version's mark. Client artifact uploads also use the mark of the version they were authorized to write. Without a queue such a run deletes no object: one it had already uploaded stays recorded, as described below. Processing the same version again gives the same key as long as the processor, the kind and the extension of the processor's key stay the same. An artifact under an earlier key (20 characters after `art_`) remains readable if its row and source version both have no mark. To store it under a new key, process the version again; with a queue configured, that takes a forced run (see [Processing](https://filefn.com/docs/features/processing#routes)), because an unforced job for a version already processed is a duplicate. FileFn keeps a generated object that its row no longer names (one under an earlier key, the first of two that processors emitted for the same kind, or a new one whose row could not be written): it stays recorded and is not served, but it is not deleted, even when its version or file is deleted. Versions that share a source object (deduplicated uploads) therefore never share an artifact object, a long source key cannot push the key past a storage limit, and `importObject` refuses a new import of a key in that prefix (repeated separators, backslashes and case included) so an imported object is never overwritten; a retry of an import made earlier still resolves. The extension is the one the processor's key ends with. The processor's key is still checked before anything is written: a result is refused whole when a key is absolute, contains a backslash, a control character or an empty, `.` or `..` segment, or is under `filefn/generated-artifacts/`. A key built on the key of an imported source that already breaks one of these rules is checked only from where it leaves the source's key; the character there must not be a letter or digit. When that source has no file name before its extension (`/.png`), a key built without the extension must add `-<label>.<extension>`, as the bundled processors do.

`kind` is whatever the processor declares, up to 64 characters, except the three kinds FileFn reserves for its own records (`filefn.processing-run`, `filefn.displaced-object` and `filefn.upload-intent`); a result with one is refused. A result may hold one artifact per kind. The image kinds (`thumbnail-small`, `thumbnail-medium`, `thumbnail-large`, `render-full`) must be an image type FileFn serves inline (PNG, JPEG, WebP, GIF, AVIF or BMP; case, parameters and aliases such as `image/jpg` aside), so SVG or HTML is never stored as an image; a result with any other type for them is refused whole. Every artifact's `mimeType` must be a valid MIME type declaration, as an upload's is, and FileFn stores it as declared. Bundled processors use a stable taxonomy:

| Processor | Kinds emitted |
| --- | --- |
| `createThumbnailProcessor` | `thumbnail-<name>` (one per `sizes[].name`) |
| `createSvgRasterProcessor` | `thumbnail-small` (150 px), `thumbnail-medium` (300 px), `thumbnail-large` (600 px), `render-full` (2048 px) |
| `createPdfPreviewProcessor` | `pdf-preview-<name>` |
| `createOCRProcessor` | `ocr-text`, `ocr-hocr`, `ocr-json` |
| `createImageTransformProcessor` | `image-transform-<suffix>` |
| `createVideoProcessor` | `video-poster`, `video-transcoded-<resolution>`, `video-metadata` |
| `createAudioProcessor` | `audio-waveform`, `audio-transcoded-<codec>`, `audio-metadata` |
| `createCompressionProcessor` | `compressed-<algorithm>` |

Custom processors can declare any string as long as it's stable.

The SVG artifact sizes are maximum long edges. Each artifact is a PNG that preserves transparency and records its actual pixel `width` and `height`, `format: "png"`, and `sourceFormat: "svg"` in metadata.

## Lifecycle

```mermaid
sequenceDiagram
  participant U as Upload session
  participant F as filefn
  participant P as Processor

  U->>F: POST /upload/:id/complete
  F->>F: Write fileVersions row
  F->>F: Emit file:uploaded
  F->>F: Emit processing.started
  F->>P: Run all matching processors in parallel
  P-->>F: ProcessorResult { artifacts: [...] }
  F->>F: Write fileArtifacts rows
  F->>F: Emit processing.completed
```

Processing happens after the upload closes. Errors are isolated:

- A processor that throws contributes a `processing.failed` event with `error: "<message>"`.
- Other processors continue.
- The original file remains intact.
- The next call to `POST /:fileId/process` retries the failed processors.

## Manual triggering

```ts
fetch(`/filefn/${fileId}/process`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    storageKey: existing.storageKey,
    mimeType: existing.mimeType,
    size: existing.size,
    fileName: existing.name,
    processors: ["thumbnail", "pdf-preview"], // optional whitelist
  }),
});
```

Useful when:

- you've added a new processor after content was already uploaded
- you want to re-run after a transient failure
- you want to generate processing artifacts on demand (lazy mode)

## Render-intent integration

`GET /:fileId/render?intent=thumbnail` looks up `fileArtifacts` filtered by `kind` matching the intent's preferred kinds. If no artifact exists yet, the resolver returns `state: "processing"` plus a placeholder. The client polls `/:fileId/artifacts` (or re-renders) to discover when the artifact lands.

An SVG version renders only from its raster artifacts, never from the original: `thumbnail` uses `thumbnail-small`, then `thumbnail-medium`; `preview` uses `thumbnail-large`, then `render-full`; and `full` uses `render-full`, then `thumbnail-large`. Only an inline-safe raster artifact (PNG, JPEG, WebP, GIF, AVIF or BMP) qualifies, whether a processor or the client supplied it. Without one, `thumbnail` and `preview` return the `unsupported` placeholder and `full` returns the original descriptor. `download` always names the original, which is served as an `application/octet-stream` attachment. SVGs stored before processing could render them get their artifacts from [`backfillMissingRenders`](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/features/processing.md#backfilling-existing-versions).

## Off-pipeline workflows

If you want processing in a separate worker (recommended for heavy CPU work):

1. Configure `processing.flowFn` with a queue provider.
2. The kernel enqueues a job per upload instead of running processors inline.
3. The queue consumer passes each job to `createProcessingJobHandler(fileFn)`, which runs the processors, records their artifacts and emits `processing.completed`.

See [Features › Processing](https://filefn.com/docs/features/processing) for the pattern.

## Cleanup

Deleting a file deletes its versions and its artifacts. The kernel does not currently support TTL'd artifacts (e.g. "delete thumbnails after 30 days") — for that, drive lifecycle through the storage adapter (S3 lifecycle rules, GCS object lifecycle, etc.).
