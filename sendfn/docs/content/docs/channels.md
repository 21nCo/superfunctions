---
title: Channels
description: Send email, SMS (development only), WhatsApp and push with the TypeScript SDK.
---

The client has one method per channel. Each needs its provider configured (see
[Providers](/docs/providers)), and each takes a `userId` so the send and its events can be looked up
later. Every call returns the stored transaction record.

## Email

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
