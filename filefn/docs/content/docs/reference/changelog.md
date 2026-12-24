---
title: Changelog
description: Notable filefn releases and migration notes.
---

# Changelog

filefn follows semver. The `@filefn/server` version is the spine of these notes. Breaking changes are flagged.

## Unreleased

- **Breaking (`@filefn/server`, for processors):** a processor result is refused whole, before anything is stored, when an artifact's `storageKey` is absolute, contains a backslash, a control character or an empty, `.` or `..` segment, or is under `filefn/generated-artifacts/`. New generated artifacts are stored under `filefn/generated-artifacts/art_v2<id>-<kind><extension>`, where `<id>` also covers the file's tenant and owner and the processor instance, so two processors that emit the same kind no longer overwrite one object. Artifacts stored under earlier keys stay readable; processing their version again (with a queue configured, by a forced run) records the new key. The old object stays recorded and is not deleted, even when its file is. A standalone `runProcessing` for a version without a file row binds the key to the new `owner` option (`{ ownerId, tenantId }`) or, without it, to the signed-in caller and their tenant; with neither, or when the input's `tenantId` is not that caller's tenant, it reports an error and stores nothing. See [Artifacts](../core-concepts/artifacts).
- `@filefn/server` renders SVG images from their raster artifacts. For an `image/svg+xml` version, the `thumbnail`, `preview` and `full` render intents name its `thumbnail-small`/`thumbnail-medium`, `thumbnail-large`/`render-full` and `render-full`/`thumbnail-large` PNG artifacts when they exist. Before, `preview` looked only for `thumbnail-large` and `full` always returned the original, which is served as a download. Without artifacts the descriptors are unchanged. The `download` intent and every original download still serve the SVG as an `application/octet-stream` attachment. The SVG check ignores case and parameters. The new `fileFn.services.processing.backfillMissingRenders({ mimeTypes, limit, after })` triggers processing for current versions stored before they could be rendered, SVGs by default. It skips versions that already have a `render-full` artifact and pages with a cursor. It is safe to re-run and never changes or deletes originals. See [Processing › Backfilling existing versions](../features/processing#backfilling-existing-versions).
- Built-in TypeScript `GET /` lists tenant-public and shared files, the caller's files in their tenant, and readable granted files in bounded keyset pages. Guests see only public files in their tenant scope. File IDs sharing an `updatedAt` follow the database collation. Built-in pages can use the optional `listCursorKey` to safely resume after a rejected store match. With `getSchemaMap({ relatedPaging: true })` declared on an adapter that serves `findRelatedPage` (`@superfunctions/db` 0.4.3 or later; the memory adapter or Drizzle on PostgreSQL), the store selects the page in one bounded read, grants included, however many grants the caller holds; other adapters use portable reads. Schema version 2 adds two list indexes, and `relatedPaging` declares the relation from `filePermissions.fileId` to `files.fileId` and adds two grant indexes, and you create a files list index by hand (see the visibility page). Run `superfunctions generate-migration filefn` and apply the migration.
- FileFn server 0.8.0 requires the [schema version 2 upgrade](./schema) before serving traffic. Concurrent keyed inits share one session, and retries see `409 FILEFN_UPLOAD_COMPLETION_IN_PROGRESS` while admission is undecided. Marked inits verify the authenticated replay scope before allocation, and replays report the stored session state and version when available.
- **Breaking (`@filefn/server` 0.7.6, for processors and `importObject` callers):** a processor result is now refused when it emits SVG, HTML or any non-inline image type for `thumbnail-small`, `thumbnail-medium`, `thumbnail-large` or `render-full`, repeats a kind, emits a kind over 64 characters or an invalid `mimeType`; and `importObject` refuses a new import of a key under `filefn/generated-artifacts/` (a retry of an earlier import still resolves). `@filefn/server` 0.7.6 stores every artifact a processor generates under a key of its own, `filefn/generated-artifacts/<id>-<kind>.<extension>` (`<id>` is an opaque ID derived from the namespace, file, version and kind), unique to the namespace, file, version and kind. Before, it used the processor's key, which the bundled processors derive from the source key alone: deduplicated versions shared artifact objects, a long source key could produce a key too long to store, and a key could name an object imported earlier, which processing overwrote. `importObject` now refuses a key in that prefix. An artifact row written before this change keeps its key until the version is processed again, which records the new key and leaves the old object for cleanup. Processing also refuses a result whose artifact kind is over 64 characters, that repeats a kind, whose `mimeType` is not a valid MIME type declaration, or whose `thumbnail-small`, `thumbnail-medium`, `thumbnail-large` or `render-full` artifact is not an image type FileFn serves inline (PNG, JPEG, WebP, GIF, AVIF or BMP, case, parameters and aliases such as `image/jpg` aside), so SVG or HTML is never stored as an image. Types are stored as declared. A `supportedMimeTypes` entry of `image/svg+xml` now also matches a version declared with other case or parameters; other entries still match exactly.
- `@filefn/processing` 0.4.3 adds `createSvgRasterProcessor`. It produces three PNG thumbnails and a `render-full` PNG from SVG uploads. The processing container enables it alongside `thumbnail`. The original SVG remains an attachment download.
- **Breaking (Python `filefn` 0.3.0):** the Python package needs Python 3.11 or later and Pillow 13.0.0 or later, the first Pillow release without known image decoder advisories. Python processing refuses a source over `max_file_bytes` (50 MiB by default) while reading it, an image over 100,000,000 pixels from its header, and a PDF over `PdfPreviewConfig.maxPages` (100 by default), or one whose page count needs more work than the bounded preflight allows, before rasterizing it. An encrypted PDF reaches that opener only when FileFn has checked that it uses the `/Standard` security handler with supported crypt filters for both its streams and its strings and opens with an empty user password (revisions 2 to 5 with the standard library; revision 6, AES-256, only with the optional `filefn[pdf]` extra, which installs `cryptography` and also checks a revision 5 or 6 file's `/Perms`). Every other encrypted PDF gets a placeholder preview and is never opened. The opener's own work to count such a PDF's pages is bounded by the opener, not by FileFn; the source size cap, the page ceiling before any page loads and the pixel ceiling still apply. A job's artifacts are held in memory until every processor has run; together their data may hold at most `max_artifact_bytes` (alias `maxArtifactBytes`, 200 MiB by default), and a job over it is refused the same way. A refusal reports `FILEFN_PROCESSING_INPUT_TOO_LARGE`, stores no artifact from any processor of the job, and is terminal: `run_processing` lists it under `rejections` with `retryable` false and emits `processing.failed`. Artifact `metadata` a processor returns must now be plain JSON (a `dict` with string keys, `list` or `tuple`, `str`, `int`, finite `float`, `bool` or `None`), nested at most 32 levels, with at most 10,000 values, 1,048,576 characters and `int`s of at most 4,300 digits; before, it was stored as given. Other metadata, such as a `datetime`, `Decimal`, `set` or `bytes` value, fails that processor alone: it is listed under `errors` and none of its artifacts is stored. Like any other processor failure it leaves the job retryable only when nothing refused the input: a refusal by any processor or by the source read still makes the job terminal. Convert such values in the processor (for example a `datetime` to an ISO 8601 string).
- Upload init and complete that cannot verify a stored size return `500 FILEFN_STORAGE_STAT_UNAVAILABLE` with the message `Upload size cannot be verified`. A complete whose proxy parts are missing returns `409 FILEFN_UPLOAD_INCOMPLETE` with the message `Upload incomplete`. Neither response names the storage adapter or the upload session.
- A metric sink passed directly in the `observability` configuration receives upload failures (`filefn.upload` / `failure`, with `labels.reason` of `size_unverified`, `parts_missing`, or `size_mismatch`), quota denials (`filefn.quota` / `denied`), and processing duration (`filefn.processing` / `complete`, with `durationMs`). Those labels are a closed set: no file id, session id, error text, or usage figure.
- A processing service built on its own with `createProcessingService` never serves an artifact whose parent file row is missing. `getArtifactDownloadUrl` answers `404 FILEFN_NOT_FOUND` (`Artifact not found`) for it with or without a `readChecker`; before, a service without a `readChecker` signed a URL for it. An artifact whose file row exists is served as before. `createFileFn` always configured a `readChecker`, so it already behaved this way. Standalone hosts that create artifact rows without a `files` row must create the file row first.

## 0.9.0

- **Breaking (hosts that pass an `authorizer`):** `createFileFn` and `createFileService` need a `listCursorKey` of at least 32 bytes when you pass an `authorizer`, and throw without one. Hosts on the built-in rules need no change. With an `authorizer`, `GET /` asks it about at most `listScanLimit` files per request (default 500), so a page can be short or empty and still have a `nextCursor`: keep following it until it is absent. Every cursor of that list is sealed. Files with the same `updatedAt` now sort as in the built-in list, by file ID in the database's collation. Cursors from earlier versions still resume when their file exists and the caller can read it, and a tuple cursor only if that file has not been updated since; otherwise the list starts over. A cursor taken between two files with the same `updatedAt` can skip or repeat files with that `updatedAt`, so start the list again after upgrading if that matters. See [Listing with your own authorizer](../core-concepts/visibility#listing-with-your-own-authorizer).
- **Breaking (`importObject` callers):** `@filefn/server` refuses a new import of a key that contains a FileFn version ID (`ver_` followed by 20 Crockford base32 characters, in any letter case), or that ends like a stitched proxy upload object (`.c` followed by 12 hexadecimal characters, in any letter case, with or without a version ID), with `400 FILEFN_INVALID_REQUEST`. Such a key belongs to an upload, and before, an import that ran while cleanup was deleting the object could succeed and then lose its bytes. An import the same owner and tenant already registered still returns its file or resumes, unless its file was deleted. Copy an object that another FileFn installation wrote to a new key before importing it. Other keys import as before, including other upload keys whose version ID has the earlier format.
- `@filefn/server` keeps a stitched proxy upload object (`<key>.c<nonce>`) that a published file version or artifact uses. Before, the expiry sweep, a refusal, an abort, or a failed or later completion of the upload deleted it, even when an import made by an earlier version was reading it. The import then owns the object, and the upload session is removed as usual. Unused stitched objects are deleted as before, and one that a completed proxy upload could not delete is now retried by the expiry sweep.
- `@filefn/server` upload cleanup keeps an upload's object, and the upload rows that record it, while an import an earlier version registered for that object is unfinished (its file exists, but the version does not yet). Before, cleanup deleted the object under the import. Once the import publishes, the object stays and the next expiry sweep removes those rows. Once the import's file is deleted, the sweep removes both. The rows are the session of an unfinished upload and the part rows of a completed one, whose session stays as before.
- The `@filefn/server` expiry sweep deletes nothing of an upload session whose storage target it cannot confirm, and keeps its record for the next sweep: the session's policy is missing or changed target while the sweep ran, or another policy moved onto or off that target meanwhile. It logs one warning per kept session with its ID and policy name. Before, it deleted a proxy upload's objects in the default target when the policy was missing and removed the session, so the real bytes had no record. An unfinished session it keeps is still ended as aborted (except one an earlier FileFn left partly published without its version row, which waits for its policy), an expired publication is still finished, and part rows a completed multipart upload left still go.
- `@filefn/server` orders upload replays and part signing against a concurrent file delete, abort, expiry or completion of the same session. A keyed `upload/init` replay reads the session again after its version and file reads: when a file delete marked the session, the HTTP replay gets `409 FILEFN_UPLOAD_ALREADY_COMPLETED` (marked or not; clients replay it later under the same key), so no published client reads back a version whose delete already won, and `fileFn.createUploadSession` reports `versionConfirmed: false`. `versionConfirmed` left out still means unknown. `signPart` reads the session again after storage signs the URL and discards it with the error a later request would get (`FILEFN_UPLOAD_ABORTED`, `FILEFN_UPLOAD_EXPIRED`, `FILEFN_UPLOAD_COMPLETION_IN_PROGRESS` or `FILEFN_UPLOAD_ALREADY_COMPLETED`); a discarded URL is not revoked at storage and expires after `signedUrlTtlSeconds`. A session an earlier FileFn left partly published now has its completion decided before its expiry too: init replay and the status read report `in_progress` with `completionStarted: true`, and `signPart` refuses it with `FILEFN_UPLOAD_COMPLETION_IN_PROGRESS`, also while that check is inconclusive. A pre-0.5 client that sends its key only in the body and replays a session that completed or whose completion started gets that session back with `totalParts: 0`, so it signs no part and its completion call returns the one publication; before, it got a fresh session that published a second file or version. A completed session that recorded no version of its own gets `409 FILEFN_UPLOAD_ALREADY_COMPLETED` instead, so it never resolves to a later upload's version. `@filefn/client` treats `versionConfirmed: false` as a won delete: it reads no version back and keeps the upload provisional under its key. A failed read while checking for an earlier publication now fails the request (retryable) instead of being reported as a decided completion.
- The `@filefn/server` expiry sweep keeps an upload session until storage confirms its cleanup. A multipart upload whose abort fails stays recorded for the next sweep, including the unkeyed row a keyed init that lost admission keeps when its own abort fails, until an abort succeeds or the session's storage target answers `NoSuchUpload` for that upload; without the session's policy, which names that target, the sweep neither aborts the upload nor deletes the session's own object, and keeps the record. An unfinished session the sweep keeps is ended as aborted, so a stale completion claim does not hold up deleting its file; a refused one stays refused. Deleting a file likewise aborts nothing for a session without its policy. Before, the sweep dropped the row after one failed abort and the upload was left behind. The sweep also deletes the object a failed or stalled multipart completion finalized but never published, after ending the session as aborted with a write conditional on the status and claim it read; a session another completion claimed meanwhile keeps its row and object. A failed delete keeps the session unless storage names that object missing (`NoSuchKey`, `STORAGE_NOT_FOUND` or `ENOENT`): an HTTP 404 without one, such as the AWS SDK's `NotFound` for an empty or HTML response, is retried. Deleting a file keeps an open multipart session whose abort storage has not confirmed, or whose own object a failed completion may have finalized, as an aborted row detached from the file, for the sweep to finish. An owner abort whose multipart abort succeeds clears the session's upload ID, so later sweeps do not abort it again.

## 0.8.4

- **Breaking (`@filefn/server`, reverts part of 0.8.3):** `@filefn/server` matches only the exact `contentTypes` pattern `image/svg+xml` against the media-type essence of a well-formed declared type; a malformed declaration still needs the whole declared type to match. In 0.8.3 every exact pattern without parameters matched the essence of a well-formed declaration, so a policy listing `application/pdf`, `text/plain` or `text/markdown` also accepted those types with a `charset` parameter, which render and processing do not treat as PDF or text (no preview or text extraction). Every other exact pattern again needs the whole declared type to match (ignoring case), as in 0.8.2: an upload 0.8.3 accepted, such as `application/pdf; charset=utf-8` under a policy listing `application/pdf`, is rejected again with `FILEFN_POLICY_CONTENT_TYPE_NOT_ALLOWED`; list the parameterized type explicitly to keep accepting it. `image/svg+xml; charset=utf-8` is still accepted by a policy listing `image/svg+xml`, wildcards are unchanged, and `image/*` still does not admit SVG.

## 0.8.3

- `@filefn/server` matches an exact `contentTypes` pattern against the declared type's media-type essence, ignoring its parameters, so a policy that allows `image/svg+xml` accepts an upload declared `image/svg+xml; charset=utf-8`. Before, an exact pattern had to equal the whole declared type, parameters included. The declared type is stored unchanged. A pattern that names parameters, or a malformed declaration, still needs the whole declared type to match (ignoring case), wildcards are unchanged, and `image/*` still does not admit SVG.

## 0.7.5

- Completing an upload returns its `uploadSessionId` with `fileId` and `versionId`. After a lost response, a retry returns the version recorded for that session, even if the file has since been replaced. A legacy session without a recorded completion version still returns the file's current version and omits `uploadSessionId`.

## 0.7.0 — security

An unauthenticated caller is the principal `anonymous` and owns nothing. A public upload stays readable and listable by anyone. A private one needs a grant made to `anonymous`. That caller cannot replace or delete the upload, and cannot create, list, or revoke share links or grants. Existing share links and grants on anonymous uploads keep working. Signed-in owners can manage grants for their own files over HTTP. Creating a share link requires a signed-in user with `canShare` on the file. To clean up legacy access on files owned by `anonymous`, set `revokedAt` on unwanted `fileShares` rows for those files and delete unwanted `filePermissions` rows for those files. Never return the principal id `anonymous` from `resolveSession`.

The same release also sanitizes storage keys, checks the stored upload size, tightens artifact keys and download headers, and scopes idempotency to the caller. Init validation, roles, rate limits, owner quota, and log hygiene land here, including the same key, init, and size checks in the Python client.

Packages in this release: `@filefn/server` 0.7.0, `@filefn/processing` 0.4.0, `@filefn/processing-container` 0.2.0, `@filefn/client` 0.4.0, `@filefn/admin` 0.1.1, `@superfunctions/storage-local` 0.3.0, and Python `filefn` 0.2.0.

## 0.6.1

- A completion fences itself against an abort or a duplicate complete of the same session.

## 0.6.0

- Import an object that already exists in storage.
- Processing can run in a container.

## 0.5.0

- A client can supply processing artifacts for a version.

## 0.4.2

- A client can choose the file id at init.
- The client migrates a pending upload onto that id.

## 0.4.1

- Storage keys are per upload session.

## 0.4.0

- Processing runs from a queue, including Cloudflare Queues.

## 0.3.1

- Workers type definitions aligned with the Workers runtime.

## 0.3.0

- Mount FileFn on Workers with a base path, deferred work, and cryptographic ids.
- Client transport for that runtime.

## 0.2.1

- Patch release on the 0.2 runtime.

## 0.2.0

- Runtime stores and observability.

## 0.1.1

- Patch release on the initial server.

## 0.1.0

- Initial server: multipart upload, policies, storage adapters, and the first clients.

## See also

- [GitHub releases](https://github.com/21nCo/superfunctions/releases) — full release notes.
