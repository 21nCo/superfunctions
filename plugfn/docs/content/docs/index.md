---
title: PlugFn
description: Connect third-party services once on your server and reuse the connection across your app.
---

PlugFn runs inside your own server and handles the integration plumbing for services such as
GitHub, Linear, ClickUp, Gmail and Notion: registering providers, OAuth sign-in and token
storage, webhook verification, provider actions, workflows and sync jobs. Your app keeps the
users, the database and the authorization rules; `@plugfn/client` is a small browser helper for
the routes you mount.

**Status:** `plugfn` 0.3.2 and `@plugfn/providers` 0.0.4 on npm. Pre-1.0, so the API can change
between minor releases. In TypeScript, GitHub, Linear, ClickUp, Gmail and Notion are supported;
Yahoo, iCloud and IMAP read inbound mail only; Outlook and the rest are beta or experimental. The
Python package is experimental. See [Provider status](/docs/provider-readiness).

## Start here

- [Getting started](/docs/getting-started): install, configure the runtime and mount its routes.
- [Provider status](/docs/provider-readiness): which providers are supported, in beta or experimental.
- [Connections and OAuth](/docs/connections-and-oauth): connect a user's account and store the tokens.
- [Security boundaries](/docs/security-boundaries): read before exposing routes.
