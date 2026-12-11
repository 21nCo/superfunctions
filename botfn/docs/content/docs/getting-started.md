---
title: Getting started
description: Use the BotFn libraries in your own bot, or deploy the Discord and Slack Workers.
---

## Use the libraries in your own bot

The helper packages install from npm and work in any Worker, or in Node 20 or later: they verify signatures with the global Web Crypto API (`crypto.subtle`), which older Node versions don't expose by default.

Install the ones you use. For example, for Discord and Slack signature verification:

```sh
npm install @superfunctions/botfn-discord-core @superfunctions/botfn-slack-core
```

- `@superfunctions/botfn-discord-core` verifies Discord interaction signatures, with
  helpers to read command options and edit the interaction response.
- `@superfunctions/botfn-slack-core` verifies Slack request signatures.
- `@superfunctions/botfn-github-integration` and `@superfunctions/botfn-linear-integration` are
  small GitHub App and Linear API clients.
- `@superfunctions/botfn-shared-types` has the Zod schemas the other packages share.

The [package map](/docs/reference/packages) lists their entry points.

## Deploy the Discord bot or Slack receiver

The bots are Cloudflare Workers that you deploy from a clone of the repository. Clone
[21nCo/superfunctions](https://github.com/21nCo/superfunctions), install dependencies at the root
and build the BotFn packages as the [BotFn README](https://github.com/21nCo/superfunctions/tree/dev/botfn#development)
describes. Then run each Worker's scripts from its own folder. `npm run dev` runs the Worker
locally until you stop it. For the Discord bot, run `npm run deploy` when you're ready to deploy to Cloudflare:

```sh
cd botfn/bot-discord
npm run dev        # local Worker; stop it with Ctrl+C
npm run deploy     # deploy to Cloudflare
```

The Slack receiver has no `deploy` script and no Wrangler config. Deploy it with `deploy:cloudflare`, passing a Worker name and a compatibility date:

```sh
cd botfn/bot-slack
npm run deploy:cloudflare -- --name my-slack-bot --compatibility-date 2026-12-01
```

Cloudflare Workers is the only supported deployment target.

- **Discord:** register the four slash commands with `npm run register-commands` after putting
  `DISCORD_TOKEN` and `DISCORD_CLIENT_ID` in a local `.env`, then set the Worker secrets. See
  [Discord bot](/docs/discord-bot).
- **Slack:** `botfn/bot-slack` handles URL verification and acknowledges signed events. Use it
  as a starting point for a receiver, not a complete Slack bot. See [Slack receiver](/docs/slack-bot).
- **Persistence:** deploy `botfn/persistence` if you want issue-to-thread records. See
  [Persistence service](/docs/persistence).
