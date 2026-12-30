---
title: MemoryFn
description: Store, retrieve, revise, and forget tenant-scoped memories for agents and applications.
---

MemoryFn stores tenant-scoped memories with revisioned updates, tombstone forgetting, and embedding-based retrieval. It ships a TypeScript core library with optional HTTP and stdio MCP adapters, while leaving user membership, sharing rules, and authoritative permissions in your application. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You want explicit tenant and container-tag boundaries for agent or user memories.
- You need revisioned memory updates, forgetting, and semantic retrieval backed by PostgreSQL or a supplied adapter.
- You want host-authorized HTTP or MCP access to memories without letting callers pick another tenant.

## When not to use it

- You need a general application database or system of record. Use [DataFn](https://datafn.dev/docs) or `@superfunctions/db` from the [package map](/docs/packages) instead.
- You need lexical full-text search over application records rather than scoped memory retrieval. Use [SearchFn](https://searchfn.com/docs).

## Server pattern

MemoryFn does not follow [the common pattern](/docs/common-pattern) yet. Calling `memoryfn({ storage })` creates a live memory instance directly instead of separating an app declaration from `createServer({ database })`.

## Install

```sh
npm install @memoryfn/core
```

The unscoped `memoryfn` package re-exports `@memoryfn/core`.

## Smallest example

The built-in in-memory store supports `add`, `update`, and `forget` without an embedder or database:

```js
import { memoryfn } from "@memoryfn/core";

const memory = memoryfn({ storage: { kind: "memory" } });
const scope = { tenantId: "workspace-1", containerTags: ["user:ada"] };

try {
  const { memories } = await memory.add({
    ...scope,
    content: "Prefers dark mode",
  });
  console.log(memories[0]?.content);
  await memory.forget({ ...scope, id: memories[0].id });
} finally {
  await memory.close();
}
```

## What it works with

- [LangFn](/docs/functions/langfn) for agent recall and extraction pipelines.
- [AuthFn](https://authfn.com/docs) to derive trusted tenant and user scopes on the server.
- [`@superfunctions/http`](/docs/packages/http) (`@memoryfn/core/http`), [McpFn](/docs/functions/mcpfn) (`@memoryfn/core/mcp`), and [Super Console](/docs/super-console) (`@memoryfn/admin`, not on npm yet).

## Full documentation

Read the [MemoryFn documentation](https://memoryfn.com/docs) for PostgreSQL storage, embeddings, search, and lifecycle rules, or return to [Functions](/docs/functions).
