---
package: "@superfunctions/storage-r2"
description: Use Cloudflare R2 through a Workers bucket binding or the S3-compatible API.
---

Use a Workers binding when your Worker streams objects to and from its own R2 bucket. Use R2 S3 API credentials to connect from other runtimes or to produce signed URLs for direct client transfers. The two modes can be used together for the same bucket.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/storage-r2
```

## Download through a Workers binding

Add an R2 bucket binding named `BUCKET` to the Worker and put a `hello.txt` object in that bucket.

Use this example only for public content. The Worker serves `hello.txt` to anyone who can reach it, even if the bucket is private. To serve private objects, authenticate the caller and check their permission to read the requested object before opening the download stream.

```ts
import { createR2StorageAdapter, type R2BucketBinding } from "@superfunctions/storage-r2";

export default {
  async fetch(_request: Request, env: { BUCKET: R2BucketBinding }) {
    const storage = createR2StorageAdapter({ binding: env.BUCKET });
    if (!storage.openDownloadStream) throw new Error("Download streams are unavailable");

    const body = await storage.openDownloadStream({ key: "hello.txt" });
    return new Response(body, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
};
```

For the S3 API, supply `accountId`, `bucket`, `accessKeyId`, and `secretAccessKey` instead of a binding, or alongside the binding for the same bucket. Signed upload and download URLs and signed multipart operations require those credentials. Keep the credentials in the server or Worker and pass only the resulting URL and required headers to an authorized client.

## Main exports

- `createR2StorageAdapter(config)` creates the adapter.
- `R2BucketBinding` and `R2BindingStorageConfig` describe binding access.
- `R2StorageConfig` describes S3 API access with an optional binding.
- `R2RequestError` exposes the status code and request metadata from an R2 S3 API error.

See [Cloudflare's R2 documentation](https://developers.cloudflare.com/r2/) for bucket setup and the [storage reference](/docs/packages/data-files/storage) for checking capabilities before a transfer.
