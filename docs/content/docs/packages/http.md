---
package: "@superfunctions/http"
description: Define HTTP routes and middleware once, then run them in your web framework.
---

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/http
```

## Define a route

`createRouter` matches a standard web `Request` against your routes. Handlers return a standard `Response`, so they can run on a web-standard runtime or behind a framework adapter.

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

## Run it in your framework

Keep your route definitions and pass the router to the adapter for your server. Adapters are available for Express, Fastify, Hono, Next.js, and SvelteKit. The [package README](https://github.com/21nCo/superfunctions/tree/dev/packages/http#readme) shows how to mount the router in each framework and configure request body limits.
