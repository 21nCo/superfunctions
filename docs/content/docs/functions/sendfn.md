---
title: SendFn
description: Self-hosted transactional messaging for email, WhatsApp, and push with provider adapters, delivery events, and suppression lists.
---

SendFn sends transactional email, WhatsApp, and push notifications from your own backend through providers you choose (such as AWS SES, Resend, Meta WhatsApp, APNS, and FCM). It persists send records and delivery events in your database, enforces an email suppression list, supports idempotency keys, and can expose an HTTP API. Check [Functions](/docs/functions) for current release status.

## When to use it

- You want one messaging interface across email, WhatsApp, and mobile push with delivery tracking and suppression checks stored in your own database.
- You want to switch or combine providers (for example AWS SES and Resend) without rewriting application call sites.
- You need idempotent sends, SES webhook ingestion, or transactional delivery for [AuthFn](/docs/functions/authfn) and [MailFn](/docs/functions/mailfn).

## When not to use it

- You need production SMS delivery; SMS currently ships only a console adapter for local development.
- You want a marketing campaign builder with visual newsletters, audience segmentation, and managed sending infrastructure.

## Install

```sh
npm install sendfn @superfunctions/db zod
```

Install the optional provider SDK you use in production (for example `@aws-sdk/client-ses` for AWS SES). For Cloudflare Workers using `sendfn/edge` with the Cloudflare Email Service binding, `npm install sendfn` is sufficient. See [Package map](/docs/packages) for shared package releases.

## Smallest example

Create a SendFn client with the in-memory database and the development console SMS adapter, send one message, and close the client:

```js
import { sendfn, consoleSmsAdapter } from "sendfn";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const client = sendfn({
  database: memoryAdapter({ debug: false }),
  smsProvider: consoleSmsAdapter(),
});

const sms = await client.sms({
  userId: "user-123",
  to: "+15555550123",
  message: "Hello from SendFn",
});
console.log(sms.id, sms.status);

await client.close();
```

Expect a logged `[SMS]` line followed by the generated message ID and `sent`. For production, swap `memoryAdapter` for a durable `@superfunctions/db` adapter with SendFn's tables and configure a real email, WhatsApp, or push provider.

## Server setup

SendFn does not follow the [common pattern](/docs/common-pattern). It starts in one step with `sendfn({ database, ... })` and returns a channel client with `email`, `whatsapp`, `push`, `sms`, and `close` methods, rather than a two-step declaration and `createServer` call.

## What it works with

- `@superfunctions/db` database adapters, `@superfunctions/delivery` contracts, and [`@superfunctions/http`](/docs/packages/http) adapters when exposing the optional HTTP API.
- [AuthFn](/docs/functions/authfn) for OTP email delivery, [MailFn](/docs/functions/mailfn) through `@mailfn/sendfn` for outbound mail, and `@sendfn/admin` for [Super Console](/docs/super-console).
- A Python SDK (`sendfn` on PyPI, with a smaller surface than the TypeScript package).

## Full documentation

Read the [SendFn docs](https://sendfn.com/docs) for channel guides, provider configuration, suppression handling, webhooks, and the HTTP API. See [Functions](/docs/functions) for current release status.
