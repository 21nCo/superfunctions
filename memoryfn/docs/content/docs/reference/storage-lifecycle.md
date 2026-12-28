---
title: Storage and lifecycle
description: The detailed storage, migration, scope and lifecycle contract of @memoryfn/core.
---

This is the full contract for storage, migrations, scope and the memory lifecycle in `@memoryfn/core` 0.0.8.

## PostgreSQL and ownership

Apply `migrations/0001-initial.sql`, `0002-memory-lifecycle.sql` and `0003-document-sources.sql` in order, using a migration role against the intended application schema. Existing installations apply 0002 after confirming their baseline matches 0001, and apply 0003 before upgrading to a release that includes it: the PostgreSQL adapter reads its columns. Migrations are additive and repeatable. They do not provision a database, grants, or Hyperdrive. The vector dimension is 1536. An approximate vector index is an operational choice after data loading; exact search works without one.

Pass a `@superfunctions/db` database on Postgres, from its Drizzle or Kysely adapter, as `storage.database`. The app owns the connection.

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

For `storage.database`, disable plugins and driver options that rename keys inside JSON results or parse text that looks like JSON, including Kysely's `CamelCasePlugin` and `ParseJSONResultsPlugin`. MemoryFn writes through `rawSql` without table information, so the app's Drizzle cache keeps its entries after a write. Bypass that cache for MemoryFn tables or clear it after MemoryFn writes.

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

## Scope and forgetting

Every operation requires an explicit tenant ID and tag array. All supplied tags must match; an empty array selects the entire explicit tenant. Tags are retrieval filters, not membership or sharing authority. Model-extracted tags are stored as descriptive metadata and cannot expand the caller's container tags.

`update({ tenantId, containerTags, id, expectedRevision, content })` uses compare-and-update and replaces the embedding. Failed re-embedding leaves the prior revision intact. `forget({ tenantId, containerTags, id, expectedRevision? })` scrubs content, vector and metadata, removes relationships and retains an immutable-ID tombstone. Concurrent stale updates cannot resurrect a tombstone. Forget can be retried; Postgres performs scrubbing and relationship cleanup in one transaction. A failed transaction reports failure and can be retried.

The application must deny retrieval as soon as its authoritative application record is forgotten, including while derived-store cleanup is pending. MemoryFn cannot infer the state of an external source of authority. Results must be intersected with current application permissions and authoritative deletion state. External indexes and replicas require equivalent tombstone checks and retryable cleanup; this package's Postgres vector lives in the same row as the tombstone.

The HTTP router requires an `authorize(request)` callback returning trusted scope or null. Request bodies cannot choose a tenant. The MCP adapter requires a trusted scope at construction; instantiate it per authorized scope and revoke access at the host boundary.

## Compatibility and limits

- `kind: 'memory'` selects process-local storage. `kind: 'sqlite'` without an explicit adapter throws; it no longer silently creates a memory store.
- Storage adapters must implement scoped get/update/delete and immutable-ID tombstones. The old insert/search-only interface is insufficient.
- `@memoryfn/core/http`, `/mcp`, and `/storage/pg` are separate subpaths; use these instead of root namespace re-exports.
- Fact extraction across multiple facts is not an atomic batch transaction. A failure can follow some inserts; reconcile before replaying an entire extracted batch. Prefer explicit single-memory writes for confirmed user memory until an application-level ingestion job provides reconciliation.
- Configure an embedder for meaningful vector search; the legacy no-embedder vector fallback is not a lexical search engine.

Run your own integration tests against a disposable database: the PostgreSQL adapter writes memory rows and changes them in place. Forgetting a memory does not remove its row: the adapter clears its content, embedding and metadata, marks it deleted (`deleted_at`) and keeps it as a tombstone, and deletes its relationship rows.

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
