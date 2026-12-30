---
title: ApiFn
description: Generate OpenAPI 3.1 contracts from your router, diff breaking changes, run collections, and mock endpoints.
---

ApiFn is a code-first API toolkit built around your router as the source of truth. It introspects routes into OpenAPI 3.1, validates and diffs specs for breaking changes, runs portable request collections, serves local mocks, and generates client snippets and SDKs. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You define routes with [`@superfunctions/http`](/docs/packages/http) and want OpenAPI 3.1 generated directly from code.
- You want CI checks that catch spec drift and breaking API changes before merge.
- You need a local mock server, request collections, or generated client snippets from the same OpenAPI file.

## When not to use it

- You need an HTTP router or server runtime itself. Use [`@superfunctions/http`](/docs/packages/http) and its framework adapters.
- You are building an MCP tool server rather than an HTTP API. Use [McpFn](/docs/functions/mcpfn).

## Server pattern

ApiFn does not follow [the common pattern](/docs/common-pattern). It is a library and CLI toolkit for HTTP APIs with no product server and no database tables.

## Install

Use the scoped package names because the unscoped `apifn` package on npm belongs to another project:

```sh
npm install @apifn/core @superfunctions/http
```

Add `@apifn/cli` as a dev dependency for `generate`, `validate`, `diff`, `mock`, `serve`, and `test` commands.

## Smallest example

Generate an OpenAPI 3.1 document from a `@superfunctions/http` router:

```js
import { createRouter } from "@superfunctions/http";
import { fromRouter } from "@apifn/core";

const router = createRouter({
  routes: [
    {
      method: "GET",
      path: "/health",
      meta: { summary: "Health check" },
      handler: () => Response.json({ ok: true }),
    },
  ],
});

const spec = fromRouter(router, {
  info: { title: "Example API", version: "1.0.0" },
});

console.log(spec.openapi, Object.keys(spec.paths));
```

## What it works with

- [`@superfunctions/http`](/docs/packages/http) routers for route introspection.
- [AuthFn](https://authfn.com/docs), [SecFn](https://secfn.com/docs), [LogFn](/docs/functions/logfn), and [WatchFn](/docs/functions/watchfn) for test tokens, rate-limit checks, structured run reports, and telemetry. The WatchFn integration in `@apifn/core` 0.3.0 uses `/api/events` and `/api/metrics`, which the `@watchfn/core/http` 0.0.5 router does not serve. To connect them you need an adapter that provides those routes and translates the payloads.
- [CliFn](/docs/functions/clifn) (`@clifn/core/openapi`) to turn OpenAPI operations into CLI commands, and [Super Console](/docs/super-console) (`@apifn/admin`).

## Full documentation

Read the [ApiFn documentation](https://apifn.dev/docs) for CLI workflows, collections, mocking, diffing, and CI checks, or return to [Functions](/docs/functions).
