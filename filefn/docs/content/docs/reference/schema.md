---
title: Schema
description: Every filefn DB table — columns, types, indexes — and how to migrate them.
---

# Schema

filefn ships seven tables, all prefixed with `namespace` (default `filefn`).

## `filefn_upload_sessions`

| Column | Type | Notes |
| --- | --- | --- |
| `uploadSessionId` | string (PK) | |
| `status` | string | `"pending" | "in_progress" | "completing" | "publishing" | "completed" | "aborted" | "refused"`. `completing` is held by one completion call; `publishing` has a recorded publication that any completion call finishes; `refused` is a completion refused for permission (one refused after its move to `publishing` keeps its row for good, the expiry sweep's record of rows a late completion call may still write). The status route reports `completing` and `publishing` as `in_progress` and `refused` as `aborted`. |
| `policy` | string | |
| `fileId` | string? | Set on completion. |
| `fileName` | string | |
| `mimeType` | string | |
| `size` | number | Declared total size. |
| `uploadMode` | string | `"multipart-signed-url" | "multipart-proxy"` |
| `chunkSizeBytes` | number | |
| `totalParts` | number | |
| `storageKey` | string | Computed from policy. |
| `storageUploadId` | string? | Adapter-specific multipart id. |
| `ownerId` | string | Or anonymous principal id. |
| `tenantId` | string? | |
| `idempotencyKey` | string? (max 255) | The client's key hashed with its owner and tenant (`idem_<sha256>`); unique. |
| `idempotencyPayloadHash` | string? | |
| `admission` | string? | `"pending"` while a keyed init has not admitted its session, otherwise null. Added in `@filefn/server` 0.8.0 (schema version 2); its name is lowercase so the CLI's unquoted `ADD COLUMN` matches on PostgreSQL. Add this nullable column to existing tables before the first 0.8 instance takes keyed inits. |
| `completionClaim` | string? | `<ISO time> <random>` (with ` retake` appended once the session was claimed before, then the comma-separated nonces of earlier retakes whose objects may remain): the claim of the completion call holding the session (`completing`) or that moved it to `publishing`, or of the last call that stitched an object and released it. A `publishing` session's claim carries its publication revision after the time (`<ISO time>/<revision> ...`), renewed with every rewrite of the publication. `file-deleted` on a completed session whose file was deleted: kept for good, the expiry sweep's record of the publication whose late rows it removes. Added in `@filefn/server` 0.6.1; add this nullable column to existing tables. |
| `completionPublication` | json? | Set with the move to `publishing`: `{ versionId, storageKey, checksumSha256Base64, baseVersionId, unusedKeys }`, what the completion publishes (`baseVersionId` is the file version it replaces, `null` for a new file), plus `finishedBy` (the call that completed it) and `fileDeleted` and `fileDeletedAt` (set by a file delete). Added in `@filefn/server` 0.6.1; add this nullable column to existing tables. |
| `expiresAt` | string | ISO. |
| `createdAt` | string | ISO. |

Indexes:

- PK on `uploadSessionId`.
- Unique `<namespace>_sessions_idem_idx` on `idempotencyKey` (many null keys allowed); the column is also declared unique, which Prisma emits as `@unique`.
- `(expiresAt)` for sweepers.

Before migrating an existing table to schema version 2, make sure no two sessions share an `idempotencyKey`. A store whose schema lacked the unique index (for example, a Prisma schema generated before 0.8.0) may have duplicates, and then creating the index fails. Keep one session per key and clear the key on the others. Keep the one furthest along: completed, then publishing or completing, then in progress, then pending, then ended (expired, aborted or refused); among equals, the oldest. A retry then never replaces an upload that can still publish. A key with more than one completed, publishing or completing session has already published twice or may still do so: reconcile it by hand before you run the statement. The others stay usable by session ID, and a replay of the key gets the kept session. For PostgreSQL with the default namespace:

```sql
UPDATE filefn_upload_sessions AS s
SET "idempotencyKey" = NULL, "idempotencyPayloadHash" = NULL
WHERE s."idempotencyKey" IS NOT NULL AND EXISTS (
  SELECT 1 FROM filefn_upload_sessions AS o
  WHERE o."idempotencyKey" = s."idempotencyKey" AND o."uploadSessionId" <> s."uploadSessionId"
    AND (
      CASE o.status WHEN 'completed' THEN 0 WHEN 'publishing' THEN 1 WHEN 'completing' THEN 1 WHEN 'in_progress' THEN 2 WHEN 'pending' THEN 3 ELSE 4 END,
      o."createdAt", o."uploadSessionId"
    ) < (
      CASE s.status WHEN 'completed' THEN 0 WHEN 'publishing' THEN 1 WHEN 'completing' THEN 1 WHEN 'in_progress' THEN 2 WHEN 'pending' THEN 3 ELSE 4 END,
      s."createdAt", s."uploadSessionId"
    )
);
```

On MySQL or SQLite, run the same statement with that dialect's identifier quoting (MySQL also needs the subquery wrapped in a derived table).

## `filefn_upload_parts`

| Column | Type | Notes |
| --- | --- | --- |
| `uploadSessionId` | string | |
| `partNumber` | number | |
| `etag` | string | |
| `size` | number | |
| `checksumSha256Base64` | string? | |

Index: `UNIQUE (uploadSessionId, partNumber)`.

## `filefn_files`

| Column | Type | Notes |
| --- | --- | --- |
| `fileId` | string (PK) | |
| `currentVersionId` | string | |
| `originVersionId` | string? | The version an upload created the file with; never changed afterwards. Added in `@filefn/server` 0.6.1; add this nullable column to existing tables. |
| `ownerId` | string | |
| `tenantId` | string? | |
| `visibility` | string | `"public" | "private" | "shared"` |
| `policy` | string | |
| `mimeType` | string | |
| `size` | number | |
| `name` | string | |
| `metadata` | json? | App-defined. |
| `createdAt` | string | |
| `updatedAt` | string | |

Indexes: `(ownerId)`, `(tenantId)`.

## `filefn_file_versions`

| Column | Type | Notes |
| --- | --- | --- |
| `versionId` | string (PK) | |
| `fileId` | string | |
| `storageKey` | string | |
| `mimeType` | string | |
| `size` | number | |
| `checksumSha256Base64` | string? | Required for dedup. |
| `tenantId` | string? | |
| `createdAt` | string | |

Indexes: `(fileId)`, `(checksumSha256Base64, tenantId)` for dedup lookups.

## `filefn_file_artifacts`

| Column | Type | Notes |
| --- | --- | --- |
| `artifactId` | string (PK) | |
| `fileId` | string | |
| `versionId` | string | |
| `kind` | string | e.g. `"thumbnail-thumb"`. |
| `storageKey` | string | |
| `mimeType` | string | |
| `size` | number? | |
| `metadata` | json? | `metadata.processing` is reserved; see below. |
| `createdAt` | string | |

Indexes: `(fileId)`, `(versionId)`.

Processing writes two things here:

- Each artifact's `metadata.processing` holds `{ processor, durationMs, idempotencyKey, storageTarget }`, for inline and queued processing alike. `storageTarget` is the target the object was written to; cleanup of a deleted version uses it once the file row is gone. FileFn overwrites a processor's own `processing` metadata key.
- Queued processing (`createProcessingJobHandler`) also writes one row of kind `filefn.processing-run` (`PROCESSING_RUN_KIND`) per processor instance and job idempotency key, written after that processor's artifacts, records that the processor finished, including runs with no artifacts. Its `artifactId` starts with `run_`, its `storageKey` names no stored object, and `metadata.processingRun` holds `{ processor, instance, idempotencyKey, durationMs, artifactCount }`. One more row of this kind per job idempotency key, with `metadata.processingCompleted` holding `{ idempotencyKey, artifactsCreated }`, records that the job emitted `processing.completed`. The artifact list, lookup and download operations never return these rows, and deleting the file removes them.

## `filefn_file_permissions`

| Column | Type | Notes |
| --- | --- | --- |
| `permissionId` | string (PK) | |
| `fileId` | string | |
| `userId` | string? | |
| `role` | string? | |
| `tenantId` | string? | |
| `canRead` | boolean | |
| `canWrite` | boolean | |
| `canDelete` | boolean | |
| `canShare` | boolean | |
| `expiresAt` | string? | |
| `createdAt` | string | |

Indexes: `(fileId)`, `(userId)`.

## `filefn_file_shares`

| Column | Type | Notes |
| --- | --- | --- |
| `tokenHash` | string (PK) | SHA-256 of plaintext token. |
| `fileId` | string | |
| `versionId` | string? | If pinned to a version. |
| `expiresAt` | string? | |
| `requiresAuth` | boolean | |
| `maxDownloads` | number? | |
| `downloads` | number | |
| `createdAt` | string | |
| `revokedAt` | string? | |

Index: `(fileId)`.

## Migration

```ts
import { getSchema } from "@filefn/server";

const { version, schemas } = getSchema({ namespace: "filefn" });
// Feed these table descriptors into your application's migration tooling.
console.log(version, schemas.map((table) => table.modelName));
```

This only reads schema descriptors; it does not apply a migration. Provision the tables and indexes with your host migration pipeline before serving traffic.

## See also

- [Adapters › DB](../adapters/db).
