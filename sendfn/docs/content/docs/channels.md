---
title: Channels
description: Send email, SMS (development only), WhatsApp and push with the TypeScript SDK.
---

The client has one method per channel. Each needs its provider configured (see
[Providers](/docs/providers)), and each takes a `userId` so the send and its events can be looked up
later. Every call returns the stored transaction record.

## Email

With the database-backed client:

```ts
await client.email({
  userId: "user-123",
  to: "user@example.com",
  subject: "Your receipt",
  html: "<p>Thanks for your order.</p>",
  text: "Thanks for your order.",
  idempotencyKey: "receipt-order-42",
});
```

In a Cloudflare Worker, the `sendfn/edge` client stores nothing. It has no templates, `bulkEmail` or
suppression check, and it refuses an `idempotencyKey` unless its only provider supports keys. See
[Provider fallback](#provider-fallback) for a send from a Worker.

`to`, `cc` and `bcc` take one address or an array. You can also pass `from`, `replyTo`,
`attachments` (`{ filename, content, contentType? }`), `headers`, `tags` and `metadata`. To send
from a template, register it once with `client.registerTemplate({ id, name, subject, html, variables })`, then
pass `templateId` and `templateData` instead of `subject` and `html`.
`client.bulkEmail([...])` sends several.

Unless you turn it off with `options.suppressionEnabled: false`, each `client.email` call checks
every `to`, `cc` and `bcc` address against the suppression list before sending. If any one is
suppressed, that call fails with `SENDFN_SUPPRESSED` (the error's `details.recipient` names the
address) and that email isn't sent. A retry that returns an existing transaction right away skips
the check; see [idempotency](/docs/idempotency) for retries of a transaction that is still
pending. `client.bulkEmail` sends each
message on its own, several at a time, so one suppressed message rejects the batch while others
may already have been sent.

### Provider fallback

After `sendfn` 0.0.8, or built from source, `emailProviders` takes an ordered list instead of
`emailProvider`. These clients send through Cloudflare Email, and through Resend when Cloudflare Email
could not send.

`sendfn` 0.0.8 does not accept `emailProviders`: in JavaScript, each email then fails with an error that
no provider is configured. `npm view sendfn version` shows the version that `npm install sendfn` gives
you. While that is 0.0.8, use one provider, as in
[Cloudflare Email](/docs/providers#email-cloudflare-email), or build the package from source:

```sh
git clone https://github.com/21nCo/superfunctions.git
cd superfunctions
npm ci
npx turbo run build --filter=sendfn
npm pack --workspace sendfn/typescript
```

The last command writes a `.tgz` file. Install it in your app with `npm install <path to the .tgz file>`.

In a Cloudflare Worker, import everything from `sendfn/edge`, which needs no database:

```ts
import { cloudflareEmailAdapter, createSendFn, resendAdapter, type CloudflareSendEmailBinding } from "sendfn/edge";

export function createMailClient(env: { EMAIL: CloudflareSendEmailBinding; RESEND_API_KEY: string }) {
  return createSendFn({
    emailProviders: [
      cloudflareEmailAdapter({ binding: env.EMAIL }),
      resendAdapter({ apiKey: env.RESEND_API_KEY }),
    ],
    email: { fromEmail: "noreply@yourdomain.com" },
  });
}
```

Send with it from your Worker's handler, without an `idempotencyKey`:

```ts
await createMailClient(env).email({
  userId: "user-123",
  to: "user@example.com",
  subject: "Your receipt",
  html: "<p>Thanks for your order.</p>",
  text: "Thanks for your order.",
});
```

The database-backed client needs Node.js APIs and a `database`. In a Worker with a
compatibility date before 2026-08-04, turn on the
[`nodejs_compat`](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) compatibility flag for
it; later dates include it:

```ts
import { createSendFn, resendAdapter } from "sendfn"; // or "sendfn/edge", without `database`
import { cloudflareEmailAdapter } from "sendfn/adapters/cloudflare-email";

const client = createSendFn({
  database,
  emailProviders: [
    cloudflareEmailAdapter({ binding: env.EMAIL }),
    resendAdapter({ apiKey: env.RESEND_API_KEY }),
  ],
  email: { fromEmail: "noreply@yourdomain.com" },
});
```

`env.EMAIL` is the Worker's `send_email` binding (see
[Cloudflare Email](/docs/providers#email-cloudflare-email)). Verify the sender's domain with both
providers. On Workers Free, also verify each recipient's address in Cloudflare; sending to any other
recipient needs Workers Paid.

- The next provider is tried only when the failure shows that the message was not sent, such as a rate
  limit. A refused message, such as one with an invalid recipient, ends the send. So does a recipient
  that your Cloudflare plan does not allow (`E_RECIPIENT_PLAN_RESTRICTED`): Resend is not tried.
- After a timeout or another failure where the message may already have been sent, the send fails and
  the next provider is not tried. Set `failoverOnUncertain: true` to try it anyway; the recipient can
  then get the message twice.
- Mail with attachments does not fall back to the next provider, because Cloudflare Email refuses
  attachments; send it with a separate client that uses only Resend.
- The result's `provider` names the provider that sent the message, and `attempts` lists every provider
  tried. When the providers fail to send, the call throws `EmailProviderError` with the same `attempts`.
  A message that fails a check before the first provider is tried, such as one with an invalid address,
  throws an error without `attempts`.
- With the database-backed client, a retry with the `idempotencyKey` of an interrupted send can end as
  failed with `SENDFN_AMBIGUOUS_PENDING`, and no provider is called. Any `attempts` are then the ones
  stored for the interrupted send. See [idempotency](/docs/idempotency).
- `sendfn/edge` refuses an `idempotencyKey` when the list has more than one provider.

## SMS (development only)

```ts
await client.sms({ userId: "user-123", to: "+15555550123", message: "Your code is 554433" });
```

SendFn ships only `consoleSmsAdapter()`, which logs the message. To deliver SMS, pass your own
object that implements the `SmsProvider` interface as `smsProvider`.

## WhatsApp

```ts
await client.whatsapp({ userId: "user-123", to: "+15555550123", message: "Your table is ready" });
```

Set `previewUrl: true` to let WhatsApp show a link preview.

## Push

Register each device token first. `push` sends to every active device of the user (or users):

```ts
await client.registerDevice({ userId: "user-123", token: deviceToken, platform: "ios" });

await client.push({
  userId: "user-123",
  title: "Order shipped",
  body: "Your order is on its way.",
  data: { orderId: "42" },
});
```

`platform` is `"ios"`, `"android"` or `"web"`. Push also takes `imageUrl`, `badge`, `sound`,
`priority` (`"high"` or `"normal"`), `ttl` and `collapseKey`. Manage tokens with `getDevices`,
`refreshDeviceToken`, `deactivateDevice` and `cleanupInactiveDevices(olderThan)`.
`client.bulkPush([...])` sends several notifications.
