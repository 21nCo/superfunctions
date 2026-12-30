---
title: MemoryFn documentation
description: Scoped memory storage, retrieval, updates, and forgetting for application developers.
---

MemoryFn's TypeScript package, `@memoryfn/core`, stores tenant-scoped memories, searches them by embedding, updates them with revisions, and forgets them with tombstones. It also offers an authorized HTTP router and a scoped stdio MCP adapter.

```sh
npm install @memoryfn/core
```

**Status:** early. These pages describe `@memoryfn/core` 0.0.9 (the unscoped `memoryfn` 0.0.9 re-exports it). The API can change between releases, and only OpenAI is supported for embeddings and extraction. They cover the TypeScript package only. Python has an early `memoryfn` 0.0.1 on PyPI that these pages don't cover.

## Choose a path

- [Getting started](/docs/getting-started): add, update, and forget an ephemeral memory.
- [Scope and lifecycle](/docs/scope-and-lifecycle): tenant and tag boundaries, revisions, and forgetting.
- [Storage](/docs/storage): PostgreSQL migrations, connection ownership, and custom adapters.
- [Embeddings and extraction](/docs/embeddings-and-extraction): supported providers and ingestion behavior.
- [Search](/docs/search): semantic retrieval and result limits.
- [HTTP](/docs/http) or [MCP](/docs/mcp): expose memories through host-controlled authorization.
- [Operations and limits](/docs/operations-and-limits): unsupported settings and what your application owns.

MemoryFn is a derived store. The application remains responsible for membership, sharing policy, current permissions, and authoritative deletion state. Intersect retrieved results with that authority before showing them to a caller.
