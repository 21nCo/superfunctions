---
package: "@superfunctions/http-next"
description: Use a shared HTTP router in a Next.js App Router route file.
---

Use this adapter to keep API handlers portable inside a Next.js App Router application. Next.js selects the route file, and the adapter passes the original Web `Request` to the shared router.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/http @superfunctions/http-next next
```

## Export a route handler

In `app/api/health/route.ts`, export the method your route handles. The request keeps its full pathname, so the router's `basePath` and route path combine to match `/api/health`.

```ts
import { createRouter } from "@superfunctions/http";
import { toNextHandlers } from "@superfunctions/http-next";

const router = createRouter({
  basePath: "/api",
  routes: [{ method: "GET", path: "/health", handler: () => Response.json({ ok: true }) }],
});

const handlers = toNextHandlers(router);

export function GET(request: Request) {
  return handlers.GET(request, {});
}
```

## Main exports

- `toNextHandlers(router)` returns `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, and `HEAD` handlers. Call the methods the file should serve. The wrapper above exposes only the request to Next.js and leaves path matching to the shared router.
- `NextHandler` describes an adapter handler. Read path parameters from the shared router's context inside your route.

See the [HTTP router](/docs/packages/http), [adapter comparison](/docs/packages/http/overview), and [Next.js adapter README](https://github.com/21nCo/superfunctions/tree/dev/packages/http-next#readme).
