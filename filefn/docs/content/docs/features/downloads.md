---
title: Downloads
description: How filefn returns signed download URLs, proxies download bytes, and handles version-targeted downloads.
---

# Downloads

The download feature is always on. It owns:

- `GET /:fileId/download` — signed URL or proxy URL for the current version.
- `GET /:fileId/versions/:versionId/download` — signed URL for a specific version.
- `GET /proxy/files/:fileId/download` — stream bytes through filefn (always proxy).
- `GET /proxy/files/:fileId/versions/:versionId/download` — stream a specific version.

## Two modes (server-side)

If the storage adapter supports `getSignedUrl`, downloads return:

```json
{
  "ok": true,
  "data": {
    "url": "https://cdn.example.com/report.pdf?<signed-query>",
    "fileName": "report.pdf",
    "mimeType": "application/pdf"
  }
}
```

The client follows `url` with a `GET` and gets bytes from the storage backend. filefn never touches them.

If the adapter doesn't support signed URLs, `downloadUrl()` returns a path
such as `/proxy/files/:fileId/download`. Append it to the FileFn mount:
with a client base URL of `https://app.example.com/filefn`, fetch
`https://app.example.com/filefn/proxy/files/:fileId/download`. FileFn streams
the bytes from storage.

`/proxy/...` routes are also useful when:

- you want filefn to apply Content-Disposition / Content-Type rules
- you want filefn to log every download (vs. silent CDN fetches)
- you want to enforce per-download accounting that the storage backend can't see

## TTL

`signedUrlTtlSeconds` (default 15 minutes) controls signed-URL lifetime. The download endpoint mints a fresh URL on every call — clients shouldn't cache them past `expiresAt`.

## Headers

Pass headers through the descriptor when the storage backend requires them:

```json
{
  "url": "...",
  "headers": { "X-Custom-Origin": "filefn" }
}
```

The bundled clients merge these into the `GET` automatically.

## Response headers on proxied bytes

The `/proxy/...` routes (files, versions, share links and artifacts) serve the type the uploader declared, so FileFn adds headers that keep a browser from running uploaded content on your origin:

- `Content-Disposition: inline` only for types that cannot run script: PNG, JPEG, GIF, WebP, AVIF, BMP, PDF, plain text and common audio and video. Every other type, including HTML and SVG, is `attachment`, with the stored file name, and is served as `application/octet-stream`.
- `X-Content-Type-Options: nosniff` on every response.
- `Content-Security-Policy: sandbox; default-src 'none'; ...` on every response except PDF, which browsers' PDF viewers refuse to render under `sandbox`.

Signed URLs always carry an explicit response content type: the type itself for the types above, `application/octet-stream` for any other, so the storage domain downloads those instead of rendering them. A stored type that is not one well-formed media type (for example a comma-separated list) is treated as unsafe. Render descriptors give such files, SVG included, no image preview: the thumbnail and preview intents return a placeholder instead of the original.

