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
    "url": "https://cdn.example.com/...?Signature=...",
    "fileName": "report.pdf",
    "mimeType": "application/pdf"
  }
}
```

The client follows `url` with a `GET` and gets bytes from the storage backend. filefn never touches them.

If the adapter doesn't support signed URLs, the response carries an internal `/proxy/files/:fileId/download` URL instead. The client follows that, and filefn streams bytes from storage.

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

When your app serves downloads from its own routes instead of FileFn's router, mount them with `createDownloadMount` from `@filefn/server`. It wraps `fileFn.services.files` and returns two handlers that answer with standard `Response` objects, so they run on Node and Workers alike:

```ts
import { createDownloadMount } from "@filefn/server";

const downloads = createDownloadMount({
  files: fileFn.services.files,
  // Where your app routes proxied bytes; `proxy` gets the disposition back.
  proxyUrl: (fileId, versionId, disposition) =>
    `/files/${fileId}${versionId ? `/versions/${versionId}` : ""}/raw?disposition=${disposition}`,
  // Leave unset unless your signer is known to serve the content type FileFn
  // signs for, from an origin isolated from your app.
  signerGuaranteesSafeHeaders: false,
  // Optional. Signed URLs, tokens and storage query strings are removed first.
  onDiagnostic: (diagnostic) => logger.info("filefn.download", diagnostic),
});

// GET /files/:fileId/download?disposition=inline|attachment
const descriptor = await downloads.describe({ fileId, ctx: { principalId: session.userId }, disposition, requestId });

// GET /files/:fileId/raw?disposition=inline|attachment
const bytes = await downloads.proxy({ fileId, ctx: { principalId: session.userId }, disposition, requestId });
```

Build `ctx` from the session your app has verified, never from values in the request. The handlers behave as follows:

- **Descriptors.** `describe` answers with the same envelope as `GET /:fileId/download`: `{ ok: true, data: { url, headers? }, requestId }`. A descriptor that names a signed storage URL or carries headers is sent with `Cache-Control: no-store`. A descriptor that points at your proxy is sent with `private, no-cache`.
- **Inline previews.** Unless `signerGuaranteesSafeHeaders` is set, an `inline` descriptor always points at your proxy route, and no URL is signed for it. The caller is still authorised first. When the storage can't sign at all, every descriptor points at your proxy route.
- **Proxied bytes.** `proxy` sends the headers listed above (`nosniff`, a sandboxing CSP, `application/octet-stream` for unsafe types). Every response is an `attachment` unless the caller asks for `inline` *and* the type is inline-safe. HTML and SVG are always attachments.
- **Failures.** A FileFn error keeps its status and code. Any other failure, such as a storage or signer error, becomes `500 FILEFN_DOWNLOAD_UNAVAILABLE` with a generic message. Neither the response nor the diagnostic carries a signed URL, bearer token or query string. If `onDiagnostic` throws, the response is unchanged.

## Authorization

`auth.resolveSession` is required for `private` and `shared` files. The default `Authorizer` checks ownership and grants. See [Visibility](../core-concepts/visibility) for the matrix.

`public` files don't require auth. Their download URLs may include a long-lived signed URL or a CDN URL with no signature at all (depending on adapter config).

## Filenames

filefn doesn't rewrite the filename you uploaded. Proxied downloads send it in `Content-Disposition`, and browsers prefer that header over an `<a download>` attribute, so to save a file under a different name (e.g. `Report - Acme Corp.pdf`), fetch it and save the blob:

```ts
const url = await client.downloadUrl(fileId);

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

- [Versions](./versions) — version-targeted downloads.
- [Share links](./share-links) — tokenised downloads for unauthenticated recipients.
