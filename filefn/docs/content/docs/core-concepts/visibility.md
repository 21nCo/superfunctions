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

`GET /` lists files newest first by `updatedAt`, then by file ID in the order the database sorts that column, and pages with `nextCursor`. SQLite, D1, the memory adapter and a Postgres `C` collation sort file IDs in code-unit order (`file_B` before `file_a`); a Postgres locale collation such as `en_US` sorts `file_a` first. With the built-in read rules (no custom `authorizer`), it lists:

- public files of the caller's tenant, and shared files of the caller's tenant when the caller has one;
- the caller's own files in their tenant (a guest owns nothing);
- files named by the caller's unexpired read grants, including tenant grants.

A caller without a tenant matches files without one. A guest (no principal, or the shared `anonymous` principal) lists only public files: those of its tenant, or those without a tenant when it has none. Shared files and grants, including grants to `anonymous` or to the guest's tenant, are not listed to a guest; they stay readable by ID as before. A public file of another tenant stays downloadable by its URL but is not listed. The database query applies these rules, so a request reads about one page of rows per rule plus the caller's grants, however large the store is, including when many files share one `updatedAt` (as a bulk import with one `createdAt` leaves them). Grants are read 90 file IDs per query; each such query first reads two rows and reads more only as its files enter the page, so a caller with many grants costs about two rows per 90 grants per request. The query pages by `(updatedAt, fileId)`. When files of different rules share one `updatedAt`, FileFn reads those file IDs back in the database's order in one query (per 90 such files, file IDs only), so paging reaches every file once under any collation. The same read shows which of them are still there: if one was deleted in the meantime, FileFn drops it and reads that rule on before choosing. A file listed only because of a grant is listed once FileFn reads, after reading the file's row, that the grant still exists (two queries per 90 such files: grants to the caller, grants to its tenant). So a grant to a file that was deleted and created again under the same ID, by another owner, doesn't list the new file. Such a row is skipped like the rows below; it counts toward `listScanLimit` only with a `listCursorKey`, so no cursor names it in clear. If the store's comparison is looser than FileFn's (a case-insensitive collation, say), rows it matches that the rules don't are skipped; at the `listScanLimit`-th such row a request ends the page and returns a `nextCursor` that resumes after that row. With a `listCursorKey` that cursor is sealed (see below); without one it names that row's `updatedAt` and file ID in clear, which only such a store can produce.

`getSchema()` (schema version 2) declares indexes for these reads (`<namespace>_files_list_idx`, `<namespace>_files_tenant_list_idx` and `<namespace>_files_owner_list_idx`). On SQLite, D1 and Postgres each read walks one of them in order, so the database doesn't sort. MySQL is the exception: the generated schema indexes text columns by a prefix, which can't serve the order, so MySQL sorts the matching rows. To add them to an existing database, run `superfunctions generate` and apply the migration it writes, which creates the three indexes.

With a custom `authorizer`, FileFn asks `authorizer.canRead` (and the caller's grants) about each file in list order, at most `listScanLimit` files per request (default 500). A file the authorizer denies is listed through a grant once a grant read after its row confirms the grant still exists, as above; otherwise it counts as a denied file. When it reaches the limit before the page is full, the response holds the files found so far and a `nextCursor`: keep paging until `nextCursor` is absent, even after a short or empty page. Every request resumes by the `(updatedAt, fileId)` position, so it reads at most about `listScanLimit` plus a page of rows, however many files share one `updatedAt`, and deleting files between pages never makes a later page skip one. Looking up the file a bare file-ID cursor names counts as one of those files, whether or not it exists or the caller can read it. When that lookup uses the whole limit, the page is empty and its `nextCursor` names that file when the caller can read it, or otherwise starts the list from the beginning without naming any file.

A custom `authorizer` requires a `listCursorKey` (at least 32 bytes; `createFileFn` throws without it). When the last file a request scanned is one the caller can read, the cursor names it as usual. When it is one the caller can't read, the cursor carries that file's position encrypted and authenticated with AES-256-GCM (Web Crypto, a key derived from `listCursorKey`) and bound to the caller's tenant and principal. Such a cursor starts with `lc1.`, reveals nothing about the file, and resumes only for the same caller on a server with the same key; anyone else, a changed cursor, or a server with another key lists from the start. Keep the key secret and the same on every instance that serves one list; rotating it makes outstanding sealed cursors list from the start.

FileFn lists in the order the database sorts the stored `updatedAt` and file ID columns. The UTC ISO form the TypeScript server writes (`2026-03-20T12:00:00.123Z`) sorts by time under any collation. A row written in another valid form, such as the Python server's `2026-03-20T12:00:00.123456+00:00` or `2026-03-20T12:00:00+00:00`, sorts among rows of the same second as the database's collation orders those strings (byte order puts `+` before `.`, ICU and UCA collations the reverse), so it can list just before or after rows from the same moment. Every page resumes after the stored values of the row it ended on, in the database's order, so paging still reaches each file once.

Cursors from earlier versions, including a bare file ID, still work. A cursor that names a file ID or `updatedAt` with a control character, a file ID longer than 256 characters, or (as a bare file ID) no file with exactly that ID lists from the start, as an unknown cursor always has.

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
