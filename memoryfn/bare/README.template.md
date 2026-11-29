# memoryfn

MemoryFn is a self-hostable AI memory system.
<!-- include ../README.md#intro -->

## Install

```bash
npm install memoryfn
```

`import ... from "memoryfn"` gives `@memoryfn/core` at the same version. Its subpaths (`@memoryfn/core/storage/pg`,
`@memoryfn/core/http`, `@memoryfn/core/mcp`) come from `@memoryfn/core` itself: to import them, add
`@memoryfn/core` next to `memoryfn` at the same version.

## Quick start

<!-- include ../typescript/README.md#usage -->

## PostgreSQL storage

<!-- include ../typescript/README.md#postgres -->

## Scope and forgetting

<!-- include ../typescript/README.md#scope -->

## Compatibility and limits

<!-- include ../typescript/README.md#limits -->

## Documentation

- [Storage, migrations and lifecycle](../typescript/README.md), including documents and sources and the provider limits
- Docs: [getting started](../docs/content/docs/getting-started.md), [storage](../docs/content/docs/storage.md),
  [search](../docs/content/docs/search.md), [embeddings and extraction](../docs/content/docs/embeddings-and-extraction.md),
  [documents and sources](../docs/content/docs/documents-and-sources.md), [HTTP](../docs/content/docs/http.md),
  [MCP](../docs/content/docs/mcp.md) and the [API reference](../docs/content/docs/reference/api.md)

## Packages

| Package | What it is |
| --- | --- |
| `memoryfn` | The front door: `@memoryfn/core` as `import "memoryfn"` |
| `@memoryfn/core` | The TypeScript package that `memoryfn` re-exports, at the same version, with its `storage/pg`, `http` and `mcp` subpaths |
| `@memoryfn/admin` | Super Console administration capability: environment-scoped memory search and ingest |

The [Python SDK](../python/README.md) (`memoryfn` on PyPI) is an earlier, smaller implementation without the
TypeScript package's tenant isolation.
