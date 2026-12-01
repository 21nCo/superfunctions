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

## Upgrading from searchfn 0.2

`searchfn` 0.2 was a standalone, IndexedDB-backed engine. From 0.3 the package is SearchFn's front door with a new
API: anything 0.2 exported that `@searchfn/client` does not export is gone, and the options and methods that remain
accept only what the client's types declare. The main changes:

- `SearchFn` is now an alias of `InMemorySearchFn`, an in-process engine that keeps nothing in IndexedDB. All its methods
  are synchronous (`add`, `search`, `searchDetailed`, `remove`, `getDocument`, `clear`, `exportSnapshot` and
  `importSnapshot` return plain values, not promises), and `destroy()`, `flush()`, `addBulk()`,
  `addBulkWithRecovery()`, `exportWorkerSnapshot()` and `importWorkerSnapshot()` are gone.
- 0.2's engine internals and FlexSearch migration helpers are no longer exported: `SearchEngine`, `IndexedDbManager`,
  `Indexer`, `QueryEngine`, `PipelineEngine`, `DocumentStatsManager`, `LruCache`, `StorageError`, `encodePostings`,
  `decodePostings`, `scorePostings`, `FlexSearchIndexAdapter`, `FlexSearchDocumentAdapter`,
  `migrateFlexStoreToSearchFn`, `createDocumentsFromFlexStore`, `createSilentLogger`, `defaultLogger`,
  `DEFAULT_CHUNK_SIZE`, `DEFAULT_STORAGE_OPTIONS` and `STORE_NAMES`, along with their types. On `SearchFn`, 0.2's
  `SearchOptions` and `SearchDetailedOptions` become `InMemorySearchOptions` and `InMemorySearchDetailedOptions`, and
  `SearchResultItem` becomes `InMemorySearchResultItem`. The client's `search()` takes `SearchParams` and returns
  document IDs.
- The `mode`, `minScore` and `applyQueryNGrams` search options are gone (an unknown option is ignored at run time). To
  keep a score threshold, filter the detailed results, passing a `limit` large enough to cover them (it defaults
  to 10): `engine.searchDetailed(query, { limit: 1000 }).filter((hit) => hit.score >= minScore)`.
- Snapshots exported by 0.2's `InMemorySearchFn` use the same format and import, but they store document IDs as
  strings, and 0.3 keeps string and numeric IDs apart: after restoring one, look up, remove and update documents by
  their string IDs (`"7"`, not `7`), or rebuild the index from your source documents to keep numeric IDs. Snapshots of 0.2's
  `SearchFn` and its worker snapshots cannot be imported: `importSnapshot()` clears the instance and then throws on
  them, so rebuild those from your source documents.
- For an index persisted in IndexedDB, use `createIndexedDbSearchClient()` and the client API (`index`, `search`,
  `remove`, `clear`, `dispose`); the client already depends on the IndexedDB adapter.
- 0.3 does not migrate an index that 0.2 stored, so index your documents again through the new client.
- `searchfn` is now ESM-only. From CommonJS, load it with a dynamic `import("searchfn")` inside an async function
  (Node.js versions that support `require()` of ES modules can also `require` it), or add `@searchfn/client` at the
  same version as a direct dependency and require it.

To stay on the old engine until you migrate, pin it: `npm install searchfn@0.2.0`.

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
