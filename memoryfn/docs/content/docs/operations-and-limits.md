---
title: Operations and current limits
description: Settings MemoryFn rejects, the migrations you apply, and what your application owns.
---

## Configuration boundaries

- The factory supports OpenAI `llm` and `embedder` providers. Other provider values fail at initialization.
- `policies.redaction` is rejected with `MEMORY_REDACTION_UNSUPPORTED`.
- `maxMemoriesPerContainer` and `maxMemorySizeBytes` are rejected with `MEMORY_LIMITS_UNSUPPORTED`.
- SQLite requires an injected adapter. The factory does not implement Qdrant, graph storage, reranking, or caching merely because legacy config types mention them.
- Search is vector based. Without an embedder, it fails with `MEMORY_EMBEDDER_REQUIRED`.
- Multi-fact extraction can partially write; design application-level reconciliation before replaying an ingest batch.

## Database

The host applies `0001-initial.sql`, `0002-memory-lifecycle.sql` and `0003-document-sources.sql` itself. There is no CLI schema discovery or `getSchema` contract. Test against a disposable database: integration tests that use PostgreSQL create tables and delete memory data. Passing locally doesn't show how a pooled or proxied connection (for example Cloudflare Hyperdrive) behaves.

Application code owns the source-of-truth record, caller authorization, and the deletion deny path. MemoryFn owns scoped derived-store operations. Keep external replicas and indexes behind equivalent tombstone and cleanup controls. See [Storage and lifecycle](/docs/reference/storage-lifecycle) for the detailed contract.
