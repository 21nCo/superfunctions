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

Routes are published by default. Mark admin and other internal routes with `meta: { internal: true }` to omit them and their route-only schemas from the generated document. If the route already has metadata, add `internal: true` alongside its existing fields. `hidden: true` is an alias. `fromRouter`, `apifn generate` and `apifn check` fail if a published route has a `$ref` into an internal route, so define shared schemas on a published route. These flags only affect documentation. Protect the route with your usual authorization checks.

Use `introspectRouter` when you need route descriptions before generation. `generateOpenAPI` accepts those descriptions. `introspectRouter` leaves internal routes out, so generating from its output cannot report a `$ref` into one. Use `fromRouter` for that check. `include` and `exclude` use raw prefix matching on the final path, including `basePath`. A prefix of `/v1` also matches `/v10`. A prefix of `/v1/internal/` matches descendants and leaves the parent path eligible. A route is omitted if its metadata marks it internal or its path matches `exclude`, even when it matches `include`.

When compared against a base contract, `apifn check` reports a previously published route marked internal as a breaking removal. Deleting a route that was already internal leaves the published contract unchanged. See the [core reference](/docs/reference/core) for schema conversion, parsing, validation, and integration hooks.
