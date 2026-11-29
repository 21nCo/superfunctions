# memoryfn

MemoryFn is a self-hostable AI memory system.
The TypeScript package `@memoryfn/core` provides scoped memory storage, embedding-based retrieval, revisioned updates and forgetting for agents and applications.

## Install

```bash
npm install memoryfn
```

`import ... from "memoryfn"` gives `@memoryfn/core` at the same version. Its subpaths (`@memoryfn/core/storage/pg`,
`@memoryfn/core/http`, `@memoryfn/core/mcp`) come from `@memoryfn/core` itself: to import them, add
`@memoryfn/core` next to `memoryfn` at the same version.

## Quick start

```ts
import { memoryfn } from 'memoryfn';

const memory = memoryfn({ storage: { kind: 'memory' } });
const scope = { tenantId: 'workspace-1', containerTags: ['user:alice'] };

const { memories } = await memory.add({ ...scope, content: 'Prefers dark mode' });
await memory.forget({ ...scope, id: memories[0].id });
await memory.close();
```

`kind: 'memory'` is process-local, for tests and deliberate ephemeral use. Use PostgreSQL storage (below) for durable
data, and configure an embedder for semantic search: `search` fails with `MEMORY_EMBEDDER_REQUIRED` without one.
Every operation takes an explicit tenant ID and container tags.

## PostgreSQL storage

Apply [`migrations/0001-initial.sql`](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/typescript/migrations/0001-initial.sql), [`0002-memory-lifecycle.sql`](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/typescript/migrations/0002-memory-lifecycle.sql) and [`0003-document-sources.sql`](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/typescript/migrations/0003-document-sources.sql) in order (they ship in the `@memoryfn/core` package, at `node_modules/@memoryfn/core/migrations/`), using a migration role against the intended application schema. Existing installations apply 0002 after confirming their baseline matches 0001, and apply 0003 before upgrading to a release that includes it: the PostgreSQL adapter reads its columns. Migrations are additive and repeatable. They do not provision a database, grants, or Hyperdrive. The vector dimension is 1536. An approximate vector index is an operational choice after data loading; exact search works without one.

This example uses the `postgres` and `drizzle-orm` packages directly, so install them in the app
(`npm install postgres drizzle-orm`).

```ts
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { memoryfn } from 'memoryfn';
import { PostgresAdapter, memories, memoryRelationships } from '@memoryfn/core/storage/pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const client = postgres(connectionString, { prepare: false, max: 5 });
const storage = new PostgresAdapter(drizzle(client, { schema: { memories, memoryRelationships } }));
const memory = memoryfn({ storage: { kind: 'adapter', adapter: storage } });
// Supply a supported embedder for vector retrieval.
// memory.close() does not close this caller-owned client.
```

A URL configured with `kind: 'pg'` creates an owned client; `memory.close()` closes it. Injecting an adapter lets the consumer control request/Worker lifecycle, Hyperdrive connection options, and disposal. Local real-Postgres tests are separate from hosted Hyperdrive qualification.

## Scope and forgetting

Every operation requires an explicit tenant ID and tag array. For memory operations, all supplied tags must match and an empty array selects the entire explicit tenant; document source operations (`upsertDocument`, `forgetBySource`) instead match the exact tag set a source was stored with. Tags are retrieval filters, not membership or sharing authority. Model-extracted tags are stored as descriptive metadata and cannot expand the caller's container tags.

`update({ tenantId, containerTags, id, expectedRevision, content })` uses compare-and-update and replaces the embedding. Failed re-embedding leaves the prior revision intact. `forget({ tenantId, containerTags, id, expectedRevision? })` scrubs content, vector and metadata, removes relationships and retains an immutable-ID tombstone. Concurrent stale updates cannot resurrect a tombstone. Forget can be retried; Postgres performs scrubbing and relationship cleanup in one transaction. A failed transaction reports failure and can be retried.

## Compatibility and limits

- `kind: 'memory'` selects process-local storage. `kind: 'sqlite'` without an explicit adapter throws; it no longer silently creates a memory store.
- Storage adapters must implement scoped get/update/delete and immutable-ID tombstones. The old insert/search-only interface is insufficient.
- `@memoryfn/core/http`, `/mcp`, and `/storage/pg` are separate subpaths; use these instead of root namespace re-exports.
- Fact extraction across multiple facts is not an atomic batch transaction. A failure can follow some inserts; reconcile before replaying an entire extracted batch. Prefer explicit single-memory writes for confirmed user memory until an application-level ingestion job provides reconciliation.
- `search` requires a configured embedder and fails with `MEMORY_EMBEDDER_REQUIRED` without one; `add`, `update` and `forget` work without it.

## Documentation

- [Storage, migrations and lifecycle](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/typescript/README.md), including documents and sources and the provider limits
- Docs: [getting started](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/docs/content/docs/getting-started.md), [storage](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/docs/content/docs/storage.md),
  [search](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/docs/content/docs/search.md), [embeddings and extraction](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/docs/content/docs/embeddings-and-extraction.md),
  [documents and sources](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/docs/content/docs/documents-and-sources.md), [HTTP](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/docs/content/docs/http.md),
  [MCP](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/docs/content/docs/mcp.md) and the [API reference](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/docs/content/docs/reference/api.md)

## Packages

| Package | What it is |
| --- | --- |
| `memoryfn` | The front door: `@memoryfn/core` as `import "memoryfn"` |
| `@memoryfn/core` | The TypeScript package that `memoryfn` re-exports, at the same version, with its `storage/pg`, `http` and `mcp` subpaths |
| `@memoryfn/admin` | Super Console administration capability: environment-scoped memory search and ingest |

The [Python SDK](https://github.com/21nCo/superfunctions/blob/dev/memoryfn/python/README.md) (`memoryfn` on PyPI) is an earlier, smaller implementation without the
TypeScript package's tenant isolation.