Serving downloads from a separate origin (a dedicated download domain or the storage provider's) is still the stronger option when users upload arbitrary files.

## Mounting downloads in your own routes

When your app serves downloads from its own routes instead of FileFn's router, mount them with `createDownloadMount` from `@filefn/server`. Pass it `fileFn.services.downloads`, which uses the same storage, policies and access checks as FileFn's router. The mount returns two handlers that answer with standard `Response` objects, so they run on Node and Workers alike:

```ts
import { createDownloadMount } from "@filefn/server";

const downloads = createDownloadMount({
  files: fileFn.services.downloads,
  // Where your app routes proxied bytes; `proxy` gets the disposition back.
  proxyUrl: (fileId, versionId, disposition) =>
    `/files/${encodeURIComponent(fileId)}${versionId ? `/versions/${encodeURIComponent(versionId)}` : ""}/raw?disposition=${disposition}`,
  // Leave false unless your signer is known to serve downloads safely from an
  // origin isolated from your app while honouring FileFn's signed response
  // content type (`signedDownloadConstraints`).
  signerGuaranteesSafeHeaders: false,
  // Leave false unless your signer also enforces `Content-Disposition: attachment`
  // for attachment downloads (FileFn signs only `responseContentType`).
  signerEnforcesAttachment: false,
  // Optional. Receives controlled fields and messages only, with no credentials.
  onDiagnostic: (diagnostic) => logger.info("filefn.download", diagnostic),
});

// Generated here for your logs, never taken from a request header.
const correlationId = crypto.randomUUID();

// Build the full authorization context from the verified session, including
// tenant and roles used by FileFn's built-in and custom authorizers.
const ctx = {
  principalId: session.userId,
  tenantId: session.tenantId,
  roles: session.roles,
  requestId,
};

// GET /files/:fileId/download?disposition=inline|attachment
const descriptor = await downloads.describe({ fileId, ctx, disposition, requestId, correlationId });

// GET /files/:fileId/raw?disposition=inline|attachment
// GET /files/:fileId/versions/:versionId/raw?disposition=inline|attachment
// Pass the version ID from the route, or undefined on the current-version route.
const bytes = await downloads.proxy({ fileId, versionId, ctx, disposition, requestId, correlationId });
```

The `url` in a mount descriptor is whatever your `proxyUrl` returned, or a signed storage URL. The `proxyUrl` above returns a path from the root of your origin, so resolve it as is. Do not prepend FileFn's base path, which only the paths returned by FileFn's own router (`/proxy/...`) need:

```ts
const { data } = await (await fetch(`/files/${fileId}/download`)).json();
const target = new URL(data.url, location.origin); // not `${fileFnBase}${data.url}`
```

Build `ctx` from the session your app has verified, never from values in the request, and include the tenant binding and any roles your authorizer checks. The handlers behave as follows:

- **Rate limits.** The mount and `services.downloads` do not apply FileFn's download rate limits: `rateLimit.limits.download` and `rateLimiter` are enforced only by FileFn's own router. To keep a limit on downloads you serve from your routes, apply your own rate limiting to both the `describe` and the `proxy` route. See [Rate limiting](https://filefn.com/docs/features/rate-limiting).
- **Version check.** Before anything is signed or streamed, `describe` and `proxy` authorise the caller and check that the requested version (the current one when none is named) exists for that file. A missing version, or a `getVersion` record for another file or version, is a `404`. This also covers a custom `DownloadMountFiles` implementation: the mount passes the ID of the version it checked to `getDownloadUrl` and `getDownloadStream`, which must serve exactly that version. Only an omitted version selects the current one. For a proxy URL that omits the version, `proxy` resolves and checks the current version when the URL is fetched.
- **Descriptors.** `describe` answers with the same envelope as `GET /:fileId/download`: `{ ok: true, data: { url, headers? }, requestId }`. Every descriptor is sent with `Cache-Control: no-store`, whether it is signed or points at your proxy, because either URL may carry a credential. A custom `DownloadMountFiles` implementation must return `{ source: 'signed', fileId, versionId, url, headers? }` or `{ source: 'proxy' }` from `getDownloadUrl` (`source` is omitted from HTTP responses); a result without `source`, a signed result with missing or different IDs, or a blank address is refused with a `500`. Its `getVersion` must authorise the caller and return the `fileId` and `versionId` of an existing version, and `canStream`.
- **Unsafe signing and attachment fallback.** Unless `signerGuaranteesSafeHeaders` is set, every `describe` call (both default `attachment` and `inline`) points at your proxy route without signing. Even with `signerGuaranteesSafeHeaders: true`, omitted and explicit `attachment` requests still point at your proxy route unless `signerEnforcesAttachment: true` is also set, because FileFn signs with only `responseContentType` and not `Content-Disposition: attachment`. When storage cannot sign, the descriptor also points at your proxy route. Before issuing any proxy descriptor, the mount also checks that the version's storage target can stream it. If the target can only sign and signing is ruled out, `describe` answers `500 FILEFN_DOWNLOAD_UNAVAILABLE` instead of a URL that cannot work.
- **Proxied bytes.** `proxy` sends the headers listed above (`nosniff`, a sandboxing CSP, `application/octet-stream` for unsafe types). Every response is an `attachment` unless the caller asks for `inline` *and* the type is inline-safe. HTML and SVG are always attachments. A custom `getDownloadStream` must return the `fileId` and `versionId` of the bytes it opened. If either ID is missing or different, the mount answers `500 FILEFN_DOWNLOAD_UNAVAILABLE` and cancels the stream before returning any file bytes. The mount checks the reported IDs. It cannot detect a source that reports the right IDs but hands over different bytes.
- **Failures.** A known FileFn error keeps its status and code with a controlled message. Any other failure, such as a storage or signer error, becomes `500 FILEFN_DOWNLOAD_UNAVAILABLE` with a generic message. Failures omit raw storage errors, signed URLs and credentials from error responses, stream errors and diagnostics. Mid-stream storage errors terminate the response body and emit a failure diagnostic. Cancelling the response body cancels the storage stream. Both synchronous throws and asynchronous rejections from `onDiagnostic` are isolated so the response is unchanged.
- **Diagnostic identifiers.** Diagnostics carry your `correlationId`, never the caller's `requestId`, which is only echoed in descriptor and error bodies. Until authorization confirms both IDs, diagnostics redact the supplied file and version IDs. After authorization, only IDs made up of letters, digits, underscores or hyphens within the supported length are reported.

## Authorization

`auth.resolveSession` is required for `private` and `shared` files. The default `Authorizer` checks ownership and grants. See [Visibility](https://filefn.com/docs/core-concepts/visibility) for the matrix.

`public` files don't require auth. Their download URLs may include a long-lived signed URL or a CDN URL with no signature at all (depending on adapter config).

## Filenames

filefn doesn't rewrite the filename you uploaded. Proxied downloads send it in `Content-Disposition`, and browsers prefer that header over an `<a download>` attribute, so to save a file under a different name (e.g. `Report - Acme Corp.pdf`), fetch it and save the blob:

```ts
const url = await client.downloadUrl(fileId);

// This is for FileFn's own router. Resolve URLs from your own download
// mount with new URL(url, location.origin).
// A proxied download URL is relative to where FileFn is mounted (the client's
// baseUrl, e.g. "/files"); a signed storage URL is absolute.
// Your client's baseUrl without a trailing slash ("" for a root mount).
const fileFnBase = "/files".replace(/\/+$/, "");
const target = new URL(url.startsWith("/") ? `${fileFnBase}${url}` : url, location.href);

// Send cookies only to your own origin (a proxied download); a signed storage
// URL needs no credentials and its CORS rules may refuse them.
const sameOrigin = target.origin === location.origin;
const response = await fetch(target, { credentials: sameOrigin ? "include" : "omit" });
if (!response.ok) throw new Error(`Download failed: ${response.status}`);
const objectUrl = URL.createObjectURL(await response.blob());
const a = document.createElement("a");
a.href = objectUrl;
a.download = `Report - ${myAppContext.orgName}.pdf`;
a.click();
URL.revokeObjectURL(objectUrl);
```

## See also

- [Versions](https://filefn.com/docs/features/versions) — version-targeted downloads.
- [Share links](https://filefn.com/docs/features/share-links) — tokenised downloads for unauthenticated recipients.
