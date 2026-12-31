---
package: "@superfunctions/http-sveltekit"
description: Use a shared HTTP router in a SvelteKit server endpoint.
---

Use this adapter in a SvelteKit `+server.ts` endpoint when the same handler logic also needs to run in another runtime. The adapter forwards the event's Web `Request` to the router.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/http @superfunctions/http-sveltekit @sveltejs/kit
```

## Export an endpoint handler

In `src/routes/api/health/+server.ts`, export the handler as `GET`. The original request URL includes `/api`, so the router uses that prefix as its `basePath`.

```ts
import { createRouter } from "@superfunctions/http";
import { toSvelteKitHandler } from "@superfunctions/http-sveltekit";

const router = createRouter({
  basePath: "/api",
  routes: [{ method: "GET", path: "/health", handler: () => Response.json({ ok: true }) }],
});

export const GET = toSvelteKitHandler(router);
```

## Main exports

- `toSvelteKitHandler(router)` returns one handler that can be assigned to the method export you need.
- `toSvelteKitHandlers(router)` returns handlers for `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, and `HEAD`.

See the [HTTP router](/docs/packages/http), [adapter comparison](/docs/packages/http/overview), and [SvelteKit adapter README](https://github.com/21nCo/superfunctions/tree/dev/packages/http-sveltekit#readme).
