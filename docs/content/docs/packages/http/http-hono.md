---
package: "@superfunctions/http-hono"
description: Mount a shared HTTP router in a fetch-based Hono application.
---

Use this adapter to share route definitions with a Hono service or worker. Hono supplies the Web `Request`, and the adapter handles the mount path before handing it to the router.

<!-- package-facts -->

## Install

The current adapter release requires Hono 4.

```sh
npm install @superfunctions/http @superfunctions/http-hono hono@4
```

## Mount the router

```ts
import { Hono } from "hono";
import { createRouter } from "@superfunctions/http";
import { toHono } from "@superfunctions/http-hono";

const router = createRouter({
  routes: [{ method: "GET", path: "/health", handler: () => Response.json({ ok: true }) }],
});

const app = new Hono();
app.route("/api", toHono(router));
const response = await app.request("/api/health");
console.log(await response.json()); // { ok: true }
```

## Main exports

- `toHono(router, options?)` returns a Hono app that you can mount with `app.route()`. In this example the shared router receives `/health`.
- `ToHonoOptions` accepts a `mountPath` override if the adapter cannot infer the prefix.
- `observabilityMiddleware(options)` observes Hono requests when configured with an observability instance.

See the [HTTP router](/docs/packages/http), [adapter comparison](/docs/packages/http/overview), and [Hono adapter README](https://github.com/21nCo/superfunctions/tree/dev/packages/http-hono#readme).
