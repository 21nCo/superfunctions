---
title: Visibility
description: How filefn enforces public, private, and shared file access.
---

# Visibility

Visibility is a per-policy flag that controls who can fetch a file's bytes:

- `public` — anyone with the file URL can download.
- `private` — only the owner (or a principal with a matching grant) can download.
- `shared` — same enforcement as `private`, with a UI hint that explicit sharing is expected.

Visibility also decides what `GET /` with the built-in read rules lists files in descending order of `updatedAt` and ascending order of file ID, using the database's collation. SQLite, D1, the memory adapter and a Postgres `C` collation put `file_B` before `file_a`. A Postgres locale collation such as `en_US` puts `file_a` first. The built-in rules list:

- public files of the caller's tenant, and shared files of the caller's tenant when the caller has one;
- the caller's own files in their tenant (a guest owns nothing);
- files named by the caller's unexpired read grants, including tenant grants.

A caller without a tenant matches files without one. A guest (no principal or the shared `anonymous` principal) lists only public files in that tenant scope. Shared files and files granted to a guest remain readable by ID under the read rules. A public file in another tenant remains downloadable by its URL.

FileFn queries about one page of rows per built-in rule. It queries grant candidates in chunks of up to 90 file IDs and loads more rows as needed. It checks grants again after reading the file rows, so a revoked grant cannot by itself put a file in the page. It merges rows in database order, asking the database to order tied heads or heads with different timestamp forms when needed.

If the store matches a row that FileFn's exact rules reject, or a grant is revoked, FileFn skips the row. At `listScanLimit` rejected rows (default 500), the page ends early. With a `listCursorKey`, FileFn returns a cursor that resumes after the rejected row even if that row has since been deleted. Without a key, a short page can continue from its last listed file. An empty page without a key ends pagination because it has no authorized position to return.

Set `listCursorKey` to a secret of at least 32 bytes on each instance serving the same list. A sealed cursor starts with `lc1.` and uses AES-256-GCM to protect the position and bind it to the caller's principal and tenant. A modified cursor, a different caller, or a rotated key causes listing to start over. Follow `nextCursor` even after a short or empty page.

`getSchema()` version 2 adds indexes for these reads (`<namespace>_files_tenant_list_idx` and `<namespace>_files_owner_list_idx`). To add the indexes to an existing database, run `superfunctions generate` and apply the migration. The SQLite, D1 and Postgres indexes serve the keyset order. MySQL's generated text-prefix indexes can require a sort of matching rows.

Four-digit UTC ISO timestamps such as `2026-03-20T12:00:00.123Z` sort chronologically. The database collation determines the relative order of other stored timestamp forms, including Python's `2026-03-20T12:00:00.123456+00:00` and `2026-03-20T12:00:00+00:00`. A continuation uses the stored values, so it advances in the same order as the query.

A custom `authorizer` uses the existing listing path. It evaluates the files and the caller's grants before sorting and paging.

Built-in listing accepts the existing tuple cursor and a bare file ID the caller can list. A cursor with control characters, an oversized file ID or timestamp, or a bare ID that does not exactly match a listable file starts the list over. A cursor issued mid-tie by an earlier version may skip a file once if its file-ID order differs from the database collation.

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
