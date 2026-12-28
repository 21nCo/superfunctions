---
title: Visibility
description: How filefn enforces public, private, and shared file access.
---

# Visibility

Visibility is a per-policy flag that controls who can fetch a file's bytes:

- `public` — anyone with the file URL can download.
- `private` — only the owner (or a principal with a matching grant) can download.
- `shared` — the same access as `private`, with additional read access in the file's tenant under the built-in rules.

## Public

The storage adapter determines how it serves public files and whether the download URL requires a FileFn session.

- S3, GCS, Azure or R2 with public buckets use a bucket or CDN URL, which needs no FileFn session.
- Adapters with private buckets use a signed URL, which needs no FileFn session.
- Local and proxy adapters stream the bytes from storage through `/proxy/files/:fileId/download`. This route requires a FileFn session cookie or bearer token unless the host sets `auth.required` to `false`.

Upload policy checks still apply to public files. A 5 GB file uploaded under `public-image` must still fit `maxSizeBytes`.

## Private

Under the built-in rules, any of these allows access to a private file.

- A session cookie or bearer token whose authenticated principal ID matches the file's owner ID. This ownership check applies across tenants.
- A matching read grant.
- A valid share-link token presented to the share-link download endpoint.

`/:fileId/download` returns `FILEFN_FORBIDDEN` when a caller fails the file read check.

## Shared

Shared files allow the same access as private files. The built-in read rules also allow a caller in the file's tenant to download a shared file. Clients can use the label to show that a file is shareable.

## Listing

When the host omits the `authorizer` option, `GET /` uses the built-in read rules. It sorts by descending `updatedAt` and then ascending file ID, using the database's collation. SQLite, D1, the memory adapter and a Postgres `C` collation put `file_B` before `file_a`. A Postgres locale collation such as `en_US` puts `file_a` first. The built-in rules include the following files.

- public files of the caller's tenant, and shared files of the caller's tenant when the caller has one;
- the caller's own files in their tenant (a guest owns nothing);
- files named by the caller's unexpired read grants, including tenant grants.

A caller without a tenant matches files without one. A guest (no principal or the shared `anonymous` principal) lists only public files in that tenant scope. Shared files and files granted to a guest remain readable by ID under the read rules. A public file in another tenant remains downloadable by its URL. The proxy download route requires a FileFn session cookie or bearer token unless the host sets `auth.required` to `false`.

When the database adapter serves `findRelatedPage` (`@superfunctions/db` 0.4.3 or later: the memory adapter, or Drizzle on PostgreSQL) and the schema declares related paging, FileFn asks the store for one page of the files the rules allow, grants included, in one bounded read. One read does a bounded amount of work however many grants the caller holds. The store walks the files in list order and tests each against the rules, up to ten positions per file asked for, so a caller whose files lie behind many newer rows of others costs several reads before the portable reads take over. To declare it, pass `getSchemaMap({ relatedPaging: true })` as the adapter's `adapterSchema`, run `superfunctions generate-migration filefn` with the same option (it adds the two grant indexes; the generated SQL does not add the foreign key from `filePermissions.fileId` to `files.fileId` that the declaration names, and reads do not need it), and create the files list index by hand. PostgreSQL needs `CREATE UNIQUE INDEX <namespace>_files_page_idx ON <files table> (<updatedAt column> DESC, <fileId column> ASC)`, with the same collation as the columns. The store may end a read short with a position to resume from, so FileFn reads on until the page is full or `listScanLimit` positions have been looked at. At that limit the portable reads serve the request instead, because they seek the caller's own rows, so rows of other users never leave a page short or empty. A full page can be followed by an empty one, because the store reports further positions without knowing whether the caller can list them. FileFn reads the grants of the granted files it returns once more, so an ended or revoked grant cannot by itself put a file in the page.

Without that declaration, or on another adapter (SQLite, D1, MySQL, Kysely, Prisma), FileFn uses portable reads instead. It queries about one page of rows per built-in rule and grant candidates in chunks of up to 90 file IDs, loading more rows as needed. It checks grants again after reading the file rows. It merges rows in database order, asking the database to order tied heads or heads with different timestamp forms when needed. A caller with many grants costs more queries per page there, in proportion to the number of grants.

If the store matches a row that FileFn's exact rules reject, or a grant is revoked, FileFn skips the row. At `listScanLimit` rejected rows (default 500; with related paging, positions looked at), the page ends early. With a `listCursorKey`, FileFn returns a cursor that resumes after the rejected row even if that row has since been deleted. Without a key, a short page can continue from its last listed file. An empty page without a key ends pagination because it has no authorized position to return.

