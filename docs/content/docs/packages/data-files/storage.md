---
package: "@superfunctions/storage"
description: Write object-storage code against a shared contract, then choose a provider for your environment.
---

Use this package when application code should accept several object stores. An adapter implements operations such as stat and delete. It can also support server-side streams, signed URLs, or multipart uploads.

<!-- package-facts -->

## Install

Install the contract and the adapter for your environment. This example uses the local filesystem.

```sh
npm install @superfunctions/storage @superfunctions/storage-local
```

## Read an object through an adapter

First put a file named `hello.txt` inside `./uploads`, then run:

```ts
import type { StorageAdapter } from "@superfunctions/storage";
import { createLocalStorageAdapter } from "@superfunctions/storage-local";

async function readText(storage: StorageAdapter, key: string) {
  if (!storage.capabilities.proxyStreamingDownload || !storage.openDownloadStream) {
    throw new Error("Storage does not support download streams");
  }
  return new Response(await storage.openDownloadStream({ key })).text();
}

const storage = createLocalStorageAdapter({ rootDir: "./uploads" });
console.log(await readText(storage, "hello.txt"));
```

## Main exports

- `StorageAdapter` defines the object operations. `StorageAdapterCapabilities` records which optional operations are supported.
- `createRoutedStorageAdapter` wraps a set of named adapters. Use a `target` in an operation to select one or let the router use its default. `getStorageCapabilities` can report support for a specific target.
- `runConformanceTests` checks that required operations and methods for advertised capabilities are present.
- `instrumentStorageAdapter` wraps an adapter to record storage operations.

See the [provider table](/docs/packages/data-files), the [storage README](https://github.com/21nCo/superfunctions/tree/dev/packages/storage#readme), or [file workflows](/docs/packages/data-files/files) for upload-session types and file metadata.
