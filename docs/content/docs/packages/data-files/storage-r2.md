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
- `R2RequestError` exposes the status code, request metadata, `Key` and `UploadId` from an R2 S3 API error, and `resultUnknown` from a failed `deleteObject`.

## What an S3 error names

`Key` is the object key and `UploadId` is the multipart upload ID that the S3 error response names. Each has one of three kinds of value:

- A string: the object key or upload ID the response names. Compare it with the one you asked about.
- `undefined`: the response names none.
- `null`: what the response names is not certain. It cannot be read, the response names another bucket, the response names something but its code cannot be read, or it names none and its code is not plain text. Never treat `null` as a confirmation about your object or upload.

## When a delete fails

With S3 credentials, `deleteObject` repeats a request only after R2 refused it with HTTP 429 or a throttling code. Its errors say what you can conclude in the field `resultUnknown`. `true` means that the delete may have happened or may still happen, for example after a network error or an HTTP 500. Network errors and aborts keep their class and message and get the field too, unless the error object takes no new field. `false` means that R2 refused every request of the call. Treat an error without the field as unknown.

See [Cloudflare's R2 documentation](https://developers.cloudflare.com/r2/) for bucket setup and the [storage reference](/docs/packages/data-files/storage) for checking capabilities before a transfer.
