---
title: Package overview
description: "The MemoryFn TypeScript package on one page: what it stores, how to make it durable, and what stays with your application."
---

The TypeScript package `@memoryfn/core` provides scoped memory storage, embedding-based retrieval, revisioned updates and forgetting. This page is a short summary; the other pages go into detail.

```ts
import { memoryfn } from '@memoryfn/core';
const memory = memoryfn({ storage: { kind: 'memory' } });
const { memories } = await memory.add({ tenantId: 'workspace-1', containerTags: ['user:alice'], content: 'Prefers dark mode' });
await memory.forget({ tenantId: 'workspace-1', containerTags: ['user:alice'], id: memories[0].id });
await memory.close();
```

Use injected Postgres storage for durable data and configure an embedder for semantic retrieval. The process-local adapter is intended for tests and explicit ephemeral use. SQLite requires a supplied adapter.

Read [Storage and lifecycle](/docs/reference/storage-lifecycle) for migrations and the lifecycle contract. Application membership, sharing and authoritative deletion state stay with your application. The Python package is not covered here.

Semantic search requires a configured embedder and fails with `MEMORY_EMBEDDER_REQUIRED` otherwise. The built-in PostgreSQL schema uses 1536 dimensions; the factory requests that dimension and rejects conflicting configuration, including injected `PostgresAdapter` instances.
