---
title: Frameworks
description: Production wiring for filefn behind every major web framework — Hono, Express, Bun, SvelteKit, Next.js, FastAPI, Flask.
---

# Frameworks

filefn exposes a single `router.handle(request: Request) → Response | null` per kernel. Every framework integration is a thin adapter that converts the framework's request/response into `Request`/`Response` and dispatches.

These pages are production-grade — they include CSRF, rate limiting, session wiring, and reverse-proxy guidance. The [Quickstart](https://filefn.com/docs/quickstart) versions are the minimal "boot it up" walkthroughs.

## Pages in this section

- [Hono (Node / Bun / Workers)](https://filefn.com/docs/frameworks/hono)
- [Express](https://filefn.com/docs/frameworks/express)
- [Bun (native)](https://filefn.com/docs/frameworks/bun)
- [SvelteKit](https://filefn.com/docs/frameworks/sveltekit)
- [Next.js](https://filefn.com/docs/frameworks/nextjs)
- [FastAPI (Python)](https://filefn.com/docs/frameworks/fastapi)
- [Flask (Python)](https://filefn.com/docs/frameworks/flask)
