---
title: "@filefn/server"
description: The Node / Bun / Workers server kernel — createFileFn, FileProvider, Authorizer, QuotaProvider, and processor authoring.
---

# @filefn/server

```bash
npm install @filefn/server @superfunctions/storage @superfunctions/db
```

## Top-level API

```ts
import { filefn, type FileFn } from "@filefn/server";

const fileApp = filefn({ namespace: "filefn" });
const fileFn: FileFn = fileApp.createServer({ database, storage });
```

`filefn()` returns a `FileFnApp`. Its `getSchema()` works before you configure any runtime dependencies.
`createServer()` takes `FileFnServerConfig` and returns a `FileFn` synchronously.

The deprecated `createFileFn({ namespace, database, storage, ... })` accepts `FileFnConfig` and returns the same
server interface. It accepts the deprecated `db` alias. If both names are present they must reference the same adapter.

`FileFn` exposes:

```ts
interface FileFn extends FileProvider {
  router: FileFnRouter;                                  // single Request → Response | null
  events: FileFnEventEmitter;                            // typed event emitter
  readonly services: FileFnServices;                     // bound, authorized domain services
  definePolicy(name: string, policy: Omit<Policy, "name">): void;
  getSchema(): { version: number; schemas: TableSchema[] };
}
```

## `FileFnConfig`

