---
title: Mail adapters
description: Send authfn's mail through SendFn, or implement the delivery contract for the provider you already use.
---

# Mail adapters

authfn doesn't ship a mail SDK. The recommended path is [SendFn](./sendfn): `createSendFnDeliveryProvider` gives you a ready `delivery` provider, with Cloudflare Email first and Resend as the fallback.

You can also write your own. The email-OTP plugin (`authFnEmailOtpPlugin`) takes a `delivery` provider with a single `send` method:

```ts
interface AuthFnDeliveryProvider {
  send(input: AuthFnDeliveryRequest): Promise<AuthFnDeliveryResult> | AuthFnDeliveryResult;
  emit?(event: AuthFnOtpChallengeLifecycleEvent): Promise<void> | void;
}

interface AuthFnDeliveryRequest extends EmailDeliveryRequest {
  channel: 'email';
  kind: 'authfn.otp';
  challengeId: string;
  purpose: 'verify-email' | 'sign-in' | 'sign-up' | 'reset-password';
  email: string;
  code: string;

  // Inherited from EmailDeliveryRequest
  to: string | string[]; // the same address as `email`
  userId?: string; // the challenge ID, not the ID of a user record
  subject?: string; // authfn's default, or yours
  text?: string;
  html?: string;
  metadata?: Record<string, unknown>;
  // Also cc, bcc, attachments and tags: set only when your message resolver returns them
}

interface AuthFnDeliveryResult {
  sent: boolean;
  metadata?: Record<string, unknown>;
}
```

Start with SendFn. If you'd rather call one vendor directly, the other recipes below are 1-file integrations.

| Provider | Page |
| --- | --- |
| SendFn (recommended) | [SendFn](./sendfn) |
| Resend | [Resend](./resend) |
| Postmark | [Postmark](./postmark) |
| SendGrid | [SendGrid](./sendgrid) |
| AWS SES | [SES](./ses) |
| Anything else | [Custom](./custom) |

## Templating

authfn passes you a ready `subject`, `text` and `html` for each purpose, beside the OTP `code`, the `purpose`, and any `metadata` you supplied. Set [`pluginRuntime.emailOtp.message`](../../plugins/email-otp#message-resolver) to customize the request before delivery. To send that copy, the provider must use the request's `subject`, `text` and `html`, as the SendFn bridge does. You can also choose the copy directly in your own `send` per `purpose`:

```ts
const subjects = {
  'verify-email': 'Verify your email',
  'sign-in': 'Your sign-in code',
  'sign-up': 'Welcome — your sign-up code',
  'reset-password': 'Reset your password',
};
```

## Delivery failure

If `send` throws, the kernel responds with `AUTHFN_DELIVERY_FAILED` (HTTP 503, retryable). The OTP challenge row is *not* deleted — the user can ask for a resend without colliding with a stale challenge. Make sure your `send` returns sane errors so the kernel doesn't see a swallowed failure.

## Idempotency

Don't send the same OTP twice. The kernel only calls `send` once per challenge; if your delivery provider has a "send" + "queue" model, route through the queue and let it deduplicate.

## Best practices

- **Set the `From` address to a domain you control** with SPF / DKIM / DMARC. Otherwise mailbox providers will quietly drop the message.
- **Don't include the user's password** anywhere in the email body. Yes, this seems obvious; a surprising number of templates leak.
- **Keep the OTP visible at the top.** Many users glance at preview text only.
- **Include a "didn't request this?" line** with a way to report.
