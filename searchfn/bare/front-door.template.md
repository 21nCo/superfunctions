# searchfn

SearchFn is self-hosted full-text search from Superfunctions: one client API over pluggable adapters, from SearchFn's
built-in in-process engine (BM25 scoring, fuzzy and prefix matching, an inverted index) to IndexedDB in the browser,
Postgres, Meilisearch, Elasticsearch and OpenSearch, with an optional HTTP server.

`searchfn` is SearchFn's front door: `import ... from "searchfn"` gives the SearchFn client (`@searchfn/client`),
`createSearchClient` and `InMemorySearchFn`. Each adapter is its own package.

## Install

```bash
npm install searchfn @searchfn/adapter-memory
```

The client depends on the memory and IndexedDB adapters; install the adapter you import directly (as above), or another
one from the list under Packages.

<!-- include ../client/README.md#usage shift=0 -->

## Documentation

- [Getting started](../docs/content/docs/getting-started.mdx) and [architecture](../docs/content/docs/architecture.mdx)
- [Integrations](../docs/content/docs/integrations), [recipes](../docs/content/docs/recipes) and
  [operations](../docs/content/docs/operations)
- [Reference](../docs/content/docs/reference)

## Packages

`searchfn` is the front door; the scoped packages are the rest of SearchFn.

| Package | What it is |
| --- | --- |
| `searchfn` | The client as `import "searchfn"` |
| `@searchfn/client` | Client API with validation and defaults, plus `InMemorySearchFn`; `searchfn` re-exports it at the same version |
| `@searchfn/core` | The built-in search engine: text pipeline, BM25 scoring, inverted index, fuzzy matching |
| `@searchfn/adapter-contracts` | The shared `SearchAdapter` interface and types |
| `@searchfn/adapter-memory` | In-process adapter on the built-in engine |
| `@searchfn/adapter-indexeddb` | Browser-persistent adapter on the built-in engine |
| `@searchfn/adapter-postgres` | Postgres adapter (`@searchfn/adapter-sqlite` is not on npm yet) |
| `@searchfn/adapter-meilisearch`, `@searchfn/adapter-elasticsearch`, `@searchfn/adapter-opensearch` | Search-service adapters |
| `@searchfn/server` | HTTP server exposing `/searchfn/*` endpoints with authorization and logging |
| `@searchfn/datafn-provider` | DataFn integration: any adapter as a DataFn search provider |

## License

MIT
