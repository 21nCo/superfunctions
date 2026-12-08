---
title: OpenAPI from a router
description: Use @apifn/core to derive and inspect a contract.
---

`@apifn/core` introspects a `@superfunctions/http` router and converts Zod or TypeBox schemas to JSON Schema. `fromRouter` combines introspection and OpenAPI generation.

```ts
import { fromRouter } from "@apifn/core";

const doc = fromRouter(router, {
  info: { title: "My API", version: "1.0.0" },
  servers: [{ url: "https://api.example.com" }],
  include: ["/v1/"],
  exclude: ["/v1/internal/"],
});
```

Use `introspectRouter` when you need route descriptions before generation; `generateOpenAPI` accepts those descriptions. `include` and `exclude` use raw prefix matching on the final path (including `basePath`): `/v1` also matches `/v10`, so end a prefix with `/`. `exclude` applies to every path that passes the optional `include` filter, so an exclusion broader than an include can remove paths that include selected. A prefix ending in `/` keeps the parent path itself: `/v1/internal` stays in the contract, so add `"/v1/internal"` to `exclude` as well when that endpoint is internal (it also matches `/v1/internals`). Restrict included paths deliberately so internal routes do not enter a public contract. See the [core reference](/docs/reference/core) for schema conversion, parsing, validation, and integration hooks.