Pass `database` to `createServer()` and `namespace` to `filefn()`. The `db` alias is available only in `createFileFn()`.
To enable related paging, set `relatedPaging: true` on the declaration and pass `fileApp.getSchema()` to the adapter.
See [DB adapters](https://filefn.com/docs/adapters/db).

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `database` | `Adapter` | required | `@superfunctions/db` `Adapter`; FileFn applies its own schema. `db` remains a deprecated alias. |
| `storage` | `StorageAdapter` | required | `@superfunctions/storage` `StorageAdapter`. |
| `stores` | `RuntimeStores` | undefined | Shared runtime stores, including `atomicKv` for strict rate limiting and `kv` for best-effort counters. |
| `policies` | `Policy[]` | `[]` | Initial policies. Use `createNucleusPolicies()` for sane defaults. |
| `auth` | `AuthConfig` | `{}` | `{ resolveSession, required }`. |
| `quota` | `QuotaProvider` | undefined | Optional storage quota. |
| `rateLimiter` | `RateLimiter` | undefined | Single global rate limiter. |
| `rateLimit` | `{ mode?, algorithm?, limits? }` | undefined | Per-route rate limits; mode is `"strict"`, `"best-effort"`, or `"local"`. |
| `observability` | `ObservabilityInput<FileFnObservationEvent>` | undefined | Shared logging, typed events, metrics, traces and request observations. |
| `authorizer` | `Authorizer` | Built-in rules for ownership, tenant-shared files, public files and matching read grants, with bounded listing | Passing any authorizer, including `createDefaultAuthorizer`, selects the custom list path and requires `listCursorKey`. See [Listing](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/core-concepts/visibility.md#listing). |
| `listScanLimit` | `number` | `500` | Row budget for one list request: with an `authorizer`, the most files it is asked about; with the built-in rules, the most rejected rows, including rows whose grants were revoked. A page can end early at this limit. |
| `listCursorKey` | `string \| Uint8Array` | — | Secret of at least 32 bytes that seals list cursors. Required with an `authorizer`; `createFileFn` throws without it. Optional with the built-in rules, where it seals continuations after rejected rows. See [Listing](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/core-concepts/visibility.md#listing). |
| `namespace` | `string` | `"filefn"` | Table prefix. |
| `basePath` | `string` | root | Path prefix the router serves under, e.g. `"/files"`. See [Cloudflare Workers](https://filefn.com/docs/recipes/cloudflare-workers). |
| `runtime` | `{ defer?(work: Promise<unknown>): void }` | undefined | Receives background work (queue-less processing, observability event delivery); wire to `ctx.waitUntil` on Workers. |
| `defaultChunkSizeBytes` | `number` | `5 MiB` | Multipart chunk floor. |
| `uploadSessionTtlSeconds` | `number` | `86400` | Session TTL. |
| `signedUrlTtlSeconds` | `number` | `900` | Per-part signed URL TTL. |
| `completionTimeoutSeconds` | `number` | `900` | How long an upload completion may hold its session before another completion call may take it over (for example after a crash). Set it above your longest completion (storage finalization, proxy stitching, checksums); a completion taken over publishes nothing. |
| `dedup` | `{ enabled: boolean }` | `{ enabled: false }` | Records a SHA-256 checksum for each upload. Does not share stored copies in this version. |
| `processing` | `{ enabled, processors?, flowFn? }` | `{ enabled: false }` | Processing pipeline. |

## Migrating from 0.1.x

Version 0.2.0 removes `FileFnConfig.logger` and `rateLimit.persistence`; there
are no compatibility aliases for these options.

- Replace `logger` with `observability: { logger }`, using a logger compatible
  with `@superfunctions/observability`.
- Replace `rateLimit.persistence` with `stores.kv` and
  `rateLimit.mode: "best-effort"` when cross-replica limits may be approximate.
- For strict shared limits, provide a CAS-capable `stores.atomicKv` and set
  `rateLimit.mode: "strict"`. Missing atomic storage is rejected.
- For process-local counters, use `rateLimit.mode: "local"`.

Without an explicit mode, FileFn selects strict when `stores.atomicKv` is
present, otherwise best-effort when `stores.kv` is present, otherwise local.
The separate pre-built `rateLimiter` option remains supported.


## `FileProvider`

`FileFn` implements [`@superfunctions/files`](https://www.npmjs.com/package/@superfunctions/files)' `FileProvider`. You can call it programmatically without going through HTTP:

```ts
const session = await fileFn.createUploadSession(
  { policy: "public-image", fileName: "x.png", size: 100, mimeType: "image/png" },
  ctx,
);

await fileFn.signUploadPart({ uploadSessionId: session.uploadSessionId, partNumber: 1, contentLength: 100 }, ctx);
await fileFn.completeUploadPart({ uploadSessionId: session.uploadSessionId, partNumber: 1, etag: "abc", size: 100 }, ctx);
const result = await fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, ctx);
// result.fileId / result.versionId
```

`ctx` carries the principal — `{ principalId, tenantId, uploadSessionToken }`.

## Expired upload sessions

`fileFn.cleanupExpiredSessions()` deletes upload sessions that expired before
completing, aborting their multipart uploads and proxy part objects (it leaves
sessions held by a running completion, and finishes expired `publishing` ones,
and sessions an earlier version left partly published, as their owner's
completion call would), deletes part rows a completed session's cleanup left and
rows a late completion call wrote for a deleted file or a refused publication
(whose session records it keeps for good), and returns
`{ deletedSessions, abortedMultipart }`. Call it from a scheduled job such as a
Workers cron trigger; filefn does not schedule it.

A session row is the only record of what its upload left in storage, so the
sweep keeps it until storage confirms the cleanup. A multipart upload whose
abort fails stays recorded until an abort succeeds or the session's storage
target answers `NoSuchUpload` for it. FileFn saves the bucket when it starts a
multipart upload. The sweep uses that bucket to abort the upload and check and
delete its final object after a policy moves or is removed. Deleting a file
also aborts its open multipart sessions in their saved buckets. Keep those
targets configured until cleanup finishes.

Proxy completions record each attempt's
bucket in `completionStitchBuckets` before writing. The publication can also
record buckets by unused object key in `unusedKeyTargets`. The sweep uses those
buckets even if the policy has changed or been removed. When a record says the
adapter's default bucket was unknown, the sweep logs a warning and keeps the
stitch and its session even after the policy returns. If the bucket record is
unreadable, the sweep logs the session ID and leaves that session and its
objects in place while it processes the other sessions. After file deletion,
if an earlier server already removed the part rows for its publication, the
sweep can recover only unused stitches with a saved bucket name. It leaves
the other unused keys in the publication even if the policy target is known.

For temporary proxy parts, legacy multipart sessions, and stitches without a
saved bucket, the sweep uses the policy's target when it
can confirm it. It skips deletes and aborts when the policy is missing or changed
target while the sweep ran, or another policy moved onto or off that target
meanwhile. It keeps the session and its part rows for the next sweep, logs one
warning with the session ID and the policy name, and never uses the default
target for a missing policy. A policy that moved before the sweep started is not
detected. An unfinished session kept because its target could not be confirmed is ended as
aborted, so a stale completion claim does not hold up deleting its file; a
refused one stays refused. FileFn can finish a partly published session from
its version row. If the version row is missing, FileFn needs a saved bucket or a
confirmed policy target to verify the object. Until then, the session stays as
it is, since its file may use the object, and deleting that file can answer
`409`. When deleting a file, FileFn also leaves an upload ID for the sweep if
the session lacks both a saved bucket and its policy, and it leaves the part
rows and objects of a proxy upload whose policy is missing. A file service built
without a policy registry tries the default bucket for a session with no saved
bucket, but does not take `NoSuchUpload` from it as proof. The sweep finishes
these sessions from the policy's target once they expire and the policy is
registered. An expired multipart session's
own object, which a failed or stalled completion may have finalized, is deleted
once the sweep has ended the session as aborted (a version or artifact that
references the object keeps it), and a failed delete keeps the session unless
storage names this object missing (`NoSuchKey`, `STORAGE_NOT_FOUND` or
`ENOENT`); a bare HTTP 404 does not count. Objects that repeated completion
attempts of a proxy upload stitched (`<key>.c<nonce>`) are deleted too, except
one that a version or artifact references. While an unfinished import claims an
upload's final or stitched object, the sweep keeps the object and its session. A
part object is kept only for a finished import. Deleting a file ends its open
sessions as aborted and leaves the rest of the cleanup of a multipart session
to the sweep: its row stays, detached from the file, while storage has not
confirmed the abort or while the session's own object may remain.

## Bound domain services

The public `FileFn.services` bundle is available in `@filefn/server` 0.2.0.
It contains `files`, `uploads`, `grants`, `shares`, `processing`, and `policies`.
The bundle gained `downloads` in a later version. It is the file source for [`createDownloadMount`](https://filefn.com/docs/features/downloads#mounting-downloads-in-your-own-routes).
These are the same instances used by the facade and router, bound to the same
schema, namespace, database, storage, policies, quota provider, and event emitter.
No separately constructed service or table access is needed.

```ts
const { versions } = await fileFn.services.files.listVersions(fileId, ctx);
const grants = await fileFn.services.grants.listGrants(fileId, ctx);
const artifacts = await fileFn.services.processing.listArtifactsForFile(fileId, ctx);
await fileFn.services.processing.triggerProcessingForFile(fileId, ctx, versionId);
```

All file operations still require the caller's domain principal/tenant context.
Grant management remains owner-only; share management and artifact access retain
their existing domain checks. The bound processing surface intentionally does
not expose `runProcessing` or a trigger accepting caller-supplied storage keys:
`triggerProcessingForFile` authorizes the file/version and resolves the input
from FileFn before scheduling work.

`@filefn/admin` requires this declared server version. Its
`createFileFnDomainAdminService({ fileFn, context })` maps each active admin
actor/scope to FileFn's domain context rather than bypassing these checks.

### Importing existing objects

`fileFn.services.files.importObject(input)` (`@filefn/server` 0.6.0) registers an
object that is already in storage, for example one copied from another bucket
during a migration, as a new file and version. It does not copy, read or move
the object. It checks for it with `statObject`. It is a trusted
server-side API with no route and no caller context: the caller decides the owner.

A key that contains a FileFn version ID (`ver_` followed by 20 Crockford base32
characters, in any letter case) belongs to an upload. The upload's cleanup, or a
delete of its file, may be deleting the object, so an import of it fails with
`400 FILEFN_INVALID_REQUEST` and publishes nothing. So does an import of a key that
ends like a stitched object's: `.c` followed by 12 hexadecimal characters, in any
letter case, with or without a version ID. The check looks only at the key: copy an
object that another FileFn installation wrote to a new key before importing it. An
import of such a key that an earlier version finished still returns its file. The
rule does not cover other upload keys from FileFn versions whose version IDs had an
earlier format.

An import of such a key that an earlier version registered but did not finish can no
longer be finished, not even by its owner. Its file is still listed, but it has no
version, so a download answers `404`. To keep the bytes, in this order:

1. Copy the object at once to a new key that does not have either form, in the
   storage target of the policy you will import it with. Go on only when the copy
   is there and has the full size of the object. If the copy fails because the
   object is gone, there is nothing left to keep.
2. Stop uploads to that `fileId` and let running ones finish. Keep them stopped
   until the import in the last step is done.
3. Delete the old file, but only if it still has no version. Deleting it does not
   touch the upload's object, but removes the file's access grants and share links,
   and using the same `fileId` again does not bring them back. If the file has a
   version, it was replaced by an upload: keep it.
4. Import the copy, with the same `fileId` if you deleted the old file, or with
   another one if you kept it. Then allow uploads again.

If you cannot stop uploads, keep the old file and import the copy with another
`fileId`.

Copy before anything else: upload cleanup keeps a final or stitched object only while
the old file still points at the unfinished import. Once the file is deleted, or an
upload replaces its version, cleanup can delete the object. It never keeps a proxy upload's
part (an upload key ending in `.part<number>`, which a final object's file name can
also produce) for an unfinished import. The old file also
does not protect the object from the owner of the upload: if they have deleted the
uploaded file, the object is normally gone and its bytes cannot be recovered. Check
storage before you give up: an object that another file still uses stays.

Imports and upload cleanup check each other's rows in the database, so both need
reads that see the latest writes: give FileFn the primary database, not a replica
that may lag behind it. While servers of an earlier version still run, they do not
follow these rules; finish the update before you import again.

A new import of a key under `filefn/generated-artifacts/`, which FileFn keeps for
generated artifacts, fails with the same error.

So does a new import of a key that storage keeps under another spelling. The local
adapter treats `external//a.txt` as `external/a.txt` and, on a case-insensitive
file system, treats `external/A.txt` as that same file. The error's
`details.storageKey` gives the spelling to use. A previously registered import
still returns its file. An unfinished import can resume for the same owner and
tenant when neither the requested key nor the key storage reports belongs to an
upload. Existing rows
that share a stored file under different spellings remain vulnerable to deletion
or cleanup of that file.

The local adapter confirms a different spelling in its first `statObject`
answer. S3, R2 and GCS return the requested key, so they also take one stat.
FileFn checks an unconfirmed spelling from another adapter with a second
stat and rechecks the requested key if that probe reports the object missing or
answers with a third key.
A new import then goes on only if both answers for the requested key give the
same `lastModifiedAt`, `etag` and `size`. If a value differs or only one answer
has it, or there is no `lastModifiedAt`, it fails with
`400 FILEFN_INVALID_REQUEST` before anything is written; try it again.
On Linux the local adapter reads directories along the
key's path. It needs read permission on those directories, and large directories
can slow the lookup. The permission is also needed when an upload is completed.
Update `@filefn/server` and `@superfunctions/storage-local` (0.3.1 or later)
together.

```ts
const { file, version, created } = await fileFn.services.files.importObject({
  storageKey: "tenants/t1/2019/report.pdf", // object already in the policy's storage target
  principalId: "user_1",                     // owner of the new file
  tenantId: "t1",                            // or null
  fileName: "report.pdf",
  mimeType: "application/pdf",
  size: 48213,                               // must equal the object's stored size
  createdAt: "2019-03-04T05:06:07Z",         // optional; kept as createdAt and updatedAt
  metadata: { source: "s3" },                // optional
  fileId: "file_01hxyz...",                  // optional; client file ID grammar
  policy: "nucleus-durable-default",         // optional; see below
});
```

- **Policy.** The file's policy decides the storage target the object is read from
  and the file's visibility. A named policy must be registered. Omitted, the file
  records the policy `"default"`; unless you registered a policy of that name, it
  resolves to the default storage target and private visibility. Policy content-type and size limits
  are not applied to imports.
- **Idempotent per object.** Every import of one object (storage target and key)
  creates the same version ID, so a second import returns the existing file with
  `created: false`, without a HEAD (except for an upload's own key, whose object is
  checked again), even when its other fields differ or a later
  upload has added versions. Use the returned `file.fileId`: it is the first
  importer's, which may not be the `fileId` you passed.
- **Reruns and races.** Rerun an interrupted batch with the same input (the same
  `fileId`, or none): an import stopped after writing its file row is completed.
  This does not apply to an upload's key: see the steps above.
  Of two imports racing on one object, the first version insert creates the file
  and the other returns it and removes the file row it had written (a loser stopped
  before that removes it when it is rerun). A file ID is claimed once: an import
  whose `fileId` another import or an upload completion is creating fails with
  `FILEFN_IMPORT_CONFLICT` and publishes nothing. On adapters with unique
  constraints (Postgres) the database decides across processes; on adapters
  without them, imports and upload completions claiming one file ID, and imports
  of one object, run one at a time in the process, whichever FileFn instance or
  adapter wrapper they come through. There an import also waits for upload
  completions of its file ID in separate stores that share the namespace, and
  they for it; this only orders them.
- **Failures.** No object at the key: `404 FILEFN_IMPORT_OBJECT_NOT_FOUND`. A stored
  size other than `size`: `409 FILEFN_IMPORT_SIZE_MISMATCH`. Neither writes any row.
  The object already imported for another owner or tenant, or a `fileId` that names
  another file: `409 FILEFN_IMPORT_CONFLICT` (`details.reason` is `owner` or
  `fileId`). Invalid input: `400 FILEFN_INVALID_REQUEST` or
  `FILEFN_INVALID_FILE_ID`; an unregistered `policy`: `FILEFN_POLICY_NOT_FOUND`.
  Other storage errors (for example a transient HEAD failure) are thrown as they
  are; retry the import. Known gap: a file deleted while an import of its object
  is still writing can leave the version row behind without its file; imports of
  that object then fail with `404 FILEFN_NOT_FOUND` until that row is removed.
- **Side effects.** The call that creates the file records `size` bytes of quota
  usage (so deleting the file balances it). Usage is recorded just before the
  version insert, so a rerun after a failed record records it once. A failed
  insert takes its record back only when it is known not to have written the
  version: no version row exists afterwards, the row belongs to another file, or
  the database refused the insert as a duplicate key. An insert that wrote its
  row but lost its response keeps the record and creates the file. Accounting
  errs only toward counting the bytes more than once, in these cases: a usage
  record that was stored but whose response was lost (the call fails and a rerun
  records again); a process stopped between the record and the insert; a failed
  take-back (the insert's error is thrown; a rerun after an insert that wrote
  nothing records again); an unfinished import of an upload's own key from an
  earlier version, if that version had already recorded its bytes (deleting the
  file does not take them back); and, across processes, two imports of one object
  with the same `fileId` where the losing insert fails with an error other than a
  duplicate key: the loser cannot tell the winner's row from its own, so both
  calls return `created: true` and the bytes are counted twice. One case errs the
  other way: an import that fails because its file was deleted meanwhile can have
  its bytes taken back twice. Exactly-once accounting needs an idempotent quota provider. It emits no `file:uploaded` event and
  schedules no processing; call `services.processing.triggerProcessingForFile` for
  previews.
- **Trust.** The import trusts that the object at the key is the one meant; an
  actor with direct write access to the bucket is outside this API's protection.
  Without a `fileId`, the file ID is derived from the object's target and key; an
  upload that already took that ID makes the import fail with
  `FILEFN_IMPORT_CONFLICT` (`fileId`), so pass your own `fileId` for keys an API
  user could predict.

## Routes

`fileFn.router.handle(request)` is the single dispatcher. See [Reference › Routes](https://filefn.com/docs/reference/routes) for the full list.

## Events

```ts
fileFn.events.on("file:uploaded", (e) => /* ... */);
fileFn.events.on("processing.completed", (e) => /* ... */);
```

See [Core Concepts › Events](https://filefn.com/docs/core-concepts/events).

## Authoring a custom Authorizer

```ts
import {
  composeAuthorizers,
  createDefaultAuthorizer,
  filefn,
  type AuthorizerStrategy,
} from "@filefn/server";

const orgAdminCanRead: AuthorizerStrategy = {
  async canRead(file, principal) {
    if (principal.role === "org-admin" && file.tenantId === principal.tenantId) return true;
    return undefined; // defer
  },
};

const authorizer = composeAuthorizers([
  orgAdminCanRead,
  createDefaultAuthorizer({ db, namespace: "filefn" }),
]);

const fileApp = filefn();
const fileFn = fileApp.createServer({
  database: db,
  storage,
  authorizer,
  listCursorKey: process.env.FILEFN_LIST_CURSOR_KEY!,
});
```

`listCursorKey` is required with an `authorizer`: a secret of at least 32 bytes that seals list cursors. `GET /` asks your `canRead` about at most `listScanLimit` files per request, so a page can be short or empty and still have a `nextCursor`. See [Listing with your own authorizer](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/core-concepts/visibility.md#listing-with-your-own-authorizer).

## Authoring a custom QuotaProvider

```ts
import type { QuotaProvider } from "@filefn/server";

const quota: QuotaProvider = {
  async check({ tenantId, requested }) {
    const current = await readUsedBytes(tenantId);
    const limit = await readPlanLimit(tenantId);
    return { allowed: current + requested <= limit, current, limit };
  },
  async used({ tenantId }) {
    const current = await readUsedBytes(tenantId);
    const limit = await readPlanLimit(tenantId);
    return { current, limit };
  },
};
```

## Authoring a custom Processor

```ts
import type { Processor, ProcessorResult } from "@filefn/server";

const watermark: Processor = {
  name: "watermark",
  supportedMimeTypes: ["image/png", "image/jpeg"],
  async process(input, getData): Promise<ProcessorResult> {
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

## Re-exports worth knowing

```ts
export {
  // Policies
  createNucleusPolicies,
  createPolicyRegistry,
  validatePolicyConstraints,
  computeStoragePath,
  resolveStorageTarget,
  resolveArtifactStorageTarget,
  matchesContentType,
  NUCLEUS_ALLOWED_CONTENT_TYPES,
  NUCLEUS_MAX_SIZE_BYTES,

  // Auth
  resolvePrincipal,

  // Errors
  FileFnError,
  ErrorCodes,

  // Observability
  createLogger,
  redactSecrets,

  // Authorization
  composeAuthorizers,
  createDefaultAuthorizer,

  // Services (for advanced direct use)
  createFileService,
  createGrantsService,
  createSharesService,
  createProcessingService,

  // Queued processing
  createProcessingJobHandler,
  PROCESSING_QUEUE_NAME, // "filefn.processing"
  PROCESSING_RUN_KIND,   // "filefn.processing-run"
} from "@filefn/server";
```

`createProcessingJobHandler(fileFn, { maxRetries?, retryDelaySeconds? })` consumes the `filefn.processing` jobs FileFn enqueues through `processing.flowFn`. Its `queue(batch)` method is a Cloudflare Queues consumer and `handle(body, { attempts })` runs one job. The Cloudflare Queues producer is `createCloudflareFlowFnProvider` from `@filefn/processing/queues/cloudflare`. See [Cloudflare Workers › Queued processing](https://filefn.com/docs/recipes/cloudflare-workers#queued-processing).

## See also

- [Core Concepts › Architecture](https://filefn.com/docs/core-concepts/architecture).
- [Reference › Configuration](https://filefn.com/docs/reference/configuration).
- [Reference › Schema](https://filefn.com/docs/reference/schema).
