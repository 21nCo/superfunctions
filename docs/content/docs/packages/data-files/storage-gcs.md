---
package: "@superfunctions/storage-gcs"
description: Use a Google Cloud Storage bucket through the shared object-storage contract.
---

Choose this adapter when your objects live in Google Cloud Storage. It provides upload and download streams and signed URLs. Its `multipart` capability is false, so use a stream or a single signed upload for this adapter.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/storage-gcs
```

## Connect to a bucket

Configure Application Default Credentials for your server, then use the name of an existing bucket and object.

```ts
import { createGCSStorageAdapter } from "@superfunctions/storage-gcs";

const storage = createGCSStorageAdapter({ bucket: "example-uploads" });
console.log(await storage.statObject({ key: "hello.txt" }));
```

To sign URLs, configure credentials that can sign on behalf of the service account. A successful stat confirms object access but does not establish signing permission.

## Main exports

- `createGCSStorageAdapter(config)` returns a `StorageAdapter`.
- `GCSStorageConfig` takes a bucket and optionally a project ID, credentials file, or explicit service account credentials.

See the [GCS adapter source](https://github.com/21nCo/superfunctions/tree/dev/packages/storage-gcs) or compare adapters in the [provider table](/docs/packages/data-files).
