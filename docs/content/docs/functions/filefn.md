---
title: FileFn
description: Self-hosted file uploads, storage policies, versioning, share links, permissions, and processing pipelines.
---

FileFn is a self-hosted file management kernel you mount inside your own backend. It handles multipart uploads, versioned files, named storage policies, share links, per-file grants, quotas, and optional processing pipelines on top of your own database and object storage. Check [Functions](/docs/functions) for current release status.

## When to use it

- You want resumable multipart uploads, signed URLs or proxy downloads, file versioning, and access control without a hosted file vendor.
- You need named upload policies (MIME types, size limits, visibility) and opt-in thumbnails, previews, deduplication, or quotas.
- You want typed clients for web (`@filefn/client` with offline OPFS staging), Python backends, or Apple apps sharing one API contract.

## When not to use it

- You only need low-level object reads and writes from server code without upload sessions, versions, or share links; use `@superfunctions/storage` and a storage adapter from the [Package map](/docs/packages).
- You want a hosted media CDN with managed image transformations rather than running storage and processing in your own stack.

## Install

```sh
npm install filefn @superfunctions/db@^0.6.2 @superfunctions/storage-local
```

`filefn` re-exports `@filefn/server`. FileFn 0.10.0 uses `@superfunctions/db` 0.6.2. Swap `@superfunctions/storage-local` for an S3, R2, GCS, Azure, or MinIO adapter from the [Package map](/docs/packages) in production, and add `@filefn/client` for browser uploads or `@filefn/processing` for background transforms.

## Smallest example

With Node.js 22 or later, save this as `example.mjs`. It creates a FileFn server with an in-memory database and a temporary directory, then lists its configured policies.

```js
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filefn } from "filefn";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { createLocalStorageAdapter } from "@superfunctions/storage-local";

const rootDir = await mkdtemp(join(tmpdir(), "filefn-example-"));
try {
  const app = filefn();
  const server = app.createServer({
    basePath: "/filefn",
    database: memoryAdapter({ adapterSchema: app.getSchema() }),
    storage: createLocalStorageAdapter({ rootDir }),
    policies: [
      {
        name: "public-image",
        contentTypes: ["image/png", "image/jpeg"],
        maxSizeBytes: 5 * 1024 * 1024,
        visibility: "public",
      },
    ],
    auth: {
      resolveSession: async () => ({ principalId: "demo-user", tenantId: "demo-org" }),
      required: true,
    },
  });

  const response = await server.router.handle(new Request("http://localhost/filefn/policies"));
  console.log(response.status, await response.text());
} finally {
  await rm(rootDir, { recursive: true, force: true });
}
```

Run `node example.mjs`. Expect HTTP 200 with the `public-image` policy metadata. For production, use a durable `@superfunctions/db` adapter, persistent object storage, and a real session resolver in `auth.resolveSession`.

## Server setup

FileFn follows the [common pattern](/docs/common-pattern) in two steps. Declare the app with `filefn()` and use `app.getSchema()` for migrations. Start the server with `app.createServer({ database, storage, ... })`. Existing `createFileFn()` integrations can keep using the one-step setup.

## What it works with

- `@superfunctions/storage` adapters (local, S3, R2, GCS, Azure, MinIO), `@superfunctions/db` adapters, and [`@superfunctions/http`](/docs/packages/http) framework adapters.
- [AuthFn](/docs/functions/authfn) for session resolution, [BillFn](/docs/functions/billfn) for storage quota enforcement, and [MdFn](/docs/functions/mdfn) for editor asset uploads.
- Python server packages, Swift client products, `@filefn/viewer`, and `@filefn/admin` for [Super Console](/docs/super-console).

## Full documentation

Read the [FileFn docs](https://filefn.com/docs) for upload flows, storage and database adapters, processing pipelines, and framework quickstarts. See [Functions](/docs/functions) for current release status.
