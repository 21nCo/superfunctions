---
title: SendFn
description: The recommended mail adapter. Send authfn codes through SendFn, with Cloudflare Email first and Resend as the fallback.
---

# SendFn

SendFn is the recommended way to send authfn's mail. `createSendFnDeliveryProvider` turns a SendFn email client into the `delivery` provider that authfn needs, and SendFn handles the vendors, including the fallback from one to the next.

```bash
npm install sendfn
```

## Cloudflare Email first, Resend as the fallback

This setup runs in a Cloudflare Worker. `env.EMAIL` is a `send_email` binding, and `env.RESEND_API_KEY` is a secret.

Verify the sender domain in `email.from` with both Cloudflare Email and Resend. SendFn uses the same sender for both providers.

```ts
import type { AuthFnDeliveryProvider } from 'authfn';
import {
  cloudflareEmailAdapter,
  createSendFn,
  createSendFnDeliveryProvider,
  resendAdapter,
  type CloudflareSendEmailBinding,
} from 'sendfn/edge';

interface MailEnv {
  EMAIL: CloudflareSendEmailBinding;
  RESEND_API_KEY: string;
}

export function createDelivery(env: MailEnv): AuthFnDeliveryProvider {
  const client = createSendFn({
    emailProviders: [
      cloudflareEmailAdapter({ binding: env.EMAIL }),
      resendAdapter({ apiKey: env.RESEND_API_KEY }),
    ],
    email: { from: 'AcmeApp <auth@acme.example>' },
  });
  return createSendFnDeliveryProvider(client);
}
```

Pass it to the server as runtime config. With the password plugin, set the same `delivery` in `pluginRuntime.password.otp` too:

```ts
authApp.createServer({
  database,
  pluginRuntime: { emailOtp: { delivery: createDelivery(env) } },
});
```

`emailProviders` needs a `sendfn` release after 0.0.8, or a build from source. With 0.0.8, set one provider instead: `emailProvider: cloudflareEmailAdapter({ binding: env.EMAIL })`.

## When the fallback is used

- SendFn tries Resend only when the Cloudflare failure shows that the message was not sent, such as a rate limit.
- When Cloudflare may already have accepted the message, SendFn stops, so nobody gets the same code twice. `failoverOnUncertain: true` tries Resend then too, and a user can get two emails.
- When no provider sends the message, authfn answers with `AUTHFN_DELIVERY_FAILED`.

On Workers Free, Cloudflare Email sends only to verified destination addresses. Sending to other recipients requires Workers Paid. Cloudflare refuses those recipients on Workers Free with `E_RECIPIENT_PLAN_RESTRICTED`, and SendFn does not try Resend.

The challenge's `deliveryMetadata` records the `provider` that sent the message, and SendFn's `transactionId`.

## Store what was sent

`sendfn/edge` stores nothing. To keep transactions and events in your database, install the database client's peers with `npm install sendfn @superfunctions/db@0.4.3 zod@4`. Import `createSendFn` and `createSendFnDeliveryProvider` from `sendfn`, add `database` to the config, and use `email: { fromEmail: 'auth@acme.example', fromName: 'AcmeApp' }` as the sender config. `fromName` is optional. Keep the same provider list.

Before switching to the database-backed client, use your migration tooling to apply the schema returned by `getSchema()` from `sendfn` to the configured database. See the [SendFn persistence guide](https://sendfn.com/docs/persistence-and-events#tables) for the table definitions.

## Change the message

authfn supplies a subject, text and HTML for each purpose, and SendFn sends them as they are. To use your own words, set [`pluginRuntime.emailOtp.message`](../../plugins/email-otp#message-resolver).
