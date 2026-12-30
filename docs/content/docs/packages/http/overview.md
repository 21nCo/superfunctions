---
title: HTTP and framework adapters
description: Choose the HTTP router, a framework adapter, or OpenAPI generation.
---

Start with the HTTP router to define routes, reusable middleware, and handlers that return Web `Response` objects. Add the adapter for your application's framework, or call the router directly if your runtime can provide a Web `Request`.

| Choose | When you need to |
| --- | --- |
| [HTTP router](/docs/packages/http) | Define portable routes, request context, and middleware. |
| [Express](/docs/packages/http/http-express) | Mount routes as Express middleware. |
| [Fastify](/docs/packages/http/http-fastify) | Register a Fastify plugin under a prefix. |
| [Hono](/docs/packages/http/http-hono) | Mount an API in a Hono app or worker. |
| [Next.js](/docs/packages/http/http-next) | Export HTTP methods from an App Router `route.ts` file. |
| [SvelteKit](/docs/packages/http/http-sveltekit) | Export HTTP methods from a `+server.ts` file. |
| [OpenAPI](/docs/packages/http/http-openapi) | Generate an OpenAPI document from route metadata. |

Express, Fastify, and Hono let you mount a router under a framework prefix. In the linked examples, their adapters pass paths relative to that mount. Next.js and SvelteKit pass the original request, so configure the router's `basePath` or route paths to match the public URL.

The Hono adapter currently requires Hono 4.

See [Choosing](/docs/choosing) for other package families and [Packages](/docs/packages) for the full shared package map.
