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
binding supports stat, delete, listing, and streaming uploads and downloads.
Binding uploads require `streams_enable_constructors`, enabled by default with
a Workers `compatibility_date` of `2022-11-30` or later.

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

Use `R2StorageConfig` for credentials with an optional binding, and
`R2BindingStorageConfig` for a binding-only configuration.

### Choosing an upload mode

`createR2StorageAdapter` returns an `R2StorageAdapter`. Check its
`capabilities` before choosing a transport. The table assumes a native bucket.

| Capability | Binding | S3 credentials | Both for the same bucket |
| --- | --- | --- | --- |
| `multipart` (signed) | no | yes | yes |
| `proxyMultipart` | yes | no | yes |
| `storedChecksums` | opt-in | no | opt-in |
| `conditionalWrites` | opt-in | no | opt-in |
| `listObjects` | yes | no | yes |

The shared multipart methods, including `signMultipartUploadPartUrl`, require S3
credentials and otherwise reject with `STORAGE_CAPABILITY_UNSUPPORTED`.
For partial binding implementations, proxy multipart requires
`resumeMultipartUpload` returning an upload whose `uploadPart` accepts a
readable stream. Listing requires `list`.

### Resuming across Worker requests

Use `proxyMultipart` for the entire upload to keep it on the binding, even
when credentials are available. Each step can use a fresh adapter.

```ts
const storage = createR2StorageAdapter({ binding: env.BUCKET });
const upload = storage.proxyMultipart!;
const key = 'archives/backup';
const { uploadId } = await upload.begin(key, 'application/octet-stream');

// On each part request, load key and uploadId and supply its exact byte count.
const part = await upload.putPart(key, uploadId, partNumber, request.body!, bytes);
// Save { partNumber, etag, size } under (key, uploadId, partNumber).

// On the final request, load the saved parts in ascending part-number order.
await upload.complete(key, uploadId, parts);
// To abandon an unfinished upload, call await upload.abort(key, uploadId).
```

