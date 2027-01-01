---
title: AuthFn
description: Self-hosted authentication and session kernel with modular plugins for passwords, OTP, social OAuth, API keys, and 2FA.
---

AuthFn is a self-hosted authentication and session kernel you mount on your own backend and database. Cookie and bearer-token sessions are built in, while sign-in methods such as passwords, email OTP, social OAuth, API keys, TOTP two-factor, multi-region routing, and OAuth provider routes are added as separate plugins. Check [Functions](/docs/functions) for current release status.

## When to use it

- You want full ownership of user, session, and credential tables in your own database with no hosted auth vendor.
- You want to enable only the authentication methods you need so unused plugins do not add routes or tables.
- You need a consistent session and error envelope across Node.js, browser clients, Python backends, and native mobile apps.

## When not to use it

- You only need to validate tokens from an existing external identity provider; use the token verifier that provider supports. `@superfunctions/auth` can wrap a verifier you supply, and the shared OAuth packages in the [Package map](/docs/packages) are for connection flows, not token validation.
- You want a hosted authentication service with pre-hosted sign-in pages and managed email delivery.

## Install

```sh
npm install authfn@0.13.1 @superfunctions/db@0.3.4
```

`@superfunctions/db@0.3.4` matches the database adapter version used by `authfn@0.13.1`. Add only the plugins you need (`@authfn/password`, `@authfn/email-otp`, `@authfn/social-oauth`, `@authfn/api-keys`, `@authfn/two-factor`) and `@authfn/client` or `@authfn/svelte` for browsers. See [Package map](/docs/packages) for shared package releases.

## Smallest example

Declare an AuthFn app, start it with an in-memory database, and check the session endpoint:

```js
import { authfn } from "authfn";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const app = authfn({ namespace: "authfn", plugins: [] });
const auth = app.createServer({ database: memoryAdapter({ debug: false }) });

const response = await auth.router.handler(new Request("http://localhost/auth/session"));
console.log(response.status, await response.text());
```

Expect HTTP 200 with `data.session` set to `null` because the request has no session cookie (plus a startup warning until rate limiting is enabled). For production, add sign-in plugins, enable rate limiting, and swap `memoryAdapter` for a durable `@superfunctions/db` adapter.

## Server setup

AuthFn follows the [common pattern](/docs/common-pattern). `authfn({ namespace, plugins })` returns a side-effect-free declaration with `getSchema()` for migrations, and `app.createServer({ database, ... })` wires runtime services and returns `auth.router` and `auth.provider`.

## What it works with

- `@superfunctions/db` adapters, `@superfunctions/auth` contracts (`auth.provider`), and [`@superfunctions/http`](/docs/packages/http) adapters for Express, Fastify, Hono, Next.js, and SvelteKit.
- [SendFn](/docs/functions/sendfn) for delivering OTP and verification emails, [DataFn](/docs/functions/datafn), [FileFn](/docs/functions/filefn), and [BillFn](/docs/functions/billfn) for authenticated request subjects, and `@authfn/admin` for [Super Console](/docs/super-console).
- Python (`authfn`) and Swift (`AuthFnClient`) SDKs.

## Full documentation

Read the [AuthFn docs](https://authfn.com/docs) for plugin setup, framework mounting, database migrations, and API reference. See [Getting started](/docs/getting-started) for a step-by-step walkthrough and [Functions](/docs/functions) for current release status.
