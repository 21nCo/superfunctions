---
package: "@superfunctions/storage-local"
description: Store objects under a directory on the host filesystem.
---

Use this adapter for development, tests, or an application that can keep its objects on one host. A persistent application needs a durable filesystem path. When several hosts need to read the same objects, choose a shared storage service.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/storage-local
```

## Write a file

```ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalStorageAdapter } from "@superfunctions/storage-local";

const rootDir = await mkdtemp(join(tmpdir(), "storage-local-"));
try {
  const storage = createLocalStorageAdapter({ rootDir });
  if (!storage.openUploadStream) throw new Error("Upload streams are unavailable");

  const stream = await storage.openUploadStream({ key: "hello.txt" });
  const writer = stream.getWriter();
  await writer.write(new TextEncoder().encode("Hello\n"));
  await writer.close();

  console.log(await storage.statObject({ key: "hello.txt" }));
} finally {
  await rm(rootDir, { recursive: true, force: true });
}
```

Use object keys relative to `rootDir`. The adapter supports both upload and download streams. It has no signed URLs or multipart upload API.

Starting in 0.3.2, `statObject` returns the on-disk spelling in `key` and marks the result when it differs from the requested key, for example when `external//a.txt` opens `external/a.txt`. On a miss it throws `STORAGE_NOT_FOUND` with the normalized spelling in `key`, using the on-disk names of any existing path segments. The error includes the original request in `Key` when the storage root exists as a directory.

## Main exports

- `createLocalStorageAdapter(config)` constructs the adapter. `createLocalStorage` is an alias.
- `LocalStorageConfig` supplies the root directory.

See the [local adapter source](https://github.com/21nCo/superfunctions/tree/dev/packages/storage-local) or the [storage reference](/docs/packages/data-files/storage) for using the same contract with a bucket.
