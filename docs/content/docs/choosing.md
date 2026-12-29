---
title: Choosing
description: Pick a Superfunction or a shared package for the job you need to do.
---

Choose a function when you want a complete area of application behavior, such as account sessions or file uploads. Start with a shared package when you need a router, adapter or contract inside a service you already own.

## Choose a function

| I need to | Start with |
| --- | --- |
| Sign users in or manage their sessions and identity | [AuthFn](https://authfn.com/docs) |
| Manage billing and subscriptions | [BillFn](https://billfn.com/docs) |
| Handle file uploads, downloads and file lifecycle | [FileFn](https://filefn.com/docs) |
| Add search to my application | [SearchFn](https://searchfn.com/docs) |

See the full list with its published status and function-level docs. [Functions](/docs/functions)

## Choose a shared package

| I need to | Start with |
| --- | --- |
| Define HTTP routes and mount them in my application | [`@superfunctions/http`](/docs/packages/http) with the adapter for Express, Fastify, Hono, Next.js or SvelteKit |
| Use a common contract for users and API keys with my existing authentication provider | `@superfunctions/auth` |
| Build an OAuth installation flow | `@superfunctions/oauth-flow` for orchestration, or `@superfunctions/oauth-core` for the provider-neutral types and contracts |
| Work with structured records through a database adapter | `@superfunctions/db` |
| Store objects behind one interface | `@superfunctions/storage` and the provider adapter for your deployment |
| Work with shared file types and utilities | `@superfunctions/files` |
| Run background jobs or send signed webhooks | `@superfunctions/queue` or `@superfunctions/webhooks` |
| Use shared HTTP and database contracts from Python | `superfunctions-core` with the FastAPI, Flask or SQLAlchemy integration as needed |

Check which packages you can install and which already have a reference page. [Package map](/docs/packages)

## Add an operator console

If your installation needs an operator UI over function-owned administrative APIs, see what the self-hosted console supports today. [Super Console](/docs/super-console)
