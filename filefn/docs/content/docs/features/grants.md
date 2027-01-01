---
title: Grants
description: Per-user / per-tenant permission grants — read, write, delete, share — with TTLs.
---

# Grants

See [Core Concepts › Grants](https://filefn.com/docs/core-concepts/grants) for the conceptual overview. This page is the operator-facing reference.

## Enabling

Grants are available by default. With `authorizer` omitted, the TypeScript server uses the built-in rules for ownership, tenant-shared files, public files and read grants that name the caller's user or tenant, with bounded file listing. Role grants are not matched by the built-in rules; use `createDefaultAuthorizer` (below) for them. Passing any `authorizer`, including `createDefaultAuthorizer`, selects the custom list path and requires `listCursorKey`. See [Listing](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/core-concepts/visibility.md#listing).

To use the grants-aware default authorizer explicitly (for example, for role grants or to compose it with your own rules), pass it in:

```ts
import { createDefaultAuthorizer } from "@filefn/server";

const authorizer = createDefaultAuthorizer({ db, namespace: "filefn" });

const fileFn = createFileFn({
  database: db, storage,
  authorizer,
  listCursorKey: process.env.FILEFN_LIST_CURSOR_KEY!, // required with an authorizer
});
```

## Routes

- `POST /:fileId/permissions` — create
- `GET /:fileId/permissions` — list
- `DELETE /:fileId/permissions/:permissionId` — revoke

## Capability bits

```ts
{
  canRead:   boolean,
  canWrite:  boolean,
  canDelete: boolean,
  canShare:  boolean,
}
```

These map directly to:

- `canRead` — `GET /:fileId`, `GET /:fileId/download`, `GET /:fileId/render`, version routes.
- `canWrite` — overwrite via a new upload session for the same `fileId` + the file's policy.
- `canDelete` — `DELETE /:fileId`.
- `canShare` — `POST /:fileId/share-links`.

The owner has all four implicitly. Grants supplement the owner's capabilities for non-owners.

## TTL

`expiresAt` must be an ISO 8601 date or date-time (send a zone, e.g. `Z`: a date-time without one is read as the server's local time by the TypeScript server and as UTC by the Python server, as each always has; a date alone is UTC midnight) in the future when the grant is created, and it is enforced on every authorisation check; a stored value in any other format counts as expired. Expired grants are kept in the table for audit; you can prune them with a cron.

## Tenants

A grant to a `tenantId` other than the file's own is refused with `FILEFN_FORBIDDEN`, so one user cannot hand a file to every member of another tenant. Set `grants: { allowCrossTenant: true }` in `createFileFn` (in the Python server, `grants={"allowCrossTenant": True}` in `FileFnConfig`) to allow it. A grant extends what the configured authorizer allows: a matching read grant lets its holder read the file even when the authorizer alone would not.

## Roles vs. users

A grant can target either a `userId` or a `role`. Both can be set; the grant matches if either matches.

The kernel doesn't ship a role registry — you decide what `"org-admin"` or `"team-editor"` means. The principal returned by `auth.resolveSession` should expose a `role` (or array of roles) field; the authorizer matches against it.

## Listing

`GET /:fileId/permissions` returns full permission rows (including the IDs you need to revoke). It enforces ownership / `canShare` capability — anonymous callers get 403.

## Composing custom authorizers

```ts
import { composeAuthorizers, createDefaultAuthorizer, type AuthorizerStrategy } from "@filefn/server";

const orgWideRead: AuthorizerStrategy = {
  async canRead(file, principal) {
    if (principal.role === "org-admin" && file.tenantId === principal.tenantId) {
      return true; // org admins can read everything in their org
    }
    return undefined; // defer to the next strategy
  },
};

const authorizer = composeAuthorizers([
  orgWideRead,
  createDefaultAuthorizer({ db, namespace: "filefn" }),
]);
```

`undefined` means "I don't know — ask the next strategy." `true` / `false` short-circuit. Always end the chain with `createDefaultAuthorizer` (or your own catch-all) so every check has a final answer.

## See also

- [Recipes › Tenant isolation](https://filefn.com/docs/recipes/tenant-isolation).
