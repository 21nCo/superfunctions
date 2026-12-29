---
package: "@superfunctions/http"
description: Define HTTP routes and middleware once, then run them in your web framework.
---

Define a portable API with Web-standard `Request` and `Response` objects. Use the router directly in a fetch-based runtime or in tests, or mount the same handlers through a framework adapter.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/http
```

## Define a route

```ts
import { createRouter } from "@superfunctions/http";

const router = createRouter({
  routes: [
    {
      method: "GET",
      path: "/health",
      handler: () => Response.json({ ok: true }),
    },
  ],
});

const response = await router.handle(new Request("https://example.com/health"));
console.log(await response.json()); // { ok: true }
```

## Main exports

- `createRouter(options)` builds a router from `Route` objects and optional `Middleware`. Its `handle(request)` method matches the request and returns a response.
- `RouteContext` provides path parameters, query parameters, the URL, and `json()`, `formData()`, and `text()` body readers.
- `RouterError` and subclasses such as `BadRequestError` represent HTTP failures.
- `corsMiddleware` from `@superfunctions/http/middleware` adds CORS handling.

For runtime wiring, see [HTTP and framework adapters](/docs/packages/http/overview). The [package README](https://github.com/21nCo/superfunctions/tree/dev/packages/http#readme) covers middleware, observability, and body size limits.
