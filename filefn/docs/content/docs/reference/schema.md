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
| `status` | string | `"pending"`, `"in_progress"`, `"completing"`, `"publishing"`, `"completed"`, `"aborted"`, or `"refused"`. One completion call holds a `completing` session. A `publishing` session has a recorded publication that any completion call can finish. The status route reports both as `in_progress`. A permission refusal stores `status = "refused"` and reports `aborted`. A refusal after the move to `publishing` keeps its row for good as the expiry sweep's record of rows a late completion call may still write. A session with recorded expiry stores `status = "refused"` and `admission = "expired"` and reports `expired`. |
| `policy` | string | |
| `fileId` | string? | Set on completion. |
| `fileName` | string | |
| `mimeType` | string | |
| `size` | number | Declared total size. |
| `uploadMode` | string | `"multipart-signed-url"` or `"proxy"` |
| `chunkSizeBytes` | number | |
| `totalParts` | number | |
| `storageKey` | string | Computed from policy. |
| `storageUploadId` | string? | Adapter-specific multipart id. |
| `uploadtarget` | string? | The bucket where FileFn started a multipart upload. Null on legacy and proxy sessions. See [Upgrade to schema version 3](#upgrade-to-schema-version-3). |
| `ownerId` | string | Or anonymous principal id. |
| `tenantId` | string? | |
| `scopedIdempotencyKey` | string? (max 80) | The client's key hashed with its owner and tenant (`idem_<sha256>`); unique. Every new keyed session stores its key here. Added in `@filefn/server` 0.10.0 (schema version 3); see [Upgrade to schema version 3](#upgrade-to-schema-version-3). |
| `idempotencyKey` | string? (max 255) | Keys stored by earlier servers: the client's raw key (0.6 and earlier) or the hashed one (0.7 and 0.8); unique. 0.10.0 reads it for the session's own owner and tenant and never gives it a value; the expiry sweep clears it. |
| `idempotencyPayloadHash` | string? | |
| `admission` | string? | `"pending"` while a keyed init has not admitted its session, `"expired"` when expiry fenced it, `"cleanup:<n>"` (an internal cleanup revision) once the sweep removed unused stitches of a completed session marked `file-deleted`, otherwise null. An expired row stores `status = "refused"` so a 0.7 worker also treats it as terminal. Added in `@filefn/server` 0.8.0 (schema version 2). Add this nullable column to existing tables before serving traffic with 0.8. |
| `completionClaim` | string? | `<ISO time> <random>` (with ` retake` appended once the session was claimed before, then the comma-separated nonces of earlier retakes whose objects may remain): the claim of the completion call holding the session (`completing`) or that moved it to `publishing`, or of the last call that stitched an object and released it. A `publishing` session's claim carries its publication revision after the time (`<ISO time>/<revision> ...`), renewed with every rewrite of the publication. `file-deleted` on a completed session whose file was deleted: kept for good, the expiry sweep's record of the publication whose late rows it removes. Added in `@filefn/server` 0.6.1; add this nullable column to existing tables. |
| `completionStitchBuckets` | json? | Buckets of proxy completion attempts, recorded with the claim nonce before writing. A retake also records the first plain key's nonce here, using the policy fallback for an older attempt whose bucket is absent. A null bucket means the adapter accepted an omitted target and did not expose a known name. Added in `@filefn/server` 0.10.0 (schema version 3). |
| `completionPublication` | json? | Internal journal. Init records the file the upload replaces, or that there is none, with `targetAtInit`. On the move to `publishing`, the journal records `{ versionId, storageKey, checksumSha256Base64, baseVersionId, baseGenerationId, unusedKeys }`. The optional `unusedKeyTargets` records the buckets of unused stitches separately, including after file deletion. The base fields identify the file row and version this upload replaces. They are null for a new file. A file without a mark gets its `gen_legacy_` mark before it is recorded. The journal records `createdGenerationId` before inserting a new file, `finishedBy` at completion, and `fileDeleted` and `fileDeletedAt` on delete. Added in `@filefn/server` 0.6.1; add this nullable column to existing tables. |
| `expiresAt` | string | ISO. |
| `createdAt` | string | ISO. |

The `completionStitchBuckets` snapshot can store the first plain stitch's nonce
and bucket and map later retake nonces to buckets. The `completionClaim` keeps
its earlier format. In the publication, `unusedKeyTargets` maps unused stitch
keys to their saved buckets, including after file deletion.

On a completed session marked `file-deleted`, the sweep can also store an
internal cleanup revision in `admission`. It uses that revision to preserve
confirmed stitch removals when sweeps overlap.

The ordinary sweep uses a confirmed policy target for temporary proxy parts
and legacy stitches without a saved bucket.
After file deletion, if an earlier server already removed the publication's
part rows, the sweep recovers only unused stitches with a saved bucket name
and keeps the other unused keys in the journal. A saved null means the
adapter used an unknown default. The sweep logs a warning and keeps that
stitch and the session even if the policy returns.

Indexes:

- PK on `uploadSessionId`.
- Unique `<namespace>_sessions_idem_idx` on `idempotencyKey` (many null keys allowed); the column is also declared unique, which Prisma emits as `@unique`.
- Unique `<namespace>_sessions_scoped_idem_idx` on `scopedIdempotencyKey`, declared the same way.
- `(expiresAt)` for sweepers.

On the move to `publishing`, the `completionPublication` journal also records the verified `storageTarget` when known. A resumed completion uses that value even if the policy target has changed.

### Upgrade to schema version 3

`@filefn/server` 0.10.0 needs one additive migration before it serves traffic: the nullable `scopedIdempotencyKey` column and its unique index, the nullable `completionStitchBuckets` column, and a nullable `generationId` column on `filefn_files`, `filefn_file_versions` and `filefn_file_artifacts`. Leave the new columns null for existing rows and set no defaults. No row is rewritten. Generate it with `superfunctions generate-migration filefn` (`@superfunctions/cli` 0.2.5 or later; earlier versions add the column unquoted, which PostgreSQL folds to lowercase), or apply it by hand. On SQLite and D1 the generated migration fails (SQLite cannot add a column declared `UNIQUE`), so apply the SQLite statements below there.

The migration also adds nullable `storageTarget` on `filefn_file_versions` and nullable `uploadtarget` on `filefn_upload_sessions`. The host applies the migration in this order:

1. Pause uploads, let in-flight requests finish, and stop every server running the older version.
2. Back up the database. For a local SQLite file, run `sqlite3 -bail filefn.sqlite ".backup filefn-before-0.10.0.sqlite"`.
3. Apply the SQL below for your database. On local SQLite, save the SQLite block as `filefn-v3.sql` and run `sqlite3 -bail filefn.sqlite < filefn-v3.sql`. If you already applied schema version 3 from a development build, apply only the statements for columns and indexes your database lacks.
4. Install the 0.10.0 server and regenerate the runtime schema. For an existing SQLite Drizzle file using the [schema config](https://filefn.com/docs/adapters/db#schema-and-migrations), run:

   ```sh
   npx superfunctions generate-schema --config superfunctions.schema.config.mjs --library filefn --adapter drizzle --dialect sqlite --force
   ```

   Without `--force`, the CLI skips the existing file and the old definitions stay in place. Review the new definitions before starting FileFn. For Drizzle on another database, use its dialect in the same command. If your app owns custom bindings, keep your mappings and add the nullable columns to them. With Prisma, update the schema and regenerate the client.
5. Start the 0.10.0 server with the migrated database and updated bindings. Reopen an existing file before resuming uploads.

The statements are for the default namespace, with columns named as FileFn declares them. The index makes `scopedIdempotencyKey` unique. On PostgreSQL:

```sql
BEGIN;
ALTER TABLE filefn_upload_sessions ADD COLUMN IF NOT EXISTS "scopedIdempotencyKey" TEXT;
ALTER TABLE filefn_upload_sessions ADD COLUMN IF NOT EXISTS "completionStitchBuckets" JSONB;
ALTER TABLE filefn_upload_sessions ADD COLUMN IF NOT EXISTS uploadtarget TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS filefn_sessions_scoped_idem_idx ON filefn_upload_sessions ("scopedIdempotencyKey");
ALTER TABLE filefn_files ADD COLUMN IF NOT EXISTS "generationId" TEXT;
ALTER TABLE filefn_file_versions ADD COLUMN IF NOT EXISTS "generationId" TEXT;
ALTER TABLE filefn_file_versions ADD COLUMN IF NOT EXISTS "storageTarget" TEXT;
ALTER TABLE filefn_file_artifacts ADD COLUMN IF NOT EXISTS "generationId" TEXT;
COMMIT;
```

On SQLite and D1 (`ADD COLUMN` has no `IF NOT EXISTS` there, so run it once):

```sql
ALTER TABLE filefn_upload_sessions ADD COLUMN "scopedIdempotencyKey" TEXT;
ALTER TABLE filefn_upload_sessions ADD COLUMN "completionStitchBuckets" TEXT;
ALTER TABLE filefn_upload_sessions ADD COLUMN uploadtarget TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS filefn_sessions_scoped_idem_idx ON filefn_upload_sessions ("scopedIdempotencyKey");
ALTER TABLE filefn_files ADD COLUMN "generationId" TEXT;
ALTER TABLE filefn_file_versions ADD COLUMN "generationId" TEXT;
ALTER TABLE filefn_file_versions ADD COLUMN "storageTarget" TEXT;
ALTER TABLE filefn_file_artifacts ADD COLUMN "generationId" TEXT;
```

On MySQL:

```sql
ALTER TABLE filefn_upload_sessions ADD COLUMN scopedIdempotencyKey VARCHAR(80) NULL;
ALTER TABLE filefn_upload_sessions ADD COLUMN completionStitchBuckets JSON NULL;
ALTER TABLE filefn_upload_sessions ADD COLUMN uploadtarget TEXT NULL;
CREATE UNIQUE INDEX filefn_sessions_scoped_idem_idx ON filefn_upload_sessions (scopedIdempotencyKey);
ALTER TABLE filefn_files ADD COLUMN generationId VARCHAR(80) NULL;
ALTER TABLE filefn_file_versions ADD COLUMN generationId VARCHAR(80) NULL;
ALTER TABLE filefn_file_versions ADD COLUMN storageTarget TEXT NULL;
ALTER TABLE filefn_file_artifacts ADD COLUMN generationId VARCHAR(80) NULL;
```

The runtime bindings need `scopedIdempotencyKey`, `completionStitchBuckets`, and the three `generationId` columns for uploads. Use the same JSON storage mapping for `completionStitchBuckets` as for `completionPublication`.

Include `storageTarget` in the regenerated definitions. A version with a null target follows the file policy and its proxy downloads send no `ETag`, even if the version has a stored checksum. An `If-Match` header that lists entity tags gets `412 Precondition Failed` for that version. With a verified target recorded, FileFn can send an `ETag` when the version also has a valid stored SHA-256 checksum.

Include `uploadtarget` in the regenerated definitions. FileFn uses the saved target to sign parts and abort a multipart upload, and to check and delete its unpublished object. A legacy session with a null column relies on the policy's current bucket. If cleanup cannot confirm that bucket, FileFn keeps the session and logs a warning.

After the migration is applied, record schema version 3 for the namespace if the host keeps a version tracker. A database still at version 1 applies the version 2 upgrade below first.

- **Unfinished replacement uploads:** A replacement upload begun on the older version and not finished when the server is updated is refused and has to be started again, with a new idempotency key if it used one, unless its version is already the file's current one.
- **Uploads begun before server 0.4.1:** Before updating, finish or cancel the sessions created before 0.4.1 whose storage key holds no version ID of their own. If a later server already recorded a shared copy for one of these uploads and 0.10.0 finishes it, the upload's own unused object can remain in storage. The published file keeps its bytes. An equal copy by itself no longer causes reuse in 0.10.0.
- **Existing sessions** keep their key in `idempotencyKey`. A retry by the same owner and tenant still gets its session, whichever server stored it.
- **Expired completed sessions** whose key is in `idempotencyKey` lose that key: `cleanupExpiredSessions()` sets it and `idempotencyPayloadHash` to null, for up to 900 sessions per call, after its other work. The sweep skips unreadable rows and logs why it kept them. The session rows, files and versions stay. After that, a retry with such a key starts a new upload.
- **Version overlap:** If 0.10.0 and an earlier server run together, a file can end up pointing to a version that no longer exists and cannot be read. An earlier server can start a second session on retry because it cannot read `scopedIdempotencyKey`, and it can store file versions without a `generationId`, which can then be missing from reads.

  For a rollback, pause uploads and let running requests finish. Use 0.10.0 to finish or abort outstanding multipart uploads whose policies moved, and to sweep their sessions. Keep 0.10.0 available to run `cleanupExpiredSessions()` until a sweep reports `deletedSessions: 0` and `abortedMultipart: 0`. These counts cover removed sessions and successful multipart aborts. Check the cleanup warnings and any remaining uploads before stopping all 0.10.0 servers and starting the earlier version. A zero count can coincide with work on completed publications or with unexpired sessions and sessions that are still held for later cleanup.

  Rolling back needs no schema change. The older server ignores `storageTarget`, so confirm that each file policy still routes downloads to the stored objects before restarting it. Keep older servers offline if versions served by a single policy are spread across stores that policy cannot reach. A retry of a session keyed by 0.10.0 can start a new upload on the older server, which cannot read `scopedIdempotencyKey`.

  An earlier server cleans unused stitches only in the bucket the policy names at cleanup time. After a policy move it can delete an unused copy in that bucket and drop the cleanup record, leaving the original unused object in the first bucket. After a retake the earlier claim format lists only the suffixed stitches. If you return to 0.10.0, it can recover the first plain stitch from the saved bucket data only while the session row and the recorded nonce still connect it to the upload. If the earlier server removed the session or took it over and dropped the nonce, the unused object remains in storage.

#### Using a different store for new uploads

Do not point an existing policy at another store or bucket. To store new uploads elsewhere, add a policy with a new name and use it for those uploads. Keep the old policy and its storage and artifact targets configured while it has files, artifacts, or uploads still in progress or awaiting cleanup.

Older file versions without a recorded target, staged proxy upload parts, and older artifacts without a recorded target follow the policy's current targets. FileFn has no tool to move a policy's existing files, artifacts, or unfinished uploads to another store.

If you are preparing to retire a bucket, send new uploads to a new policy as described above. Finish or abort all unfinished uploads on the old policy, proxy uploads as well as multipart ones, and sweep their sessions while the old policy still points to the original bucket. Confirm with the storage provider that the multipart uploads are closed. Verify the actual store for older file versions and fill in their `storageTarget`, and keep that target pointing to the store that holds the bytes. This pins file versions only. Older artifacts without a recorded target still follow the policy, so keep the old policy and its bucket available for them. A file version with a null target still sends no proxy-download `ETag` and gets a `412` for an `If-Match` that lists tags.

### Upgrade to schema version 2

Pause writes to the upload sessions table during reconciliation and the upgrade to schema version 2. Make sure no two sessions share an `idempotencyKey`. A store whose schema lacked the unique index (for example, a Prisma schema generated before 0.8.0) may have duplicates, and then creating the index fails.

The statements below are for the default namespace. FileFn compares owners, tenants and keys exactly. The first pair is for PostgreSQL and SQLite 3.15 or later, whose default collations (the ones FileFn's schema generators and the supported ORMs use) compare text exactly. On MySQL 8 or later use the second pair. It detects collisions using the key column's collation and compares identities as bytes, including trailing spaces. Run it after `SET SESSION sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES');`. Replace `2026-11-29T12:00:00.000Z` with the current UTC time in the same form: `expiresAt` holds ISO timestamps written that way, so comparing them as text compares the times.

First list the sessions whose key the unique index would treat as equal to a session of another identity: another owner or tenant (a null tenant matches only a null tenant), or a byte-distinct key that the MySQL column's collation treats as equal. Such a key is not a retry of one upload: for example, a raw client key that a pre-0.8 server stored without its owner and tenant, chosen alike by two callers, and each session holds its own owner's replay identity. The reconciliation leaves every row in such a group alone. The index cannot be created while any collisions remain. Resolve each by hand: clearing a key on one session costs only that owner's replay (a later retry with that key starts a new session), never the other owner's.

```sql
SELECT s."idempotencyKey", s."uploadSessionId", s."ownerId", s."tenantId"
FROM filefn_upload_sessions s
WHERE s."idempotencyKey" IS NOT NULL AND EXISTS (
  SELECT 1 FROM filefn_upload_sessions o
  WHERE o."idempotencyKey" = s."idempotencyKey" AND o."uploadSessionId" <> s."uploadSessionId"
    AND NOT (o."idempotencyKey" = s."idempotencyKey" AND o."ownerId" = s."ownerId"
      AND COALESCE(o."tenantId" = s."tenantId", o."tenantId" IS NULL AND s."tenantId" IS NULL))
)
ORDER BY s."idempotencyKey", s."createdAt";
```

Then, among the sessions of one exact key, owner and tenant, keep the key on the one a retry must reach and clear it on the others: completed, then publishing or completing (expired or not, since such a completion can still finish), then an unexpired in-progress session, then an unexpired pending one, then everything else (an expired pending or in-progress session, or an ended one: expired, aborted or refused); among equals, the oldest. A retry then never replaces an upload that can still publish or still take parts, and the key never stays on an expired session while a live one exists. A key with more than one completed, publishing or completing session has already published twice or may still do so: reconcile it by hand before you run the statement. The others stay usable by session ID, and a replay of the key gets the kept session.

```sql
UPDATE filefn_upload_sessions
SET "idempotencyKey" = NULL, "idempotencyPayloadHash" = NULL
WHERE "uploadSessionId" IN (
  SELECT "uploadSessionId" FROM (
    SELECT DISTINCT s."uploadSessionId"
    FROM filefn_upload_sessions s
    JOIN filefn_upload_sessions o
      ON o."idempotencyKey" = s."idempotencyKey"
      AND o."uploadSessionId" <> s."uploadSessionId"
      AND o."ownerId" = s."ownerId"
      AND COALESCE(o."tenantId" = s."tenantId", o."tenantId" IS NULL AND s."tenantId" IS NULL)
    WHERE NOT EXISTS (
      SELECT 1 FROM filefn_upload_sessions m
      WHERE m."idempotencyKey" = s."idempotencyKey"
        AND NOT (m."ownerId" = s."ownerId"
          AND COALESCE(m."tenantId" = s."tenantId", m."tenantId" IS NULL AND s."tenantId" IS NULL))
    ) AND (
        CASE
          WHEN o.status = 'completed' THEN 0
          WHEN o.status IN ('publishing', 'completing') THEN 1
          WHEN o.status = 'in_progress' AND o."expiresAt" > '2026-11-29T12:00:00.000Z' THEN 2
          WHEN o.status = 'pending' AND o."expiresAt" > '2026-11-29T12:00:00.000Z' THEN 3
          ELSE 4
        END,
        o."createdAt", o."uploadSessionId"
      ) < (
        CASE
          WHEN s.status = 'completed' THEN 0
          WHEN s.status IN ('publishing', 'completing') THEN 1
          WHEN s.status = 'in_progress' AND s."expiresAt" > '2026-11-29T12:00:00.000Z' THEN 2
          WHEN s.status = 'pending' AND s."expiresAt" > '2026-11-29T12:00:00.000Z' THEN 3
          ELSE 4
        END,
        s."createdAt", s."uploadSessionId"
      )
  ) losers
);
```

On MySQL:

```sql
SELECT s."idempotencyKey", s."uploadSessionId", s."ownerId", s."tenantId"
FROM filefn_upload_sessions s
WHERE s."idempotencyKey" IS NOT NULL AND EXISTS (
  SELECT 1 FROM filefn_upload_sessions o
  WHERE o."idempotencyKey" = s."idempotencyKey" AND o."uploadSessionId" <> s."uploadSessionId"
    AND NOT (CAST(o."idempotencyKey" AS BINARY) = CAST(s."idempotencyKey" AS BINARY) AND CAST(o."ownerId" AS BINARY) = CAST(s."ownerId" AS BINARY)
      AND CAST(o."tenantId" AS BINARY) <=> CAST(s."tenantId" AS BINARY))
)
ORDER BY s."idempotencyKey", s."createdAt";
```

```sql
UPDATE filefn_upload_sessions
SET "idempotencyKey" = NULL, "idempotencyPayloadHash" = NULL
WHERE "uploadSessionId" IN (
  SELECT "uploadSessionId" FROM (
    SELECT DISTINCT s."uploadSessionId"
    FROM filefn_upload_sessions s
    JOIN filefn_upload_sessions o
      ON CAST(o."idempotencyKey" AS BINARY) = CAST(s."idempotencyKey" AS BINARY)
      AND o."uploadSessionId" <> s."uploadSessionId"
      AND CAST(o."ownerId" AS BINARY) = CAST(s."ownerId" AS BINARY)
      AND CAST(o."tenantId" AS BINARY) <=> CAST(s."tenantId" AS BINARY)
    WHERE NOT EXISTS (
      SELECT 1 FROM filefn_upload_sessions m
      WHERE m."idempotencyKey" = s."idempotencyKey"
        AND NOT (CAST(m."idempotencyKey" AS BINARY) = CAST(s."idempotencyKey" AS BINARY)
          AND CAST(m."ownerId" AS BINARY) = CAST(s."ownerId" AS BINARY)
          AND CAST(m."tenantId" AS BINARY) <=> CAST(s."tenantId" AS BINARY))
    ) AND (
        CASE
          WHEN o.status = 'completed' THEN 0
          WHEN o.status IN ('publishing', 'completing') THEN 1
          WHEN o.status = 'in_progress' AND o."expiresAt" > '2026-11-29T12:00:00.000Z' THEN 2
          WHEN o.status = 'pending' AND o."expiresAt" > '2026-11-29T12:00:00.000Z' THEN 3
          ELSE 4
        END,
        o."createdAt", o."uploadSessionId"
      ) < (
        CASE
          WHEN s.status = 'completed' THEN 0
          WHEN s.status IN ('publishing', 'completing') THEN 1
          WHEN s.status = 'in_progress' AND s."expiresAt" > '2026-11-29T12:00:00.000Z' THEN 2
          WHEN s.status = 'pending' AND s."expiresAt" > '2026-11-29T12:00:00.000Z' THEN 3
          ELSE 4
        END,
        s."createdAt", s."uploadSessionId"
      )
  ) losers
);
```

Generate the PostgreSQL upgrade with `@superfunctions/cli` 0.2.4 or later. Earlier versions name the camelCase `idempotencyKey` column unquoted in `CREATE INDEX`, so PostgreSQL folds it to `idempotencykey` and the statement fails on a table the ORM created. With an earlier CLI, apply the upgrade to schema version 2 by hand instead (PostgreSQL, default namespace):

```sql
BEGIN;
ALTER TABLE filefn_upload_sessions ADD COLUMN IF NOT EXISTS admission TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS filefn_sessions_idem_idx ON filefn_upload_sessions ("idempotencyKey");
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('filefn_sessions_idem_idx')
      AND i.indrelid = 'filefn_upload_sessions'::regclass
      AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive
      AND i.indnkeyatts = 1 AND i.indpred IS NULL AND pg_get_indexdef(i.indexrelid, 1, true) = '"idempotencyKey"'
      AND NOT COALESCE((to_jsonb(i)->>'indnullsnotdistinct')::boolean, false)
  ) THEN
    RAISE EXCEPTION 'filefn_sessions_idem_idx must uniquely index idempotencyKey';
  END IF;
END
$$;
CREATE INDEX IF NOT EXISTS filefn_sessions_expires_idx ON filefn_upload_sessions ("expiresAt");
COMMIT;
```

If the same name identifies an incompatible index, the upgrade aborts. Correct the index, then rerun the transaction. After it commits successfully, record schema version 2 for the `filefn` namespace in the host's schema-version tracker, if it keeps one. For the CLI's default tracker:

```sql
UPDATE _superfunctions_schema_versions SET version = 2, updated_at = CURRENT_TIMESTAMP WHERE namespace = 'filefn';
INSERT INTO _superfunctions_schema_versions (namespace, version, updated_at)
  SELECT 'filefn', 2, CURRENT_TIMESTAMP
  WHERE NOT EXISTS (SELECT 1 FROM _superfunctions_schema_versions WHERE namespace = 'filefn');
```

### List indexes

Schema version 2 also adds the indexes that bounded listing reads (see [Listing](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/core-concepts/visibility.md#listing)). Add them to an existing PostgreSQL database with the same transaction style, before the version record above:

```sql
CREATE INDEX IF NOT EXISTS filefn_files_tenant_list_idx ON filefn_files ("tenantId", visibility, "updatedAt", "fileId");
CREATE INDEX IF NOT EXISTS filefn_files_owner_list_idx ON filefn_files ("ownerId", "tenantId", "updatedAt", "fileId");
```

A host that declares related paging (`getSchemaMap({ relatedPaging: true })`) also needs these, with the same collation as the columns:

```sql
CREATE UNIQUE INDEX IF NOT EXISTS filefn_files_page_idx ON filefn_files ("updatedAt" DESC, "fileId" ASC);
CREATE INDEX IF NOT EXISTS filefn_perms_user_read_idx ON filefn_file_permissions ("userId", "canRead", "fileId", "expiresAt");
CREATE INDEX IF NOT EXISTS filefn_perms_tenant_read_idx ON filefn_file_permissions ("tenantId", "canRead", "fileId", "expiresAt");
```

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
| `generationId` | string? | Internal mark for this stored file. The first upload into a row from before schema version 3 gives it a `gen_legacy_` mark. |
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
| `generationId` | string? | Internal mark of the file row this version was published into. |
| `storageTarget` | string? | Internal name of the target that holds this version's object. A null value uses the file policy's target. Added in [schema version 3](#upgrade-to-schema-version-3). |
| `storageKey` | string | |
| `mimeType` | string | |
| `size` | number | |
| `checksumSha256Base64` | string? | Recorded with `dedup.enabled`. |
| `tenantId` | string? | |
| `createdAt` | string | |

Indexes: `(fileId)`, `(checksumSha256Base64, tenantId)` for lookups by checksum.

## `filefn_file_artifacts`

| Column | Type | Notes |
| --- | --- | --- |
| `artifactId` | string (PK) | |
| `fileId` | string | |
| `versionId` | string | |
| `generationId` | string? | Reserved for linking artifacts to the stored file. Schema version 3 leaves this column empty. |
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

- [Adapters › DB](https://filefn.com/docs/adapters/db).
