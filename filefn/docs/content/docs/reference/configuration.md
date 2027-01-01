---
title: Configuration
description: Every option in FileFnConfig — types, defaults, and effects.
---

# Configuration

Declare the schema with `filefn({ namespace, relatedPaging })`, then pass the runtime options to
`fileApp.createServer({ database, storage, ... })`. Both declaration options are optional. Set `relatedPaging: true`
to declare the relation and indexes used by the built-in related list read. See [DB adapters](https://filefn.com/docs/adapters/db).

The deprecated `createFileFn(config: FileFnConfig)` still takes `namespace` and runtime options in one object.
It accepts `database` or the deprecated `db` alias. Passing both requires the same adapter instance, and omitting
the adapter throws an error naming `database`. `createServer()` accepts `database` only.

## Required

| Field | Type | Effect |
| --- | --- | --- |
| `database` | `Adapter` | The DB adapter (`@superfunctions/db`); `db` remains a deprecated alias. |
| `storage` | `StorageAdapter` | The storage adapter (`@superfunctions/storage`). |

## Policies

| Field | Type | Default | Effect |
| --- | --- | --- | --- |
| `policies` | `Policy[]` | `[]` | Initial policies. Use `createNucleusPolicies()` for sensible defaults. |

Policies can also be added at runtime via `fileFn.definePolicy(name, policy)`.

## Auth

| Field | Type | Default | Effect |
| --- | --- | --- | --- |
| `auth.resolveSession` | `(req: Request) => Promise<Principal | null>` | undefined | Resolves the calling principal. |
| `auth.required` | `boolean` | `false` | When true, anonymous requests fail with `FILEFN_AUTH_REQUIRED`. |

## Authorizer

| Field | Type | Default | Effect |
| --- | --- | --- | --- |
| `authorizer` | `Authorizer` | Built-in rules | Any explicit authorizer, including `createDefaultAuthorizer`, selects the custom list path and requires `listCursorKey`. |
| `listScanLimit` | `number` | `500` | Row budget for one list request: with an `authorizer`, the most files it is asked about; with the built-in rules, the most rejected rows, including rows whose grants were revoked. A page can end early at this limit. |
| `listCursorKey` | `string \| Uint8Array` | — | Secret of at least 32 bytes that seals list cursors. Required with an `authorizer`; `createFileFn` throws without it. Optional with the built-in rules, where it seals continuations after rejected rows. See [Listing](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/core-concepts/visibility.md#listing). |

Omit `authorizer` to use the built-in rules for ownership, tenant-shared files, public files and matching read grants. Grants work with this configuration and `GET /` uses [bounded listing](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/core-concepts/visibility.md#listing).

## Quota

| Field | Type | Default | Effect |
| --- | --- | --- | --- |
| `quota` | `QuotaProvider` | undefined | Optional storage-quota gate on `init`. |

## Rate limiting

| Field | Type | Default | Effect |
| --- | --- | --- | --- |
| `rateLimiter` | `RateLimiter` | undefined | Single global rate limiter. |
| `stores` | `RuntimeStores` | undefined | Shared `atomicKv` / `kv` stores. |
| `rateLimit.mode` | `"strict" \| "best-effort" \| "local"` | inferred from stores | Strict requires CAS-capable `stores.atomicKv`; best-effort uses `stores.kv`; local keeps counters in-process. |
| `rateLimit.algorithm` | `"fixed-window" | "sliding-window" | "token-bucket"` | `"fixed-window"` | Algorithm. |
| `rateLimit.limits.uploadInit` | `{ windowSeconds, maxRequests }` | undefined | Per-route. |
| `rateLimit.limits.uploadSign` | same | undefined | |
| `rateLimit.limits.uploadComplete` | same | undefined | |
| `rateLimit.limits.download` | same | undefined | |
| `rateLimit.limits.shareDownload` | same | undefined | |
| `rateLimit.limits.artifactDownload` | same | undefined | |

## Multipart

| Field | Type | Default | Effect |
| --- | --- | --- | --- |
| `defaultChunkSizeBytes` | `number` | `5 * 1024 * 1024` | Floor for chunk size. |
| `uploadSessionTtlSeconds` | `number` | `86400` | Session lifetime. |
| `signedUrlTtlSeconds` | `number` | `900` | Per-part signed URL lifetime. |

## Capabilities

| Field | Type | Default | Effect |
| --- | --- | --- | --- |
| `dedup.enabled` | `boolean` | `false` | Records a SHA-256 checksum for each upload. Does not share stored copies in this version. |
| `processing.enabled` | `boolean` | `false` | Run processors after upload. |
| `processing.processors` | `Processor[]` | `[]` | Processors to register. |
| `processing.flowFn` | `FlowFnProvider` | undefined | Queue provider for async processing; FileFn enqueues on `getQueue("filefn.processing")`. |

## Misc

| Field | Type | Default | Effect |
| --- | --- | --- | --- |
| `namespace` | `string` | `"filefn"` | Table prefix. |
| `basePath` | `string` | root | Serve every route under this prefix, e.g. `"/files"`; invalid values throw `FILEFN_BASE_PATH_INVALID`. |
| `runtime.defer` | `(work: Promise<unknown>) => void` | detached `setImmediate` | Keeps background work alive past the response, e.g. `ctx.waitUntil`. |
| `observability` | `ObservabilityInput<FileFnObservationEvent>` | undefined | Structured logger, events, metrics, traces and request observations. |

## Example: production config

```ts
const fileApp = filefn();
const fileFn = fileApp.createServer({
  database: createPostgresAdapter({ pool }),
  storage: createS3Storage({ region, bucket, cdnPrefix }),
  policies: createNucleusPolicies(),

  auth: {
    resolveSession: async (req) => {
      const session = await authFn.getSession(req);
      return session ? { principalId: session.userId, tenantId: session.tenantId } : null;
    },
    required: true,
  },

  quota: storageQuotaProvider,
  authorizer: composeAuthorizers([orgAdminCanRead, createDefaultAuthorizer({ db, namespace: "filefn" })]),
  listCursorKey: process.env.FILEFN_LIST_CURSOR_KEY!, // required with an authorizer
  observability: { logger: pinoLogger },
  stores: { atomicKv: redisAtomicStore },

  rateLimit: {
    mode: "strict",
    algorithm: "sliding-window",
    limits: {
      uploadInit:        { windowSeconds: 60, maxRequests: 10 },
      uploadSign:        { windowSeconds: 60, maxRequests: 600 },
      uploadComplete:    { windowSeconds: 60, maxRequests: 30 },
      download:          { windowSeconds: 60, maxRequests: 120 },
      shareDownload:     { windowSeconds: 60, maxRequests: 60 },
      artifactDownload:  { windowSeconds: 60, maxRequests: 600 },
    },
  },

  defaultChunkSizeBytes: 5 * 1024 * 1024,
  uploadSessionTtlSeconds: 86400,
  signedUrlTtlSeconds: 900,

  dedup: { enabled: true },

  processing: {
    enabled: true,
    processors: [
      createThumbnailProcessor({ sizes: [{ name: "thumb", width: 256 }, { name: "preview", width: 1024 }] }),
      createPdfPreviewProcessor({ sizes: [{ name: "preview", width: 1024 }] }),
    ],
    flowFn: queueProvider,
  },
});
```

## See also

- [SDKs › Server](https://filefn.com/docs/sdk/server) — annotated API.
