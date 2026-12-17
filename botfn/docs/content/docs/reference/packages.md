---
title: Packages
description: Current BotFn package map and public entry points.
---

| Package | Role and public entry point |
| --- | --- |
| `@superfunctions/botfn-discord-bot` | Cloudflare Discord interactions Worker; root exports the compiled app, `/core` exports `createBotApp`. |
| `@superfunctions/botfn-bot-slack` | Slack events Worker, not published to npm; deploy it from `botfn/bot-slack`. |
| `@superfunctions/botfn-persistence-service` | PostgreSQL-backed tRPC Worker; `/client` exports `createPersistenceClient`, `/core` exports `createPersistenceApp`. |
| `@superfunctions/botfn-discord-core` | Discord signature verification and interaction helpers. |
| `@superfunctions/botfn-slack-core` | Slack signature verification. |
| `@superfunctions/botfn-github-integration` | GitHub App auth, request client, and one-off requests. |
| `@superfunctions/botfn-linear-integration` | Linear GraphQL client and issue/team helpers. |
| `@superfunctions/botfn-shared-types` | Shared Zod schemas and TypeScript types. |
| `@superfunctions/botfn-admin` | Optional admin capability, client, adapter, and operator service; `@superfunctions/admin` is a peer dependency. |

All BotFn packages use the `@superfunctions/botfn-*` names. There is no unscoped `botfn`
package.

Discord core, GitHub, Linear, and shared-types packages export compiled ESM and
TypeScript declarations, not TypeScript source. The Discord bot and persistence
service also export compiled ESM and declarations; import the persistence client
from `@superfunctions/botfn-persistence-service/client`, never `/src/client`.
Slack core provides compiled ESM and CommonJS. In a clone of the repository, build
the packages before using these exports; don't import from `src`.

The Discord bot depends on the shared-types, discord-core, GitHub, Linear, and
persistence-service foundations at their declared versions. The Discord bot, persistence
service, and library packages are at 0.0.2 on npm; `@superfunctions/botfn-admin` is at 0.1.1.
