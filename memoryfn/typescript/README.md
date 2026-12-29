# MemoryFn TypeScript: storage and lifecycle

`@memoryfn/core` is the MemoryFn TypeScript package: scoped memory storage, embedding-based retrieval, revisioned updates and forgetting. The `memoryfn` package re-exports it: `import ... from "memoryfn"`.

## Quick start

<!-- region:usage -->
```ts
import { memoryfn } from '@memoryfn/core';

const memory = memoryfn({ storage: { kind: 'memory' } });
const scope = { tenantId: 'workspace-1', containerTags: ['user:alice'] };

const { memories } = await memory.add({ ...scope, content: 'Prefers dark mode' });
await memory.forget({ ...scope, id: memories[0].id });
await memory.close();
```

`kind: 'memory'` is process-local, for tests and deliberate ephemeral use. Use PostgreSQL storage (below) for durable
data, and configure an embedder for semantic search: `search` fails with `MEMORY_EMBEDDER_REQUIRED` without one.
Every operation takes an explicit tenant ID and container tags.
<!-- endregion:usage -->

## PostgreSQL and ownership

<!-- region:postgres -->
Apply [`migrations/0001-initial.sql`](./migrations/0001-initial.sql), [`0002-memory-lifecycle.sql`](./migrations/0002-memory-lifecycle.sql) and [`0003-document-sources.sql`](./migrations/0003-document-sources.sql) in order (they ship in the `@memoryfn/core` package, at `node_modules/@memoryfn/core/migrations/`), using a migration role against the intended application schema. Existing installations apply 0002 after confirming their baseline matches 0001, and apply 0003 before upgrading to a release that includes it: the PostgreSQL adapter reads its columns. Migrations are additive and repeatable. They do not provision a database, grants, or Hyperdrive. The vector dimension is 1536. An approximate vector index is an operational choice after data loading; exact search works without one.

Pass a `@superfunctions/db` database on Postgres, from its Drizzle or Kysely adapter, as `storage.database`. The app owns the connection.
This example uses the `postgres`, `drizzle-orm` and `@superfunctions/db` packages directly, so install them in the app
(`npm install postgres drizzle-orm @superfunctions/db`).

```ts
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { memoryfn } from '@memoryfn/core';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const client = postgres(connectionString, { prepare: false, max: 5 });
const database = drizzleAdapter({ db: drizzle(client), dialect: 'postgres' });
const memory = memoryfn({ storage: { kind: 'pg', database } });
// Supply a supported embedder for vector retrieval.
// memory.close() does not close this caller-owned client.
```

**Deprecated, still supported:** a Drizzle database given to `new PostgresAdapter(...)`. It works as before; use `storage.database` in new code.

```ts
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { memoryfn } from '@memoryfn/core';
import { PostgresAdapter, memories, memoryRelationships } from '@memoryfn/core/storage/pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const client = postgres(connectionString, { prepare: false, max: 5 });
const storage = new PostgresAdapter(drizzle(client, { schema: { memories, memoryRelationships } }));
const memory = memoryfn({ storage: { kind: 'adapter', adapter: storage } });
// Supply a supported embedder for vector retrieval.
// memory.close() does not close this caller-owned client.
```

**Deprecated, still supported:** `storage.url`. A URL configured with `kind: 'pg'` creates an owned client with the first storage call; `memory.close()` closes it. A URL that cannot be read fails that call, not `memoryfn()`. The `postgres` driver is loaded only then: importing `@memoryfn/core` or `@memoryfn/core/storage/pg` does not load it. Passing a database or an adapter lets the consumer control request/Worker lifecycle, Hyperdrive connection options, and disposal. Local real-Postgres tests are separate from hosted Hyperdrive qualification.
<!-- endregion:postgres -->

## Scope and forgetting

<!-- region:scope -->
Every operation requires an explicit tenant ID and tag array. For memory operations, all supplied tags must match and an empty array selects the entire explicit tenant; document source operations (`upsertDocument`, `forgetBySource`) instead match the exact tag set a source was stored with. Tags are retrieval filters, not membership or sharing authority. Model-extracted tags are stored as descriptive metadata and cannot expand the caller's container tags.

`update({ tenantId, containerTags, id, expectedRevision, content })` uses compare-and-update and replaces the embedding. Failed re-embedding leaves the prior revision intact. `forget({ tenantId, containerTags, id, expectedRevision? })` scrubs content, vector and metadata, removes relationships and retains an immutable-ID tombstone. Concurrent stale updates cannot resurrect a tombstone. Forget can be retried; Postgres performs scrubbing and relationship cleanup in one transaction. A failed transaction reports failure and can be retried.
<!-- endregion:scope -->

