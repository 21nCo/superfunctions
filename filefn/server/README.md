# @filefn/server

The FileFn server kernel for Node, Bun and other runtimes with `Request` and `Response`: multipart and resumable
upload sessions, signed URLs and proxy downloads, versions, storage policies, share links, grants, quotas, rate limits,
processing and an OpenAPI contract, behind one router you mount on your HTTP framework. The `filefn` package
re-exports it: `import ... from "filefn"`.

## Install

<!-- region:install -->
```bash
npm install @filefn/server @superfunctions/db @superfunctions/storage-local
```

FileFn writes through a `@superfunctions/db` adapter (in-memory, Drizzle, Postgres or SQLite) and stores bytes through
a `@superfunctions/storage` adapter (local disk, S3, GCS, Azure Blob, Cloudflare R2 or MinIO). For S3-style storage in
production, use `@superfunctions/storage-s3` instead of the local adapter.
<!-- endregion:install -->

## Usage

<!-- region:usage -->
```ts
import { filefn } from "@filefn/server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { createLocalStorageAdapter } from "@superfunctions/storage-local";

const fileApp = filefn();
const fileFn = fileApp.createServer({
  basePath: "/filefn", // the path the routes are served under
  database: memoryAdapter({ adapterSchema: fileApp.getSchema() }),
  storage: createLocalStorageAdapter({ rootDir: "./.filefn-storage" }),
  policies: [
    {
      name: "public-image",
      contentTypes: ["image/png", "image/jpeg", "image/gif", "image/webp"],
      maxSizeBytes: 10 * 1024 * 1024,
      visibility: "public",
    },
    {
      name: "private-document",
      contentTypes: ["application/pdf", "text/plain", "text/plain;charset=utf-8"],
      maxSizeBytes: 100 * 1024 * 1024,
      visibility: "private",
    },
  ],
  auth: {
    // Replace this with your real session resolver.
    resolveSession: async () => ({ principalId: "demo-user", tenantId: "demo-org" }),
    required: true,
  },
});

// A fetch-style server on Bun (the local storage adapter needs a writable disk; on Cloudflare Workers use the R2
// adapter, @superfunctions/storage-r2): requests under /filefn reach FileFn, for example
// POST /filefn/upload/init. fileFn.router.handle returns null for a route it does not own.
export default {
  async fetch(request: Request): Promise<Response> {
    return (await fileFn.router.handle(request)) ?? new Response("Not found", { status: 404 });
  },
};
```

Use the `private-document` policy for text files. The policy accepts both
`text/plain` and the `text/plain;charset=utf-8` type Bun can produce for a `File`.

`filefn({ namespace, relatedPaging })` declares the schema (`files`, `fileVersions`,
`uploadSessions`, `uploadParts`, `filePermissions`, `fileShares`, `fileArtifacts`). Export the declaration from a
module that has no runtime dependencies on a database or storage. The Superfunctions CLI can load that module
for `generate-schema`. Pass `fileApp.getSchema()` to adapters that accept `adapterSchema`.

`fileApp.createServer({ database, storage, ... })` synchronously registers the policies (every upload names one), wires the upload, file,
share-link, grant, processing, policy and quota routes into `fileFn.router`, and exposes `fileFn.events` for
observability. Serve it under the path `basePath` names, on Hono, Express, Bun, SvelteKit or Next.js, and
upload from the browser with `@filefn/client`.

For an existing one-step setup, `createFileFn({ namespace, database, storage, ... })` still works and is deprecated.
Its `db` alias is deprecated too. If both `database` and `db` are provided, they must be the same adapter instance.

Share-link routes are on by default; `shares: { enabled: false }` removes them. The grant, processing, policy and quota
routes are always mounted; only a file's owner can create, list or revoke its grants. Processing runs only
with `processing.enabled`, a host quota only with `quota`, and per-route rate limits only with
`rateLimit`. Every upload keeps its own stored copy; in this version `dedup.enabled` only records checksums.
The schema always has every table. The canonical OpenAPI 3.1 contract is [filefn-client-v1.openapi.json](./contracts/filefn-client-v1.openapi.json).
<!-- endregion:usage -->

A trigger that a service wrapped around FileFn's passes on during the process route runs for the file FileFn handed out while the service's getters authorized that request (`files.getFile`, `files.canReadFile`, `files.canWriteFile` or the processing getters). A wrapper that rebuilds the trigger and sends it later on its own is not bound to the request: use `deferProcessing(service, input, ctx)` with FileFn's own processing service, called before the wrapper's own `triggerProcessing` returns. It returns a function that starts exactly that run once. The function starts nothing when its file has been replaced, and rejects with `FILEFN_PROCESSING_NOT_AUTHORIZED`. The function works only inside the same process and cannot be serialized or stored; for work that leaves the process, configure FileFn's own queue (`flowFn`).

## Byte-range downloads

The proxy GET routes for a file's current or named version advertise `Accept-Ranges: bytes`. A single
`Range: bytes=0-499`, `bytes=500-`, or `bytes=-500` reads just that slice from storage and returns `206`.
A suffix range such as `bytes=-500` on an empty file returns the empty file with `200`.
An unsatisfiable range returns an empty `416` with `Content-Range: bytes */<size>`. Malformed ranges,
other units, and requests for several ranges get a whole-file `200`.
The `X-FileFn-File-Id` and `X-FileFn-Version-Id` headers identify the file and version served by a `200` or `206`.

FileFn sends an `ETag` when the version has a recorded SHA-256 checksum and a recorded storage target. A version
stored before schema version 3 has no recorded target unless you filled it in, so it gets no `ETag`. Send the tag in `If-Range`
to resume the same representation. When `If-Range` is present, FileFn sends the whole file unless the
header matches the current strong ETag. A plain `Range` request works without a validator.
When `If-Match` is present and neither `*` nor a list with the current strong ETag, FileFn returns an empty `412`
without opening storage. A version without an `ETag` matches only `*`.

Custom GET handlers can use the same range rules without a FileFn database or service. The `@filefn/server/range` entry holds
only these two functions and imports nothing, so a Worker that serves its own bytes can bundle it alone. After authorizing
the request and looking up the representation, pass its size in bytes and its quoted ETag (or `''`).

```ts
import { buildDownloadRangeHeaders, resolveDownloadRange } from "@filefn/server/range";

const plan = resolveDownloadRange({
  range: request.headers.get("Range"),
  ifRange: request.headers.get("If-Range"),
  etag,
  size,
});
const headers = buildDownloadRangeHeaders(plan, size);
```

Use `plan.status` for the response. On `206`, read `plan.start` through `plan.endInclusive` from storage.
On `416`, send an empty body. Apply the range headers after any existing download headers so they set the
length of the body being sent.

See the [FileFn documentation](../docs/content/docs/index.md), starting with
[getting started](../docs/content/docs/getting-started.md).
