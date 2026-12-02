---
title: Changelog
description: Notable filefn releases and migration notes.
---

# Changelog

filefn follows semver. The `@filefn/server` version is the spine of these notes. Breaking changes are flagged.

## Unreleased

- `GET /` (list files) on the TypeScript server does bounded work per request. With the built-in read rules the database query selects the caller's listable files one page at a time instead of reading every file row. It lists public (and, with a tenant, shared) files of the caller's tenant, the caller's own files in their tenant, and files named by their read grants. **Behaviour change:** a public file of another tenant, or a caller's own file in another tenant, is no longer listed (it stays readable by ID); a guest (no principal, or `anonymous`) lists only public files of its tenant, or without a tenant when it has none, and no shared or granted files. With a custom `authorizer`, a request asks it about at most `listScanLimit` files (new option, default 500) and may return a short page with a `nextCursor`; keep paging until `nextCursor` is absent. Looking up a legacy file-ID cursor counts as one of those files. **Breaking (`@filefn/server` and `filefn` 0.8.0):** a custom `authorizer` (including `createDefaultAuthorizer` passed as `authorizer`) now requires the new `listCursorKey` option, a secret of at least 32 bytes, and `createFileFn` throws without it. To upgrade, set `listCursorKey` to a secret of at least 32 bytes, the same on every instance, before moving to 0.8.0. A cursor that ends on a file the caller can't read carries that file's position sealed with AES-256-GCM for the caller (it starts with `lc1.`), so it reveals nothing about the file. Files sharing one `updatedAt` are now ordered by file ID as the database sorts that column (code-unit order on SQLite, D1 and Postgres `C`, so `file_B` before `file_a`) instead of `localeCompare`; generated lowercase IDs keep their order. `getSchema()` moves to schema version 2 and adds three `files` indexes for the list reads; run `superfunctions generate` and apply the migration to add them. The cursor format is unchanged and older cursors still work. `importObject` now refuses a `createdAt` outside `0000-01-01T00:00:00.000Z`..`9999-12-31T23:59:59.999Z` with `FILEFN_INVALID_REQUEST` (field `createdAt`), because lists order by the `updatedAt` text and only four-digit years sort chronologically; a file imported earlier with such a `createdAt` keeps its stored `updatedAt` and lists out of chronological order. Importing it again with the same `createdAt` is now refused like a new import, because `createdAt` is checked before the existing file is looked up; there is no in-place fix, and deleting the file first would also delete its stored object, the only copy. To fix its order without losing the bytes, copy the object to a new storage key with your storage provider's tools, import the copy with a `createdAt` in range (a new file with its own file ID and no grants), and only then delete the old file. When files share one `updatedAt`, FileFn reads them back in the database's order, in the same read that shows they are all still there, before choosing which lists first. It lists a file through a grant only once a grant read after that file's row confirms the grant. The sealed cursor uses `node:crypto`'s Web Crypto on Node 18, where there is no global `crypto`. `@filefn/server` and `filefn` 0.8.0.
- **Breaking (Python `filefn` 0.3.0):** the Python package needs Python 3.11 or later and Pillow 13.0.0 or later, the first Pillow release without known image decoder advisories. Python processing refuses a source over `max_file_bytes` (50 MiB by default) while reading it, an image over 100,000,000 pixels from its header, and a PDF over `PdfPreviewConfig.maxPages` (100 by default), or one whose page count needs more work than the bounded preflight allows, before rasterizing it. An encrypted PDF reaches that opener only when FileFn has checked that it uses the `/Standard` security handler with supported crypt filters for both its streams and its strings and opens with an empty user password (revisions 2 to 5 with the standard library; revision 6, AES-256, only with the optional `filefn[pdf]` extra, which installs `cryptography` and also checks a revision 5 or 6 file's `/Perms`). Every other encrypted PDF gets a placeholder preview and is never opened. The opener's own work to count such a PDF's pages is bounded by the opener, not by FileFn; the source size cap, the page ceiling before any page loads and the pixel ceiling still apply. A job's artifacts are held in memory until every processor has run; together their data may hold at most `max_artifact_bytes` (alias `maxArtifactBytes`, 200 MiB by default), and a job over it is refused the same way. A refusal reports `FILEFN_PROCESSING_INPUT_TOO_LARGE`, stores no artifact from any processor of the job, and is terminal: `run_processing` lists it under `rejections` with `retryable` false and emits `processing.failed`. Artifact `metadata` a processor returns must now be plain JSON (a `dict` with string keys, `list` or `tuple`, `str`, `int`, finite `float`, `bool` or `None`), nested at most 32 levels, with at most 10,000 values, 1,048,576 characters and `int`s of at most 4,300 digits; before, it was stored as given. Other metadata, such as a `datetime`, `Decimal`, `set` or `bytes` value, fails that processor alone: it is listed under `errors` and none of its artifacts is stored. Like any other processor failure it leaves the job retryable only when nothing refused the input: a refusal by any processor or by the source read still makes the job terminal. Convert such values in the processor (for example a `datetime` to an ISO 8601 string).
- Upload init and complete that cannot verify a stored size return `500 FILEFN_STORAGE_STAT_UNAVAILABLE` with the message `Upload size cannot be verified`. A complete whose proxy parts are missing returns `409 FILEFN_UPLOAD_INCOMPLETE` with the message `Upload incomplete`. Neither response names the storage adapter or the upload session.
- A metric sink passed directly in the `observability` configuration receives upload failures (`filefn.upload` / `failure`, with `labels.reason` of `size_unverified`, `parts_missing`, or `size_mismatch`), quota denials (`filefn.quota` / `denied`), and processing duration (`filefn.processing` / `complete`, with `durationMs`). Those labels are a closed set: no file id, session id, error text, or usage figure.
- A processing service built on its own with `createProcessingService` never serves an artifact whose parent file row is missing. `getArtifactDownloadUrl` answers `404 FILEFN_NOT_FOUND` (`Artifact not found`) for it with or without a `readChecker`; before, a service without a `readChecker` signed a URL for it. An artifact whose file row exists is served as before. `createFileFn` always configured a `readChecker`, so it already behaved this way. Standalone hosts that create artifact rows without a `files` row must create the file row first.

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
