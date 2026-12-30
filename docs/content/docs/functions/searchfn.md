---
title: SearchFn
description: Adapter-first full-text search for browser, mobile, and server with a built-in BM25 engine and external search backends.
---

SearchFn provides one search client API over pluggable adapters. It includes a built-in in-process search engine with tokenization, stemming, prefix and fuzzy matching, and BM25 ranking for memory or browser IndexedDB, and connects through the same contract to Postgres, Meilisearch, Elasticsearch, or OpenSearch. Check [Functions](/docs/functions) for current release status.

## When to use it

- You want full-text search that runs offline in the browser or in-process in Node.js with zero external search infrastructure.
- You want to start with an in-memory or IndexedDB index and move to Postgres, Meilisearch, Elasticsearch, or OpenSearch without rewriting search calls.
- You need a search provider that plugs directly into [DataFn](/docs/functions/datafn) or exposes an HTTP search endpoint via `@searchfn/server`.

## When not to use it

- You rely heavily on backend-specific features such as complex faceted aggregations, vector similarity pipelines, or custom Elasticsearch analyzers that a shared adapter intentionally abstracts away.
- You only need simple exact-match database filtering; query your database directly through `@superfunctions/db` or [DataFn](/docs/functions/datafn).

## Install

```sh
npm install searchfn @searchfn/adapter-memory
```

`searchfn` re-exports `@searchfn/client` (`createSearchClient` and `InMemorySearchFn`). Add `@searchfn/adapter-indexeddb` for browser persistence, `@searchfn/adapter-postgres`, `@searchfn/adapter-meilisearch`, `@searchfn/adapter-elasticsearch`, or `@searchfn/adapter-opensearch` for external backends, or `@searchfn/server` for an HTTP search API.

## Smallest example

Create a SearchFn client backed by `MemoryAdapter`, index two documents, and query them:

```js
import { createSearchClient } from "searchfn";
import { MemoryAdapter } from "@searchfn/adapter-memory";

const client = createSearchClient({
  adapter: new MemoryAdapter(),
  defaults: { limit: 10, prefix: true },
});

await client.index({
  resource: "docs",
  documents: [
    { id: "doc-1", fields: { title: "Offline search", body: "Built-in BM25 ranking" } },
    { id: "doc-2", fields: { title: "Billing guide", body: "Subscriptions and quotas" } },
  ],
});

const ids = await client.search({ resource: "docs", query: "offline" });
console.log(ids);
```

Expect `[ 'doc-1' ]`. `MemoryAdapter` holds its index in process memory; swap it for an IndexedDB or server-backed adapter when the index must survive restarts or be shared across clients.

## Server setup

SearchFn does not follow the [common pattern](/docs/common-pattern). Its indexes are shaped by your resources and managed by each adapter rather than by a fixed server schema. If you expose search over HTTP, `@searchfn/server` uses `createSearchFnServer({ adapter, authorize })`. The `authorize` callback must return `true` to permit each operation, and the server does not start without it. Set `allowUnauthenticated: true` instead only for in-process callers, local demos, or when an upstream policy authorizes every operation.

## What it works with

- [DataFn](/docs/functions/datafn) through `@searchfn/datafn-provider`, and [MdFn](/docs/functions/mdfn) through `@mdfn/searchfn`.
- [`@superfunctions/http`](/docs/packages/http) adapters when mounting `@searchfn/server`.
- Python (`searchfn`) and Swift (`SearchFnSwift`) packages for non-JavaScript apps.

## Full documentation

Read the [SearchFn docs](https://searchfn.com/docs) for adapters, HTTP server setup, hybrid local and remote recipes, and API reference. See [Functions](/docs/functions) for current release status.
