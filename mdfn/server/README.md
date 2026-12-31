# `@mdfn/server`

Self-hosted document CRUD, canonical source validation, optimistic versioning,
immutable revisions, editorial workflows, persisted collaboration updates,
authorization hooks, and a Web Standard router. The incoming
`@superfunctions/db` adapter is always wrapped internally with the MDFN schema.

## Set up a server

```ts
// mdfn-app.ts
import { mdfn } from "@mdfn/server";

export const documents = mdfn({ markdown: { dialect: "gfm" } });
```

```ts
// server.ts
import { documents } from "./mdfn-app.js";

const { service, router, getSchema } = documents.createServer({
  database,
  authorize,
  resolvePrincipal,
});
```

Keep the declaration in its own module so the Superfunctions CLI can load it
without a database, network access, or runtime secrets. See
[Server and storage](https://github.com/21nCo/superfunctions/blob/dev/mdfn/docs/content/docs/server-and-storage.md)
for schema generation and a complete authenticated HTTP example.

The one-step `createMdfnServer({ database, authorize, ... })` API is deprecated
and still works. `createMdfnService()` remains available for service-only usage.

Durable mode is the default and rejects database adapters without transaction
and relational-constraint support. Create/update/restore/editorial writes
validate both Markdown and the complete sidecar and run atomically. Update,
restore, and editorial writes support idempotency through the `Idempotency-Key`
header or request body; document creation does not. Delete atomically removes the
document, revisions, receipts, and collaboration updates. Ephemeral mode must
be selected explicitly and is intended only for memory-backed tests. Custom
ephemeral adapters require exact string equality or transactional support.

A save checks the expected version and the document generation. On MySQL and
other batch adapters without `RETURNING`, exactly one affected row confirms the
update. Use a host adapter from `@superfunctions/db` 0.6.2 or a compatible
newer release on MySQL. In a transaction, MdFn reads back the locked row and compares the
generation exactly before writing the revision or idempotency receipt. If two
saves target the same version, the losing request gets `409 MDFN_VERSION_CONFLICT`.

The router exposes document and version CRUD, version restore, sidecar and
audit reads, comment/reply/resolve, suggestion/decision, review transitions,
and collaboration update append/read/compact routes under `/api/mdfn` by
default. Version history returns bounded lightweight metadata pages; fetch an
individual version for its Markdown and sidecar. Collaboration reads return a
bounded page containing the updates, their exact `includedUpdateIds`, and a
stable `nextCursor` when another page remains; pass that cursor back as the
`cursor` query parameter. Compaction requires the represented ids and preserves
updates that arrive concurrently without invalidating an existing cursor. The
default collaboration and router body limits are derived from the configured maximum
Markdown size plus Yjs and transport-encoding overhead. Every operation is
tenant/owner scoped and passes through the host's authorization callback.
