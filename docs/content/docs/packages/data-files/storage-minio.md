---
package: "@superfunctions/storage-minio"
description: Connect the shared storage contract to a MinIO bucket.
---

Use this adapter when you run MinIO yourself or want an S3-compatible server for local integration testing. It uses path-style bucket requests and supports server-side download streams and signed download URLs. For uploads, use a signed upload URL or the signed multipart API. The adapter reports `proxyStreamingUpload: false` and does not expose `openUploadStream`.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/storage-minio
```

## Connect to a MinIO endpoint

The example assumes a local MinIO server on port 9000. Create a bucket named `uploads`, add a `hello.txt` object, and supply the access credentials through the environment.

```ts
import { createMinIOStorageAdapter } from "@superfunctions/storage-minio";

const accessKeyId = process.env.MINIO_ACCESS_KEY_ID;
const secretAccessKey = process.env.MINIO_SECRET_ACCESS_KEY;
if (!accessKeyId || !secretAccessKey) throw new Error("Set the MinIO credentials");

const storage = createMinIOStorageAdapter({
  endpoint: "http://localhost:9000",
  bucket: "uploads",
  accessKeyId,
  secretAccessKey,
});

console.log(await storage.statObject({ key: "hello.txt" }));
```

For direct browser transfers, configure a TLS endpoint reachable by the browser and allow the required origin and methods in the bucket's CORS settings.

## Main exports

- `createMinIOStorageAdapter(config)` returns a `StorageAdapter`.
- `MinIOStorageConfig` specifies the endpoint, bucket, and access credentials. It also accepts a region and separate port. `useSSL` controls the scheme when the endpoint has no scheme.

See the [MinIO adapter source](https://github.com/21nCo/superfunctions/tree/dev/packages/storage-minio), the [S3 adapter](/docs/packages/data-files/storage-s3), or the [local adapter](/docs/packages/data-files/storage-local) for tests without a server.