Set `listCursorKey` to a secret of at least 32 bytes on each instance serving the same list. A sealed cursor starts with `lc1.` and uses AES-256-GCM to protect the position and bind it to the caller's principal and tenant. A modified cursor, a different caller, or a rotated key causes listing to start over. Follow `nextCursor` even after a short or empty page.

`getSchema()` version 2 adds indexes for these reads (`<namespace>_files_tenant_list_idx` and `<namespace>_files_owner_list_idx`). To add the indexes to an existing database, run `superfunctions generate-migration filefn` and apply the migration. The SQLite, D1 and Postgres indexes serve the keyset order. MySQL's generated text-prefix indexes can require a sort of matching rows.

Four-digit UTC ISO timestamps such as `2026-03-20T12:00:00.123Z` sort chronologically. The database collation determines the relative order of other stored timestamp forms, including Python's `2026-03-20T12:00:00.123456+00:00` and `2026-03-20T12:00:00+00:00`. A continuation uses the stored values, so it advances in the same order as the query.

Built-in listing accepts the existing tuple cursor and a bare file ID the caller can list. A cursor with control characters, an oversized file ID or timestamp, or a bare ID that does not exactly match a listable file starts the list over. A cursor issued mid-tie by an earlier version may skip a file once if its file-ID order differs from the database collation.

### Listing with your own authorizer

Passing an explicit `authorizer`, including one created by `createDefaultAuthorizer`, selects the custom listing path. `GET /` then walks the files of the whole namespace in the same order as the built-in listing, newest `updatedAt` first and then by file ID in the database's collation, and returns those that `authorizer.canRead` allows or that a read grant names the caller for. A custom authorizer decides across tenants, so check `file.tenantId` in yours.

One request asks the authorizer about at most `listScanLimit` files (default 500). When it reaches that limit, the page ends with the files found so far, possibly none, and a `nextCursor`. Keep following `nextCursor` until it is absent. A short or empty page can show a caller that the request passed files they can't read, but not which ones. An authorizer that denies most files gives many short or empty pages: omit `authorizer` if the built-in rules are enough, or raise the limit if your authorizer is cheap.

This path needs a `listCursorKey`, and `createFileFn` throws without a valid one. Generate a random secret, for example with `openssl rand -base64 32`, keep it with your other secrets, and give every instance serving the same list the same value:

```ts
const fileFn = createFileFn({
  database,
  storage,
  authorizer,
  listCursorKey: process.env.FILEFN_LIST_CURSOR_KEY!,
});
```

On Cloudflare Workers, store it with `wrangler secret put FILEFN_LIST_CURSOR_KEY` and pass `env.FILEFN_LIST_CURSOR_KEY`. Every cursor on this path is sealed with the key, so it says nothing about the file a page ended on, and listing resumes after that position even if the file has been deleted.

A cursor from an earlier version still resumes when the file it names exists and the caller can read it. A tuple resumes only if that file has not been updated since. A bare file ID resumes at the file's current position, so if the file was updated, the list can repeat files. Otherwise the list starts over. Looking that file up counts as one file toward `listScanLimit`. Earlier versions ordered files with the same `updatedAt` by a locale comparison (`file_a` before `file_B`) instead of the database's collation. A cursor taken between two such files resumes after its file in the new order, so the rest of that listing can skip or repeat files with that same `updatedAt`. Start the list again after upgrading if that matters.

The database reads `(updatedAt, fileId)` ranges over the whole files table. For a large table, create that index by hand, with the columns' own collation; `getSchema()` does not declare it. On PostgreSQL that is `CREATE INDEX <namespace>_files_list_idx ON <files table> (<updatedAt column>, <fileId column>)`.

## How visibility resolves at request time

```mermaid
flowchart TD
  A[Request: GET /:fileId/download] --> B{visibility}
  B -- public --> R[200 + storage URL]
  B -- private/shared --> C{authenticated principal ID matches the file owner ID?}
  C -- yes --> R
  C -- no --> D{shared file in the caller's tenant?}
  D -- yes --> R
  D -- no --> E{matching grant with canRead?}
  E -- yes --> R
  E -- no --> Forbidden[403 FILEFN_FORBIDDEN]
```

Share-link downloads bypass the principal/grant check by carrying their own token.

## Implementation note

The diagram shows the built-in download rules. Supply an `Authorizer` to add rules such as tenant-wide reads for org admins. Use `createDefaultAuthorizer` for role-aware authorization, or compose your own strategies with `composeAuthorizers`.

## Picking the right visibility

- User avatars, public-marketing assets, app-icons → `public`.
- User-uploaded content the user later shares with one or two others → `shared` + grants.
- User-uploaded content that's strictly personal → `private`.

You can change a file's visibility after upload (via grants), but not its policy. If you need the same content under different policies, upload it twice — dedup handles the storage cost.
