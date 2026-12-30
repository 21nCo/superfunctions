---
package: "@superfunctions/storage-s3"
description: Use Amazon S3 for object storage through the shared adapter contract.
---

Choose this adapter for an S3 bucket on AWS. It supports server-side download streams and signed download URLs. For uploads, use a signed upload URL or the signed multipart API. The adapter reports `proxyStreamingUpload: false` and does not expose `openUploadStream`.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/storage-s3
```

## Connect to a bucket

Give your server AWS credentials, for example through its IAM role. Substitute your bucket's name and region and use the key of an existing object.

```ts
import { createS3StorageAdapter } from "@superfunctions/storage-s3";

const storage = createS3StorageAdapter({
  bucket: "example-uploads",
  region: "us-east-1",
});

console.log(await storage.statObject({ key: "hello.txt" }));
```

The adapter uses the AWS SDK credential provider chain when static credentials are omitted. If you use explicit credentials, supply both `accessKeyId` and `secretAccessKey`. Set `endpoint` and `forcePathStyle` when your target needs a custom endpoint and path-style requests.

## Main exports

- `createS3StorageAdapter(config)` returns a `StorageAdapter`. `createS3Storage` is an alias.
- `S3StorageConfig` specifies the bucket, region, and optional credentials and endpoint settings.

See the [S3 adapter source](https://github.com/21nCo/superfunctions/tree/dev/packages/storage-s3), the [storage reference](/docs/packages/data-files/storage), or the [MinIO adapter](/docs/packages/data-files/storage-minio) for self-hosted storage.
