---
package: "@superfunctions/http-express"
description: Mount a shared HTTP router as Express middleware.
---

Use this adapter in an existing Express application to keep routes portable while Express manages mounting and middleware. It converts the Express request to a Web `Request` and writes the router's `Response` back to Express.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/http @superfunctions/http-express express
npm install --save-dev @types/express@5
```

For an existing Express 4 project, use `@types/express@4` instead.

## Mount the router

Here, a request to `/api/health` matches the router's `/health` route.

```ts
import express from "express";
import { createRouter } from "@superfunctions/http";
import { toExpress } from "@superfunctions/http-express";

const router = createRouter({
  routes: [{ method: "GET", path: "/health", handler: () => Response.json({ ok: true }) }],
});

const app = express();
app.use("/api", toExpress(router));
app.listen(3000);
```

## Main exports

- `toExpress(router)` returns an Express request handler. The shared router sees a path relative to the Express mount.
- For JSON requests, register `express.json()` before the adapter. For a handler that verifies the original body bytes, use `express.raw({ inflate: false })` with a matching `type` on that route before any JSON parser consumes its body. With inflation disabled, Express rejects compressed requests with HTTP 415. The default raw parser decompresses them before the adapter receives the body.

See the [HTTP router](/docs/packages/http), [adapter comparison](/docs/packages/http/overview), and [Express adapter README](https://github.com/21nCo/superfunctions/tree/dev/packages/http-express#readme).
