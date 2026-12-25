# @filefn/client

Browser client for FileFn uploads, file reads and offline (OPFS) staging.

```sh
npm install @filefn/client
```

```ts
import { createFileFnClient } from '@filefn/client';

const files = createFileFnClient({ baseUrl: 'https://api.example.com/files' });

const upload = files.uploadFile({ policy: 'avatars', file });
upload.onProgress((p) => console.log(p.bytesUploaded, '/', p.bytesTotal));
const { fileId, versionId } = await upload.done();
```

## Transport options

`createFileFnClient` takes the same transport options as `@datafn/client`:

| Option | Default | Purpose |
| --- | --- | --- |
| `fetch` | global `fetch` | Fetch implementation used for every request: upload init, part sign, part upload, part and upload complete, status, file and artifact reads, delete, and offline sync replay. |
| `credentials` | `'same-origin'` | `RequestCredentials` mode for requests sent to FileFn. |
| `getAuthHeaders` | none | Headers added to every request sent to FileFn. Called for each request and each retry attempt. |

When `fetch` and `getAuthHeaders` are both given, the headers from `getAuthHeaders` are merged onto every request that fetch sends to FileFn (storage part uploads never get them; see [Part uploads](#part-uploads)). Request-specific headers (the JSON `Content-Type`, signed part headers, `x-upload-session-token`) are applied after them and replace an auth header with the same name in any letter case. Leaving out every option keeps the previous behavior: the global `fetch` with `same-origin` credentials.

The injected `fetch` is called without a `this` binding, so `window.fetch` can be passed directly. If no `fetch` is given, the global `fetch` is looked up when each request is sent.

### Session cookies with a CSRF header

```ts
const files = createFileFnClient({
  baseUrl: 'https://api.example.com/files',
  credentials: 'include', // send the session cookie to a cross-origin API
  getAuthHeaders: () => ({ 'x-csrf-token': readCsrfToken() }),
});
```

A cross-origin API must answer CORS requests with `Access-Control-Allow-Credentials: true`, set `Access-Control-Allow-Origin` to your app's explicit origin (browsers reject `*` for credentialed requests), and allow the CSRF header.

### Bearer token

```ts
const files = createFileFnClient({
  baseUrl: 'https://api.example.com/files',
  getAuthHeaders: async () => ({ Authorization: `Bearer ${await session.getAccessToken()}` }),
});
```

### Custom fetch

```ts
const files = createFileFnClient({
  baseUrl: '/api/files',
  fetch: (input, init) => appFetch(input, init), // e.g. tracing, a test double, or a platform fetch
});
```

### Part uploads

A part URL returned by the sign endpoint is sent through the same `fetch`:

- A proxy upload URL under `baseUrl` (a root-relative path, which is appended to `baseUrl`, or an absolute URL with the same origin and path prefix) is a FileFn request. Dot segments (`..`, including `%2e%2e`) are resolved before this check, so a path that climbs out of `baseUrl` is not a FileFn request. It gets the `getAuthHeaders` headers and the configured `credentials`. A `baseUrl` of `'/'` or `''` means the page origin root, so every same-origin path is under it.
- Any other URL (for example an R2 bucket presigned URL, or a protocol-relative `//host/...` URL, which is sent to that host) gets only its signed headers and the upload session token, with `credentials: 'omit'`. Your auth headers and cookies are never sent to storage.

In a browser, `baseUrl` and the part URL are resolved against the document base URL (which follows `<base href>`), or the location in a worker, the same way `fetch` resolves them. The part request is sent to that resolved absolute URL, so the URL that is checked is the URL that is requested. Outside a browser the part URL is sent as given.

### Offline replay

With `offline: { enabled: true, partition, currentPrincipal, getAuthHeaders }`, uploads staged while offline are replayed by the client that runs the sync. `createFileFnClient` captures the resolved `baseUrl`, any supplied `fetch`, the retry options and `offline.partition` at construction. Without a supplied `fetch`, replay uses the global `fetch` at request time. The client shallow-copies `offline.queue` at construction and reads nested limits when the queue opens. It also captures the `offline.currentPrincipal` and `offline.getAuthHeaders` callbacks. Those callbacks should read live session state each time they run so replays use the current principal and fresh credentials for the bound partition.

Replays run only while `currentPrincipal` reports the partition's principal. It must answer from local state without a network request. On each attempt, the built-in uploader calls `offline.getAuthHeaders(principal)` for API requests and for part PUTs on the same origin at or under `baseUrl`. It checks the principal before and after that callback. A presigned storage PUT on another origin or outside the base path uses its signed headers and skips the callback. The built-in uploader checks the principal immediately before sending every request, including those storage PUTs, and sends no cookies (`credentials: 'omit'`). Return a bearer or session token issued for the partition's principal, or supply `offline.uploader` if your app uses cookie sessions. The client's top-level `getAuthHeaders` is for online requests. Auth headers are never written to OPFS, so a client created after a page reload can replay a staged upload with fresh credentials.

The built-in uploader requires `@filefn/server` 0.8.1 or later with replay scope confirmation. Every replay `upload/init`, starting with the first, sends the pinned scope for the server account the partition expects. `offline.replayAccount(principal)` can specify that account, which defaults to the partition principal's `principalId` and `tenantId`. The server refuses credentials that resolve to no account, `anonymous` or another account before allocating a session. The client requires the init response to return a `replayScope` matching the pinned scope. If the server does not confirm that scope, the generation stays provisional under the same idempotency key and the client sends no upload parts.

A successful init response without scope confirmation counts toward `maxUploadAttempts`. If the generation reaches `retry-limit`, call `queue.reconcile(entryId, generation)` after upgrading the server. The next replay uses the same key.

### Offline queue

Offline uploads go to a durable OPFS queue bound to `offline.partition` (a service and a user or guest namespace you trust). Each staged generation of an entry can be held, verified and published through your hooks, and stays provisional until publication is confirmed; tabs coordinate through `navigator.locks` (or `offline.queue.coordinator`), and without either the queue refuses durable work. Supply `offline.currentPrincipal` so queued work runs only while your credentials act for the partition's principal, and call `client.dispose()` on logout or account switch. Unscoped uploads staged by 0.4 and earlier are never replayed automatically; see `OfflineQueue.migrateLegacyUpload`.

`upload/init` sends the idempotency key in the `x-idempotency-key` header. A replay of a completed session is reconciled from the stored file without uploading parts again; an expired or aborted one starts again under a fresh key.

## Bounded download descriptors

`downloadDescriptor` returns a file's download URL and the headers the download needs, without downloading the file:

```ts
const controller = new AbortController();
const descriptor = await files.downloadDescriptor('file_123', {
  versionId: 'version_456', // optional; without it FileFn picks the current version
  signal: controller.signal,
  timeoutMs: 10_000,
  maxResponseBytes: 65_536,
});
// descriptor: { url: string; headers?: Record<string, string> }
```

The method only returns instructions and never fetches the destination. The URL is either an absolute URL starting with `http://` or `https://` (for example a presigned storage URL, used as it is) or a root-relative FileFn proxy path such as `/proxy/files/...`; any other form is refused. A proxy path is relative to where FileFn is mounted, not to the origin, so append it to your `baseUrl` the way part uploads do: with `baseUrl: 'https://api.example.com/files'`, `/proxy/files/f1/download` is fetched from `https://api.example.com/files/proxy/files/f1/download`. Apply your own destination and credential policy before downloading bytes, and treat returned headers and signed URLs as secrets.

Limits and behavior:

- One request, no retries. Redirects are refused, not followed.
- A deadline (default 10 seconds, at most 2,147,483,647 ms) covers `getAuthHeaders`, the response headers and the body. On timeout or abort the request is cancelled and the response reader is released before the promise settles, even when a custom `fetch`'s body stream ignores the signal. A `getAuthHeaders` callback cannot be forcibly stopped, but if it finishes after the deadline (synchronously or not) no request is sent. The promise settles at the deadline even if a custom `fetch` never answers; that request itself is cancelled only if the `fetch` honors `AbortSignal`, and a response that arrives late is discarded. A result or refusal completed after the deadline is reported as the timeout.
- The response body is limited to 64 KiB by default (at most 16 MiB).
- Descriptor headers are limited to 64 entries and 16 KiB of UTF-8 names and values; the URL to 16,384 characters.
- File and version IDs are sent as one raw path segment, because server routes do not percent-decode IDs. They must be 1-1,024 visible ASCII characters, without `/`, `\`, `?`, `#`, the characters some URL parsers percent-encode (`"`, `<`, `>`, `` ` ``, `{`, `}`, `^`) or a dot segment. Custom IDs such as `report:2026+final` are sent as they are; any other ID is refused before a request is made.
- A non-2xx answer throws `FileFnHttpError` with its status; its body is discarded unread. An error from `getAuthHeaders` becomes the generic error, even when it carries a status. Errors never include provider bodies, authentication errors or descriptor values.
- A success envelope must follow the same rules as the client's other FileFn answers: an `ok` other than `true`, an `error` member, or a payload carrying either, is refused.

`downloadUrl` and `downloadArtifact` keep their behavior and do not take these bounds.

## Download descriptor cache

`createDownloadDescriptorCache` is an opt-in, in-memory cache for download descriptors. Entries belong to one signed-in scope (authority, principal, tenant and session generation) and are dropped, along with loads still running, when that scope changes.

```ts
import { createDownloadDescriptorCache } from '@filefn/client';

const descriptors = createDownloadDescriptorCache({
  getScope: () => session.current && {
    authority: 'https://api.example.com/files',
    principalId: session.current.userId,
    tenantId: session.current.tenantId,
    sessionGeneration: session.current.generation, // changes on every sign-in, sign-out or switch
  },
  subscribeScope: (onChange) => session.subscribe(onChange),
  getAuthHeaders: () => ({ Authorization: `Bearer ${session.current.accessToken}` }),
  defaultTtlMs: 60_000, // how long your server's signed URLs stay valid
});

const descriptor = await descriptors.resolve({ fileId: 'file_123', versionId: 'version_456', intent: 'preview' });
```

With `getAuthHeaders` alone the cache loads through `downloadDescriptor`. To load another way, pass `resolve` in the options, or a loader as the second argument of `resolve`:

```ts
const descriptor = await descriptors.resolve(request, async ({ scope, fileId, versionId, variant, intent, signal }) => {
  // Use these values, not `request`: they are the ones the descriptor is cached under.
  const answer = await loadDescriptor({ fileId, versionId, variant, intent }, { signal });
  return { descriptor: answer.descriptor, authenticatedScope: scope, expiresAt: answer.expiresAt };
});
```

Report as `authenticatedScope` the scope your server authorized; pass the requested `scope` back only when the request was authenticated as it. Otherwise configure `verifyBinding`.

Limits and behavior:

- A resolver always returns `{ descriptor }`, with `authenticatedScope`, `expiresAt` and `ttlMs` as the only other fields. They must be the object's own fields; inherited ones are ignored. A bare descriptor is refused, and so is an answer with any other field (a `traceId`, for example), because the two could not be told apart safely.
- `getScope` must only report the scope. If a change is announced through `subscribeScope` while it runs, its result is discarded and it is called again, at most three times in all. A `getScope` that announces a change on every call signs the cache out, and the lookup fails.
- Descriptors must be plain data: primitives, arrays, plain objects and dates, with enumerable string-named fields only. Anything else is refused. The cache makes its own copies, so changing a returned descriptor never changes the cached one.
- A request without a `versionId` or `variant` means the current version. It is loaded every time and never cached.
- Without `expiresAt`, `ttlMs`, `defaultTtlMs` or `maxTtlMs` a descriptor is delivered once and not reused.
- A custom descriptor type needs its own `validate`; the default keeps only `url` and `headers`.