Rex must deny retrieval as soon as its authoritative DataFn record is forgotten, including while derived-store cleanup is pending. MemoryFn cannot infer the state of an external source of authority. Results must be intersected with current Rex permissions and authoritative deletion state. External indexes and replicas require equivalent tombstone checks and retryable cleanup; this package's Postgres vector lives in the same row as the tombstone.

The HTTP router requires an `authorize(request)` callback returning trusted scope or null. Request bodies cannot choose a tenant. The MCP adapter requires a trusted scope at construction; instantiate it per authorized scope and revoke access at the host boundary.

## Documents and sources

`upsertDocument({ tenantId, containerTags, sourceKey, content, contentHash?, metadata?, type?, extract?, chunking? })` stores a document as embedded chunks of a source, identified by the tenant, the exact container tag set and `sourceKey`. It requires an embedder (`MEMORY_EMBEDDER_REQUIRED`). The content hash defaults to the hex SHA-256 of the content; when it equals the stored hash the call returns `unchanged: true` and embeds nothing. Otherwise the Markdown chunker splits the content at headings, then paragraphs, then hard splits (1,500-character target and 200-character overlap by default), and `replaceSourceIfChanged()` compares the hash again inside the storage write, then soft-deletes the previous chunks and inserts the new ones atomically, so concurrent identical calls write once. An invalid embedding batch, including a zero vector or one whose cosine overflows or vanishes in float32, fails with `MEMORY_EMBEDDING_INVALID` and leaves the previous chunks live; valid vectors are stored as the embedder returned them. Content with a NUL or an unpaired surrogate fails with `MEMORY_CONTENT_INVALID`, and storage without `replaceSourceIfChanged()` with `MEMORY_DOCUMENTS_UNSUPPORTED`, before any provider call. The OpenAI embedder keeps each request within 2,048 inputs and 300,000 tokens, bounding tokens by UTF-8 bytes. With `extract: true` the facts extracted from each chunk are stored instead, under the same source. `forgetBySource({ tenantId, containerTags, sourceKey })` soft-deletes every live chunk or fact of the source and returns how many it deleted. The HTTP router exposes them as `PUT /v1/documents` and `DELETE /v1/documents`. `add()` never deduplicates into or supersedes a source's records. Both methods are optional on `IMemoryFn`, so add/search-only implementations still fit the router (the document routes answer 501) and the MCP server. See the documents and sources page of the MemoryFn docs.

## Compatibility and limits

<!-- region:limits -->
- `kind: 'memory'` selects process-local storage. `kind: 'sqlite'` without an explicit adapter throws; it no longer silently creates a memory store.
- Storage adapters must implement scoped get/update/delete and immutable-ID tombstones. The old insert/search-only interface is insufficient.
- `@memoryfn/core/http`, `/mcp`, and `/storage/pg` are separate subpaths; use these instead of root namespace re-exports.
- Fact extraction across multiple facts is not an atomic batch transaction. A failure can follow some inserts; reconcile before replaying an entire extracted batch. Prefer explicit single-memory writes for confirmed user memory until an application-level ingestion job provides reconciliation.
- `search` requires a configured embedder and fails with `MEMORY_EMBEDDER_REQUIRED` without one; `add`, `update` and `forget` work without it.
<!-- endregion:limits -->

Run the test suite with `MEMORYFN_TEST_DATABASE_URL` pointing only to a disposable database. Integration tests create tables and truncate memory data.

The factory currently supports only OpenAI for `llm.provider` and `embedder.provider`.
Other values supplied from JavaScript or unvalidated configuration fail at initialization;
they never silently disable extraction or embeddings. The public TypeScript unions match
these implemented providers. Custom providers may be injected through the `MemoryFn` constructor.

`policies.redaction` is not implemented. Both the factory and direct `MemoryFn`
constructor reject it with `MEMORY_REDACTION_UNSUPPORTED`, before extraction or
persistence; the TypeScript configuration does not advertise it as supported.

`maxMemoriesPerContainer` and `maxMemorySizeBytes` are also unsupported and rejected
at initialization with `MEMORY_LIMITS_UNSUPPORTED`. Conflict persistence requires
an adapter transaction: the new record, revision changes, and relationships commit
together. Both bundled adapters support this; custom adapters without transactions
reject conflicts before writing. Memory storage uses optimistic conflict detection.

CLI schema discovery is not supported. PostgreSQL hosts must apply the bundled
`migrations/0001-initial.sql`, `0002-memory-lifecycle.sql` and `0003-document-sources.sql`; in-memory storage
needs no migration. This package does not export the shared `getSchema` contract.
