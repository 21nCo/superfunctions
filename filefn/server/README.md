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
import { createFileFn } from "@filefn/server";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { createLocalStorageAdapter } from "@superfunctions/storage-local";

const fileFn = createFileFn({
  basePath: "/filefn", // the path the routes are served under
  db: memoryAdapter({ debug: false }),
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
      contentTypes: ["application/pdf", "text/plain"],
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

`createFileFn()` registers the policies (every upload names one), creates the schema (`files`, `fileVersions`,
`uploadSessions`, `uploadParts`, `filePermissions`, `fileShares`, `fileArtifacts`), wires the upload, file,
share-link, grant, processing, policy and quota routes into `fileFn.router`, and exposes `fileFn.events` for
observability. Serve it under the path `basePath` names, on Hono, Express, Bun, SvelteKit or Next.js, and
upload from the browser with `@filefn/client`.

Share-link routes are on by default; `shares: { enabled: false }` removes them. The grant, processing, policy and quota
routes are always mounted; only a file's owner can create, list or revoke its grants. Deduplication runs only with `dedup.enabled`,
processing only with `processing.enabled`, a host quota only with `quota`, and per-route rate limits only with
`rateLimit`. The schema always has every table. The canonical OpenAPI 3.1 contract is [filefn-client-v1.openapi.json](./contracts/filefn-client-v1.openapi.json).
<!-- endregion:usage -->

See the [FileFn documentation](../docs/content/docs/index.md), starting with
[getting started](../docs/content/docs/getting-started.md).
