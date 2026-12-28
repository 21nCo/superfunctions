# @superfunctions/storage-r2

Cloudflare R2 storage adapter for `@superfunctions/storage`. Use a native R2
bucket binding on Cloudflare Workers or use the S3-compatible API with SigV4 on
Workers, Node.js 20+, and other standards-based runtimes. The adapter uses Web
APIs and works without the AWS SDK or the `nodejs_compat` flag.

## S3 API credentials

```ts
import { createR2StorageAdapter } from '@superfunctions/storage-r2';

const storage = createR2StorageAdapter({
  accountId: env.R2_ACCOUNT_ID,
  bucket: env.R2_BUCKET,
  accessKeyId: env.R2_ACCESS_KEY_ID, // R2 S3-API token
  secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  // jurisdiction: 'eu',
});
```

## Workers R2 binding

Add an R2 bucket binding named `BUCKET` in your Worker configuration. The
binding supports stat, delete, and server-side streaming uploads and downloads.

```ts
import { createR2StorageAdapter } from '@superfunctions/storage-r2';

interface Env {
  BUCKET: R2Bucket;
}

export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    const storage = createR2StorageAdapter({ binding: env.BUCKET });
    const body = await storage.openDownloadStream!({ key: 'hello.txt' });
    return new Response(body);
  },
};
```

`openUploadStream` accepts `Uint8Array` chunks and commits the object when the
writer closes. The adapter buffers data in 5 MiB parts and uses R2 multipart
for larger streams, up to 10,000 parts (about 48.8 GiB). Aborting the writer
cancels the pending upload.

Pass both `binding` and the complete S3 credential configuration for the same
bucket to enable presigned URLs and signed multipart uploads alongside the
binding. With only a binding, those capabilities are disabled and their methods
reject with `STORAGE_CAPABILITY_UNSUPPORTED`.

Use `R2StorageConfig` for credentials with an optional binding, and
`R2BindingStorageConfig` for a binding-only configuration.

## S3 API behaviour

- Requests use path-style addressing:
  `https://<accountId>[.<jurisdiction>].r2.cloudflarestorage.com/<bucket>/<key>`,
  signed with SigV4 for region `auto`.
- Presigned PUT, GET and multipart-part URLs are signed in-process. Upload
  constraints (`contentType`, `contentLength`) become signed headers: the
  uploader must send the returned `headers`, and a body of a different length
  is rejected by R2.
- A missing object (`statObject`, `openDownloadStream`) throws
  `STORAGE_NOT_FOUND`; other API failures, including a 2xx response the adapter
  cannot use (an embedded error document, or a multipart initiation without an
  `UploadId`), throw `R2RequestError`, whose `name` is the S3 error code (or
  `R2RequestError` when there is none) and whose `statusCode` is the HTTP
  status. Network failures and aborts are rethrown as `fetch` raised them.
  After a `statObject` HEAD returns 404, the adapter makes one ranged GET.
  A confirmed object miss includes `Key`. A 2xx or 416 response triggers
  one more HEAD for metadata. Any other probe result preserves
  `STORAGE_NOT_FOUND` without `Key`.
- Transient failures are retried up to 3 attempts in total, each signed
  afresh, with jittered exponential backoff: network errors (including a
  response body that fails while the adapter reads it), HTTP 5xx and 429,
  S3 throttling and timeout codes (`SlowDown`, `RequestTimeout`, ...), and a
  multipart completion whose 200 response carries such an error. Other 4xx
  responses are not retried.
- A multipart completion succeeds only when the response is a
  `CompleteMultipartUploadResult` document; an error document inside a 200
  response (with or without an XML namespace) is a failure.
- `openDownloadStream` returns the stored bytes. It requests
  `response-content-encoding=identity`, so an object uploaded with a
  `Content-Encoding` such as gzip is not decoded by `fetch`, and its length and
  byte ranges match `statObject`.
- Keys must be non-empty and must not contain `.` or `..` path segments
  (`STORAGE_KEY_INVALID`), because `fetch` would resolve them to another key.

## S3 API options

| Option | Purpose |
| --- | --- |
| `endpoint` | Override the API endpoint, e.g. a local S3-compatible server for tests. |
| `region` | SigV4 region; defaults to `auto`. |
| `fetch` | Custom `fetch` implementation. |
| `retry` | `{ maxAttempts, baseDelayMs, maxDelayMs }`; defaults `3`, `100`, `20000`. `maxAttempts: 1` disables retries. |

## Tests

`npm test` runs the Node suite and a workerd suite. The workerd suite bundles a
Worker with wrangler, asserts from the esbuild metafile that no `@aws-sdk`
module is included, and tests a native R2 binding in Miniflare. Set `STORAGE_R2_S3_ENDPOINT`,
`STORAGE_R2_S3_BUCKET`, `STORAGE_R2_S3_ACCESS_KEY_ID` and
`STORAGE_R2_S3_SECRET_ACCESS_KEY` to also run the conformance and round-trip
suites against an S3-compatible server such as MinIO (see
`.github/workflows/storage-r2-minio.yml`).
