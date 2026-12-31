---
title: Examples
description: End-to-end runnable filefn examples — full-stack demo and a production-shaped reference setup.
---

# Examples

The filefn repo ships two reference applications:

| Example | What it demonstrates | Stack |
| --- | --- | --- |
| [full-demo](https://filefn.com/docs/examples/full-demo) | Browser uploads, thumbnails, download / delete, smoke tests. | Hono server + SvelteKit client + memory adapter + local FS storage. |
| [production](https://filefn.com/docs/examples/production) | Multi-policy server with auth, processing, S3 storage, Postgres rows. | Hono + Drizzle + Postgres + S3 + thumbnails. |

The code is on GitHub under [filefn/examples](https://github.com/21nCo/superfunctions/tree/dev/filefn/examples).

## See also

- [Quickstart](https://filefn.com/docs/quickstart) — minimal walkthroughs.
- [Frameworks](https://filefn.com/docs/frameworks) — production wiring.
