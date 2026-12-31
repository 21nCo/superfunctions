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

## Authorization

`auth.resolveSession` is required for `private` and `shared` files. The default `Authorizer` checks ownership and grants. See [Visibility](https://filefn.com/docs/core-concepts/visibility) for the matrix.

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

- [Versions](https://filefn.com/docs/features/versions) — version-targeted downloads.
- [Share links](https://filefn.com/docs/features/share-links) — tokenised downloads for unauthenticated recipients.
