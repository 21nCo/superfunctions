---
package: "@superfunctions/http-openapi"
description: Generate OpenAPI 3.1 from explicit HTTP route metadata.
---

Generate an OpenAPI 3.1 document from the same route definitions your API uses. Use it in a build script to serialize or compare your API description without running a web server.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/http @superfunctions/http-openapi
```

## Describe an endpoint

```ts
import { createRouter } from "@superfunctions/http";
import { generateOpenApiDocument } from "@superfunctions/http-openapi";

const router = createRouter({
  routes: [{
    method: "GET",
    path: "/health",
    handler: () => Response.json({ ok: true }),
    meta: { openapi: { operationId: "getHealth" } },
  }],
});

const document = generateOpenApiDocument({
  title: "Service API",
  version: "1.0.0",
  routers: [router],
});
console.log(JSON.stringify(document, null, 2));
```

If all documented routes are served under `/api` through the router's `basePath` or a framework mount, serialize `{ ...document, servers: [{ url: "/api" }] }`. The generated path is still `/health`, so OpenAPI clients combine it with the server URL and call `/api/health`.

## Main exports

- `generateOpenApiDocument(input)` takes a title, an API version, and objects with a `getRoutes()` method. It includes routes that supply `meta.openapi` unless `include` is false.
- `OpenApiGenerationError` reports incomplete metadata, such as a missing `operationId`, and duplicate methods at the same normalized path.
- `GenerateOpenApiDocumentInput` and `OpenApiRouter` describe the input contract.

The generator turns paths such as `/records/:id` into `/records/{id}` and declares those parameters as required strings. Supply request and response schemas in the route metadata when you need them in the document.

See the [HTTP router](/docs/packages/http), [HTTP package comparison](/docs/packages/http/overview), and [generator source](https://github.com/21nCo/superfunctions/blob/dev/packages/http-openapi/src/generate.ts).
