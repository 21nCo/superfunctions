# filefn

FileFn is a self-hosted file kernel you mount on the stack you already have: configure storage and a database
adapter, mount the router on your HTTP framework, and call it from typed clients on web, mobile and Python backends.
Uploads, versions, storage policies, share links and grants are built in; processing, deduplication, quotas and rate
limits are switched on in configuration. There is no vendor SDK, no per-GB egress markup and no lock-in.

## Install

```bash
npm install filefn @superfunctions/db @superfunctions/storage-local
```

FileFn writes through a `@superfunctions/db` adapter (in-memory, Drizzle, Postgres or SQLite) and stores bytes through
a `@superfunctions/storage` adapter (local disk, S3, GCS, Azure Blob, Cloudflare R2 or MinIO). For S3-style storage in
production, use `@superfunctions/storage-s3` instead of the local adapter.

`import ... from "filefn"` gives the server kernel, `@filefn/server`, at the same version. FileFn has no command-line
tool, so this package has no command. For the browser, add `@filefn/client`.

## Quick start

```ts
import { createFileFn } from "filefn";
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
`rateLimit`. The schema always has every table. The canonical OpenAPI 3.1 contract is [filefn-client-v1.openapi.json](https://github.com/21nCo/superfunctions/blob/dev/filefn/server/contracts/filefn-client-v1.openapi.json).

## Schema generation

The Superfunctions CLI's schema discovery reads `@filefn/server`'s metadata, so a project that runs
`superfunctions generate-schema` depends on `@filefn/server` directly, at the same version as `filefn`.

## Documentation

- [Overview](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/index.md) and [getting started](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/getting-started.md)
- [Quickstarts](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/quickstart/index.md) for Hono, Express, Bun, SvelteKit, Next.js, FastAPI, Flask
  and Swift
- [Features](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/features/index.md): uploads, downloads, versions, policies, share links, grants,
  quotas, rate limiting, deduplication, processing and offline uploads
- [Adapters](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/adapters/index.md) for storage, databases and processors
- [SDKs](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/sdk/index.md)

## Packages

`filefn` is the front door; the scoped packages remain for installing one part.

| Package | What it is |
| --- | --- |
| `filefn` | The server kernel as `import "filefn"` |
| `@filefn/server` | The server kernel that `filefn` re-exports, at the same version |
| `@filefn/client` | Browser client: resumable and offline uploads, HEIC transcoding |
| `@filefn/processing` | Processing pipelines: thumbnails, PDF previews, OCR, image transforms, audio waveforms, video posters |
| `@filefn/viewer` | Framework-agnostic viewer resolution helpers |
| `@filefn/swift-bridge` | WKWebView bridge primitives for native-backed clients |
| `@filefn/admin` | Super Console administration capability for FileFn |

The Python kernel (`filefn` on PyPI) and the Swift client live in [filefn/python](https://github.com/21nCo/superfunctions/tree/dev/filefn/python) and
[filefn/swift](https://github.com/21nCo/superfunctions/tree/dev/filefn/swift).