Parts can arrive in any order. Retrying a number replaces that part. Keep
the latest successful receipt for each number. The [Workers binding](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#r2multipartupload-definition)
has no operation to list uploaded parts. Check the expected total yourself
before completing, since an omitted final part is indistinguishable from a
shorter upload. The adapter requires 1 to 10,000 consecutive entries starting
at 1 and rejects gaps, duplicates and unsorted lists with
`STORAGE_MULTIPART_INVALID`. R2 checks the ETags and
[part sizes](https://developers.cloudflare.com/r2/objects/upload-objects/#part-size-limits).
All parts except the last must be the same size and at least 5 MiB.

Multipart completion accepts neither a SHA-256 nor a create-only condition.
Verify a whole-file digest separately when needed. The composite ETag cannot
serve as a SHA-256.

### Checked writes, reads and listing

```ts
const storage = createR2StorageAdapter({ binding: env.BUCKET, checkedWrites: true });
await storage.putObject!({
  key, body: request.body!, bytes, contentType: 'application/octet-stream',
  sha256: expectedHex, ifAbsent: true,
});
const stat = await storage.statObject({ key });
const { body, sha256 } = await storage.getObject!({ key, range: { start: 0, endInclusive: 99 } });
const page = await storage.listObjects!({ prefix: 'archives/', limit: 100 });
if (page.cursor !== undefined) {
  const next = await storage.listObjects!({ prefix: 'archives/', cursor: page.cursor, limit: 100 });
}
```

`putObject` requires a known length. Without `checkedWrites`, the
binding receives byte arrays through the same bounded upload path as
`openUploadStream`. With `checkedWrites`, the adapter streams a single R2
put. Both `sha256` (64 hex
digits) and `ifAbsent` require a binding explicitly configured with
`checkedWrites: true`. Without it, those options fail before storage is called.
R2 rejects a digest mismatch before
committing the write. A failed `If-None-Match: *` condition rejects with
`STORAGE_PRECONDITION_FAILED` and leaves the existing object intact.
`putObject`, `statObject` and `getObject` return the stored `sha256` in
lowercase hex when present. A range read reports the whole object's size
and digest alongside the requested bytes. `openDownloadStream` still returns
only the stream. Both read methods propagate binding range errors.

`listObjects` returns `{ keys, cursor? }`. Keep the prefix and pass the
opaque cursor to the next call until the cursor is absent, even if a page
has fewer keys than the limit.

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
  status. Its `Key` and `UploadId` are the object and upload the response
  names: `undefined` when it names none, `null` when that is not certain (it
  cannot be read, the response names another bucket, the response names
  something but its code cannot be read, or it names none and its code is not
  plain text). Network failures and aborts are rethrown as `fetch` raised them.
  After a `statObject` HEAD returns 404, the adapter makes one ranged GET.
  A confirmed object miss includes `Key`. A 2xx or 416 response triggers
  one more HEAD for metadata. Any other probe result preserves
  `STORAGE_NOT_FOUND` without `Key`.
- Transient failures are retried up to 3 attempts in total, each signed
  afresh, with jittered exponential backoff: network errors (including a
  response body that fails while the adapter reads it), HTTP 5xx and 429,
  S3 throttling and timeout codes (`SlowDown`, `RequestTimeout`, ...), and a
  multipart completion whose 200 response carries such an error. Other 4xx
  responses are not retried. `deleteObject` retries less: see
  [Deletes whose result is unknown](#deletes-whose-result-is-unknown).
- A multipart completion succeeds only when the response is a
  `CompleteMultipartUploadResult` document; an error document inside a 200
  response (with or without an XML namespace) is a failure.
- `openDownloadStream` returns the stored bytes. It requests
  `response-content-encoding=identity`, so an object uploaded with a
  `Content-Encoding` such as gzip is not decoded by `fetch`, and its length and
  byte ranges match `statObject`.
- Keys must be non-empty and must not contain `.` or `..` path segments
  (`STORAGE_KEY_INVALID`), because `fetch` would resolve them to another key.

### Deletes whose result is unknown

A delete that got no answer may still reach R2 later, and would then remove an
object stored under the same key in the meantime. `deleteObject` therefore
sends another request only after R2 refused the one before it. Its errors say
in `resultUnknown` what you can conclude:

| Answer to the delete | Repeated | `resultUnknown` |
| --- | --- | --- |
| HTTP 429, or a throttling code (`SlowDown`, `Throttling`, `TooManyRequests`, ...) | yes, up to `maxAttempts` | `false` |
| Network error, timeout, abort, or an error response that breaks off | no | `true` |
| HTTP 408, a 5xx without a readable throttling code, or the codes `RequestTimeout`, `InternalError` and `ServiceUnavailable` | no | `true` |
| Any other error response, such as 403 `AccessDenied` | no | `false` |

- `true`: the object may be there or gone, and the delete may still happen.
  Before you store a new object under that key, allow for a late delete.
- `false`: R2 refused every request of the call. None is still under way.
- No field: the error says nothing about the delete. For example, the key was
  invalid and nothing was sent, or a custom `fetch` threw an error that takes no
  new field. Treat it as unknown unless you can rule that out.
- When the call succeeds, none of its requests is still under way.

```ts
try {
  await storage.deleteObject({ key });
} catch (error) {
  const refused = (error as { resultUnknown?: boolean } | undefined)?.resultUnknown === false;
  // Unless `refused`, the delete may still happen.
}
```

Network errors and aborts stay the error `fetch` raised, with the field added.
Read the field only on an error of `deleteObject`. The adapter counts its own
requests: a custom `fetch` must not repeat a delete by itself.
`abortMultipartUpload` keeps its retries, because its upload ID is never used
again. With a Workers binding, `deleteObject` makes one call and its errors
carry no `resultUnknown`.

## S3 API options

| Option | Purpose |
| --- | --- |
| `endpoint` | Override the API endpoint, e.g. a local S3-compatible server for tests. |
| `region` | SigV4 region; defaults to `auto`. |
| `fetch` | Custom `fetch` implementation. |
| `retry` | `{ maxAttempts, baseDelayMs, maxDelayMs }`; defaults `3`, `100`, `20000`. `maxAttempts: 1` disables retries. `deleteObject` repeats only a refused request. |

## Tests

`npm test` runs the Node suite and a workerd suite. The workerd suite bundles a
Worker with wrangler, asserts from the esbuild metafile that no `@aws-sdk`
module is included, and tests a native R2 binding in Miniflare. Set `STORAGE_R2_S3_ENDPOINT`,
`STORAGE_R2_S3_BUCKET`, `STORAGE_R2_S3_ACCESS_KEY_ID` and
`STORAGE_R2_S3_SECRET_ACCESS_KEY` to also run the conformance and round-trip
suites against an S3-compatible server such as MinIO (see
`.github/workflows/storage-r2-minio.yml`).
