---
title: Visibility
description: How filefn enforces public, private, and shared file access.
---

# Visibility

Visibility is a per-policy flag that controls who can fetch a file's bytes:

- `public` — anyone with the file URL can download.
- `private` — only the owner (or a principal with a matching grant) can download.
- `shared` — same enforcement as `private`, with a UI hint that explicit sharing is expected.

Visibility also decides what `GET /` lists; see [Listing](#listing) below.

## Public

Public files have download URLs that don't require authentication. The actual transport depends on the storage adapter:

- S3 / GCS / Azure / R2 with public buckets — the download URL is the bucket URL (or a CDN URL on top).
- Adapters with private buckets — the URL is a long-lived signed URL.
- Local / proxy — the URL hits filefn's `/proxy/files/:fileId/download`, which streams from storage.

`public` does not skip the policy check on upload. A 5 GB file uploaded under `public-image` still has to fit `maxSizeBytes`.

## Private

Private files require:

- a session cookie / bearer token that resolves to the file's `ownerId`
- or a matching grant (when grants are enabled)
- or a valid share-link token

`/:fileId/download` returns `FILEFN_FORBIDDEN` for any other caller.

## Shared

`shared` enforces the same rules as `private`. The label exists for clients that want to surface "this file is shareable" in their UI without re-deriving it from grants. The kernel does not branch on `shared` differently from `private`.

## Listing

`GET /` lists files newest first by `updatedAt`, then by file ID in code-unit order (so `file_B` comes before `file_a`), and pages with `nextCursor`. With the built-in read rules (no custom `authorizer`), it lists:

- public files of the caller's tenant, and shared files of the caller's tenant when the caller has one;
- the caller's own files in their tenant (a guest owns nothing);
- files named by the caller's unexpired read grants, including tenant grants.

A caller without a tenant matches files without one, so a guest lists the public files that have no tenant. A public file of another tenant stays downloadable by its URL but is not listed. The database query applies these rules, so a request reads about one page of rows per rule (grants are read 90 file IDs per query) plus the caller's grants, however large the store is, including when many files share one `updatedAt` (as a bulk import with one `createdAt` leaves them). The query pages by `(updatedAt, fileId)` and relies on the store comparing file IDs in code-unit order, which SQLite, D1, the memory adapter and a Postgres `C` collation do. If the store's comparison is looser than FileFn's (a case-insensitive collation, say), rows it matches that the rules don't are skipped; after `listScanLimit` such rows a request returns what it has and a `nextCursor`.

`getSchema()` declares indexes for these reads (`<namespace>_files_list_idx`, `<namespace>_files_tenant_list_idx` and `<namespace>_files_owner_list_idx`); regenerate and apply your migrations to add them.

With a custom `authorizer`, FileFn asks `authorizer.canRead` (and the caller's grants) about each file in list order, at most `listScanLimit` files per request (default 500). When it reaches the limit before the page is full, the response holds the files found so far and a `nextCursor`: keep paging until `nextCursor` is absent, even after a short or empty page. Files that share one `updatedAt` are scanned together, so such a cursor records how far the scan got (a timestamp), not the ID of a file the caller cannot read. Only a group of files sharing one `updatedAt` that is larger than the whole limit is split across requests; the cursor then names the last file scanned in it.

Cursors from earlier versions, including a bare file ID, still work.

## How visibility resolves at request time

```mermaid
flowchart TD
  A[Request: GET /:fileId/download] --> B{visibility}
  B -- public --> R[200 + storage URL]
  B -- private/shared --> C{principalId matches ownerId?}
  C -- yes --> R
  C -- no --> D{grants enabled?}
  D -- no --> Forbidden[403 FORBIDDEN]
  D -- yes --> E{matching grant with canRead?}
  E -- yes --> R
  E -- no --> Forbidden
```

Share-link downloads bypass the principal/grant check by carrying their own token.

## Implementation note

Visibility flows through the `Authorizer` interface. The default authorizer (`createDefaultAuthorizer`) implements the table above. Replace it (`composeAuthorizers`, custom `AuthorizerStrategy`) when you want richer rules — e.g. tenant-wide read for org admins.

## Picking the right visibility

- User avatars, public-marketing assets, app-icons → `public`.
- User-uploaded content the user later shares with one or two others → `shared` + grants.
- User-uploaded content that's strictly personal → `private`.

You can change a file's visibility after upload (via grants), but not its policy. If you need the same content under different policies, upload it twice — dedup handles the storage cost.
