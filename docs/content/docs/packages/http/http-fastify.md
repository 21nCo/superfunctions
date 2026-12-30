---
package: "@superfunctions/http-fastify"
description: Register a shared HTTP router as a Fastify plugin.
---

Use this adapter when your service already uses Fastify plugins, prefixes, or `inject()` for testing. Fastify owns the server and delegates the mounted requests to your portable router.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/http @superfunctions/http-fastify fastify
npm install --save-dev @types/node
```

## Register the plugin

Fastify exposes `/api/health`, and the router matches `/health`.

```ts
import Fastify from "fastify";
import { createRouter } from "@superfunctions/http";
import { toFastify } from "@superfunctions/http-fastify";

const router = createRouter({
  routes: [{ method: "GET", path: "/health", handler: () => Response.json({ ok: true }) }],
});

const app = Fastify();
await app.register(toFastify(router), { prefix: "/api" });
const response = await app.inject({ method: "GET", url: "/api/health" });
console.log(response.json()); // { ok: true }
await app.close();
```

## Main exports

- `toFastify(router)` returns an async plugin for `fastify.register()`. The plugin delegates requests from its catch-all route and strips only its own registration prefix before matching them in the shared router. Register it at the top level with the full mount prefix, such as `"/parent/api"`. Omit the trailing slash so the remaining path starts with `/`.

See the [HTTP router](/docs/packages/http), [adapter comparison](/docs/packages/http/overview), and [Fastify adapter README](https://github.com/21nCo/superfunctions/tree/dev/packages/http-fastify#readme).
