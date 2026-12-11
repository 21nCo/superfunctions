---
title: BotFn
description: Build and operate Discord and Slack bot integrations.
---

BotFn is a set of packages for chat bots on Cloudflare Workers: a Discord bot that links Discord
threads to GitHub and Linear issues, a small Slack event receiver, shared helpers for Discord,
Slack, GitHub and Linear, a PostgreSQL persistence service, and an optional admin capability.
They are separate packages and services, not one deployable bot.

The Discord Worker verifies signed interactions, acknowledges slash commands, then calls GitHub or
Linear and can record issue-to-thread links. The Slack Worker verifies signed requests and
acknowledges events; it doesn't act on them yet.

**Status:** early. The libraries are on npm at 0.0.2 (`@superfunctions/botfn-*`), and
`@superfunctions/botfn-admin` at 0.1.1. The Discord bot and persistence service are also on npm,
but you deploy them as Workers from a clone of the repository. The Slack receiver is not
published. Everything is pre-1.0 and can change between releases. There is no Python package.

Start with [getting started](/docs/getting-started), then read the [Discord](/docs/discord-bot),
[Slack](/docs/slack-bot) and [persistence](/docs/persistence) guides. The
[package map](/docs/reference/packages) lists every package and its entry points.
