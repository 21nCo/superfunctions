---
title: Authentication and OAuth
description: Choose a request authentication contract or the OAuth building blocks for your integration.
---

Use [AuthFn](https://authfn.com/docs) when your app needs to sign users in, link accounts or manage sessions. The shared packages on this page let you accept an existing authentication system in your library or assemble an OAuth integration in your app.

| Package | Use it when |
| --- | --- |
| [Auth](/docs/packages/auth/auth) | Your library or middleware needs a common contract for authenticating requests and authorizing resource access. |
| [OAuth core](/docs/packages/auth/oauth-core) | You own the OAuth lifecycle and need authorization URLs, Proof Key for Code Exchange (PKCE) and callback state checks. |
| [OAuth flow](/docs/packages/auth/oauth-flow) | You want one service to start a connection, complete its callback, refresh tokens and disconnect it. |
| [OAuth HTTP](/docs/packages/auth/oauth-http) | You own the lifecycle and need a client for token exchange and revocation. |
| [OAuth providers](/docs/packages/auth/oauth-providers) | You need bundled provider endpoints, scope defaults or policy checks. |
| [OAuth router](/docs/packages/auth/oauth-router) | You need reusable HTTP routes around a flow service. |
| [OAuth storage](/docs/packages/auth/oauth-storage) | You need stores for temporary state, tokens or consent records. |
| [OAuth testing](/docs/packages/auth/oauth-testing) | You need fake provider descriptors, browser flow fixtures or in-memory stores for tests. |

## Connect an external account

Start with [OAuth flow](/docs/packages/auth/oauth-flow). Provide a descriptor from [OAuth providers](/docs/packages/auth/oauth-providers) or supply your own. Give the flow a state store and token vault from [OAuth storage](/docs/packages/auth/oauth-storage). Add [OAuth router](/docs/packages/auth/oauth-router) to mount start, callback and disconnect routes in your app.

If your application coordinates those steps itself, use [OAuth core](/docs/packages/auth/oauth-core) for authorization and callback state, and [OAuth HTTP](/docs/packages/auth/oauth-http) for the provider calls.

Browse the [package directory](/docs/packages) for current releases.
