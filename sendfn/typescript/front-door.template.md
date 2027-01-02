# SendFn

SendFn (`sendfn`) is a unified communications platform that provides email, SMS, WhatsApp, and push notification capabilities. It follows the Superfunctions pattern, utilizing shared database and HTTP abstractions with a modular adapter system for providers.

**Status:** stable (0.1.1). The package is 0.x, so the API can change between versions.

## Features

- **Unified API**: Send emails, SMS, WhatsApp messages, and push notifications through a single interface.
- **Adapter-Based Providers**: Inject your preferred providers (for example AWS SES for email, Meta WhatsApp Cloud API for WhatsApp, APNS/FCM for push, and the shipped console SMS adapter for development).
- **Built-in API Router**: Optional REST API endpoints for remote management.
- **Template Engine**: Lightweight engine with default templates (Welcome, Password Reset, etc.).
- **Suppression Management**: Built-in handling for email bounces and complaints.
- **Database Agnostic**: Uses `@superfunctions/db` adapters (Drizzle, Prisma, Kysely, etc.).

## Installation

For Cloudflare Workers and the edge client (the Cloudflare Email Service provider needs `sendfn` 0.0.8 or later):

```bash
npm install sendfn
```

TypeScript projects that check dependency declarations can add
`npm install -D @types/node` for the shared delivery types.

For the database-backed Node client (`import ... from 'sendfn'`):

```bash
npm install sendfn @superfunctions/db@0.4.3 zod@4
```

Install the SDK for each Node provider you use. These installs are also required
when using the corresponding legacy configuration fields. Use the tested SDK
versions for Node provider calls.

| Provider | Install | Tested SDK version |
| --- | --- | --- |
| AWS SES | `npm install @aws-sdk/client-ses@^3.400.0` | 3.1121.0 |
| Apple Push (APNs) | `npm install apns2@^11` | 11.8.0 |
| Firebase Cloud Messaging (FCM) | `npm install firebase-admin@^12` (or `@^14`, see below) | 12.7.0, packed 14.6.0 |

`firebase-admin@^14` needs Node.js 22 or later and `sendfn` 0.1.0 or later.
On Node.js 20, or with `sendfn` 0.0.8, use `firebase-admin@^12`.

`sendfn` 0.0.8 installs its own provider SDKs, `@superfunctions/db` and Zod. In 0.1.0 and
later, install the Node provider SDKs you use and install `@superfunctions/db` and Zod when
using the database-backed client.

The Node quick start below uses SES, APNs and Express. For that example, also
install `@superfunctions/http-express@0.2.2` and `express`.

### Zod schemas

The schemas `sendfn` exports (such as `EmailTransactionSchema`) are zod v3 schemas in every release.
What that means in a zod 4 project depends on the release.

**In 0.1.0 and later:** the schemas come from `zod/v3` in the zod you install. zod 3.25
and later, including zod 4, ship that API.

- Call `parse` and `safeParse` on them as usual. A failure is a v3 `ZodError`: for `instanceof`,
  import `ZodError` from `zod/v3`, not from `zod`.
- Don't nest them in zod 4 schemas (for example in `z.object` from `zod`) or pass them to zod 4
  helpers such as `z.toJSONSchema`. Compose them with `z` from `zod/v3` instead.
- For types, use `z.infer` from `zod/v3`, or the types `sendfn` exports.

**In 0.0.8:** the schemas come from SendFn's own zod 3, not from the zod 4 you install. `parse` and
`safeParse` work, but a failure is not an instance of the `ZodError` class in your `zod` or `zod/v3`:
use `safeParse`, or check `error.name === 'ZodError'`. Don't combine these schemas with your own, and
use the types `sendfn` exports.

## Quick Start

### 1. Initialize the Client

```typescript
import { sendfn, awsSesAdapter, consoleSmsAdapter } from 'sendfn';
import { apnsAdapter } from 'sendfn/adapters/apns';
import { metaWhatsAppAdapter } from 'sendfn/adapters/meta-whatsapp';
import type { Adapter } from '@superfunctions/db';

// 1. Setup your shared database adapter.
// Replace this placeholder with drizzle/prisma/kysely/etc from @superfunctions/db.
const database = {} as Adapter;

const whatsappAccessToken = process.env.WHATSAPP_ACCESS_TOKEN;
const whatsappPhoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

if (!whatsappAccessToken || !whatsappPhoneNumberId) {
  throw new Error(
    'WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID are required',
  );
}

// 2. Initialize sendfn with desired providers
const client = sendfn({
  database,
  emailProvider: awsSesAdapter({
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    region: 'us-east-1',
  }),
  smsProvider: consoleSmsAdapter(), // Logs SMS to console for development
  whatsappProvider: metaWhatsAppAdapter({
    accessToken: whatsappAccessToken,
    phoneNumberId: whatsappPhoneNumberId,
  }),
  pushProviders: {
    ios: apnsAdapter({
      keyId: process.env.APNS_KEY_ID!,
      teamId: process.env.APNS_TEAM_ID!,
      key: process.env.APNS_PRIVATE_KEY!,
      bundleId: 'com.example.app',
      production: false,
    }),
  },
  email: {
    fromEmail: 'noreply@yourdomain.com',
    fromName: 'SuperFunctions App',
  },
  enableApi: true,
  apiConfig: {
    adminKey: process.env.SENDFN_ADMIN_KEY,
  },
});
```

### 2. Use the API Router

If `enableApi` is true, the `client.router` instance is available to be mounted on any supported framework via Superfunctions HTTP adapters.

```typescript
import express from 'express';
import { toExpress } from '@superfunctions/http-express';

const app = express();
// Adapter 0.2.2 builds the request from req.body: parse JSON, including SNS text/plain.
app.use(express.json({ type: ['application/json', 'text/plain'], limit: '2mb' }));
// Limit and forward bodies of every other type too: SendFn cannot limit a body that no parser reads.
app.use(express.text({ type: () => true, limit: '2mb' }));
if (!client.router) throw new Error('Set enableApi: true before mounting');
app.use(toExpress(client.router));
app.listen(3000);

// Admin endpoints require 'Authorization: Bearer <adminKey>'.
// The SNS webhook is an exception: it verifies the SNS signature and topic ARN.
// POST /email - Send an email
// POST /sms   - Send an SMS
// POST /whatsapp - Send a WhatsApp message
// POST /push             - Send a push notification
// POST /devices          - Register a native/web device token
// GET  /devices          - List active device tokens for a user
// POST /devices/refresh  - Refresh a native/web device token
// DELETE /devices        - Deactivate a device token
// GET  /events           - Query communication events
// POST /webhooks/aws-ses - Present only when awsSns.topicArns is configured
```

In 0.1.0 and later, every route accepts request bodies up to `apiConfig.maxBodyBytes` (default 16 MiB, enough for 10 MiB of attachments as base64). A larger request gets status 413 with the error code `SENDFN_PAYLOAD_TOO_LARGE`. The framework's own body parser has a separate limit, such as `2mb` in the example above: raise it as well to accept larger emails. A body over the parser's limit is refused by the framework, not by SendFn.

## Configuration

```typescript
interface SendfnConfig {
  database: Adapter;           // From @superfunctions/db
  emailProvider?: EmailProvider; // e.g., awsSesAdapter()
  emailProviders?: EmailProvider[]; // Instead of emailProvider: tried in order, see "Email provider failover"; since 0.1.0
  failoverOnUncertain?: boolean;    // default: false; since 0.1.0
  smsProvider?: SmsProvider;     // e.g., consoleSmsAdapter()
  whatsappProvider?: WhatsAppProvider; // e.g., metaWhatsAppAdapter()
  email?: EmailConfig;         // Default settings (fromEmail, fromName)
  pushProviders?: Partial<Record<Platform, PushProvider>>; // APNS/FCM/custom adapters
  awsSns?: {
    topicArns: string[];       // SNS topics allowed to deliver SES lifecycle events
    maxAgeMs?: number;         // Optional replay window
  };
  push?: PushConfig;           // Legacy credentials for FCM/APNS
  options?: {
    suppressionEnabled?: boolean; // default: true
    eventTracking?: boolean;      // default: true
  };
  enableApi?: boolean;            // default: false
  apiConfig?: {
    adminKey?: string;           // Required if enableApi is true
    maxBodyBytes?: number;       // Largest request body in bytes, default: 16777216 (16 MiB); since 0.1.0
  };
}
```

### Email provider failover

In 0.1.0 and later, `emailProviders` takes an ordered list instead of `emailProvider`. SendFn sends through the first provider that works. `sendfn` and `sendfn/edge` use the same list rules. `sendfn` 0.0.8 does not accept `emailProviders`: with that version, use a single `emailProvider`, as in "Sending email from a Cloudflare Worker" below.

In a Cloudflare Worker, import everything from `sendfn/edge`, which needs no database:

```typescript
import { cloudflareEmailAdapter, createSendFn, resendAdapter, type CloudflareSendEmailBinding } from 'sendfn/edge';

export function createMailClient(env: { EMAIL: CloudflareSendEmailBinding; RESEND_API_KEY: string }) {
  return createSendFn({
    emailProviders: [
      cloudflareEmailAdapter({ binding: env.EMAIL }),
      resendAdapter({ apiKey: env.RESEND_API_KEY }),
    ],
    email: { fromEmail: 'noreply@yourdomain.com' },
  });
}
```

The database-backed client needs Node.js APIs and a `database`. In a Worker with a compatibility date before 2026-08-04, turn on the [`nodejs_compat`](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) compatibility flag for it; later dates include it:

```typescript
import { createSendFn, resendAdapter } from 'sendfn'; // or 'sendfn/edge', without `database`
import { cloudflareEmailAdapter } from 'sendfn/adapters/cloudflare-email';

const client = createSendFn({
  database,
  emailProviders: [
    cloudflareEmailAdapter({ binding: env.EMAIL }),
    resendAdapter({ apiKey: env.RESEND_API_KEY }),
  ],
  email: { fromEmail: 'noreply@yourdomain.com' },
});
```

- Set either `emailProvider` or `emailProviders`. A list also takes precedence over the legacy `email.awsSes`.
- The next provider is tried only when the failure shows that the message was not sent, for example rejected credentials, a rate limit or a refused connection. A refused message, such as an invalid recipient, ends the send. So does a recipient that your Cloudflare plan does not allow (`E_RECIPIENT_PLAN_RESTRICTED`).
- When a provider may already have accepted the message, for example after a timeout or any AWS SES server error (5xx, `ServiceUnavailable` included), the send fails and the next provider is not tried. Only a provider that supports idempotency keys can be asked again, with the same key. `failoverOnUncertain: true` tries the next provider then too, and the recipient can get the message twice.
- A custom provider reports this in `error.failureClass`: `failover`, `never` or `uncertain`. Without one, a failure is `never`.
- The result has `provider`, which sent the message, and `attempts`, with every provider tried. When the providers fail to send, the call throws `EmailProviderError` with the same `attempts`. A message that fails a check before the first provider is tried, such as one with an invalid address, throws an error without `attempts`.
- Addresses and sizes are checked once, against the limits of the first provider.
- Mail with attachments does not fall back to the next provider, because Cloudflare Email refuses attachments; send it with a separate client that uses only Resend.

With the database client (`sendfn`):

- Each provider first gets its own retries (`options.retryAttempts`).
- The transaction stores the provider that sent, or the last one tried, and its metadata keeps the attempts as `emailAttempts`. Each move to the next provider is recorded as an `email` event of type `failover`.
- An idempotency key returns the stored result. A send that was interrupted is taken up again only when every listed provider supports keys, only the first one can have sent it, and it is less than 23 hours old, because providers forget keys (Resend after 24 hours). Otherwise it ends as failed with `SENDFN_AMBIGUOUS_PENDING` and no provider is called, so any `attempts` are the ones stored for the interrupted send. The call then either throws `EmailProviderError` with that `code` or returns a failed transaction with it in `metadata.failureCode`, so check both. With `failoverOnUncertain: true`, a send that another provider may have made or that is older is taken up again as well, but still only when every listed provider supports keys.

`sendfn/edge` stores nothing: it tries each provider once and refuses an idempotency key when the list has more than one provider.

## Usage Guide

### Sending Email

```typescript
await client.email({
  userId: 'user-123',
  to: 'user@example.com',
  subject: 'Hello',
  html: '<strong>Welcome to Superfunctions!</strong>',
});
```

### Sending email from a Cloudflare Worker

From `sendfn` 0.0.8, `sendfn/edge` ships a provider for Cloudflare Email Service that sends through a Workers `send_email` binding, so a Worker needs no third-party provider or API key. Add the binding to `wrangler.jsonc` (onboard a sending domain first; see the Cloudflare Email Service docs). On Workers Free, Cloudflare sends only to verified destination addresses in your account; any other recipient needs Workers Paid:

```jsonc
{
  "send_email": [{ "name": "EMAIL" }]
}
```

```typescript
import { cloudflareEmailAdapter, createSendFn, type CloudflareSendEmailBinding } from 'sendfn/edge';

export default {
  async fetch(request: Request, env: { EMAIL: CloudflareSendEmailBinding; SEND_TOKEN: string }): Promise<Response> {
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
    // Authorize the caller before sending: this Worker spends your sending quota.
    // Set the secret with `wrangler secret put SEND_TOKEN`; without it every request is refused.
    const token = /^Bearer +(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
    if (!env.SEND_TOKEN || token !== env.SEND_TOKEN) {
      return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
    }
    const sendfn = createSendFn({
      emailProvider: cloudflareEmailAdapter({ binding: env.EMAIL }),
      email: { from: 'Acme <no-reply@example.com>' },
    });
    await sendfn.email({ userId: 'user-1', to: 'ada@example.com', subject: 'Welcome', text: 'Hello Ada' });
    return new Response('sent');
  },
};
```

The same factory is available as `sendfn/adapters/cloudflare-email`. Supported fields are `from`, `to`, `cc`, `bcc`, `replyTo`, `subject`, `html`, `text` and custom `headers`. Attachments, templates, scheduling and idempotency keys are not supported: a request with attachments fails with the non-retryable `ATTACHMENTS_UNSUPPORTED` error before the binding is called. `tags` and `metadata` are not sent to Cloudflare. The binding's documented `E_*` error codes become `SendEmailResponse.error.code` unchanged (any other failure is reported as the non-retryable `CLOUDFLARE_EMAIL_ERROR`); `E_RATE_LIMIT_EXCEEDED`, `E_INTERNAL_SERVER_ERROR` and `E_EMAIL_SENDING_NOT_READY` are retryable, and every other code is not. `isHealthy()` reports whether a binding is configured and never sends mail.

To let Resend take over when Cloudflare Email could not send, pass both in `emailProviders`; see "Email provider failover" above.

### Sending SMS

```typescript
await client.sms({
  userId: 'user-123',
  to: '+1234567890',
  message: 'Your verification code is 554433',
});
```

### Sending WhatsApp Messages

```typescript
await client.whatsapp({
  userId: 'user-123',
  to: '+1234567890',
  message: 'Your reminder is due',
});
```

### Sending Push Notifications

```typescript
// Register a device token for a user
await client.registerDevice({
  userId: 'user-123',
  token: 'apns-token-xyz',
  platform: 'ios',
});

// Send push to all active devices of the user
await client.push({
  userId: 'user-123',
  title: 'Alert',
  body: 'Something happened!',
});
```

### AWS SES Webhooks

To handle bounces and complaints automatically, authorize every SNS topic that may deliver SES lifecycle events when constructing the client. SendFn does not expose the handler or built-in route with an empty allowlist.

```typescript
const client = sendfn({
  database,
  awsSns: {
    topicArns: ['arn:aws:sns:us-east-1:123456789012:sendfn-production'],
  },
});
```

For an HTTP host, include this `awsSns` option in the client configured with
`enableApi: true` above and mount `client.router` using the API-router example.
The JSON middleware above accepts both API `application/json` and SNS
`text/plain` JSON notifications. Malformed JSON and bodies over 2 MB are rejected
by Express before reaching SendFn. Keep it before `toExpress`: the pinned adapter
0.2.2 builds the request from `req.body`, so without a body parser SendFn receives
an empty body. The built-in `POST /webhooks/aws-ses` route verifies
the complete SNS envelope before mutating delivery, bounce, or complaint state.
Do not register a second handler that passes a Buffer directly to
`handleSnsNotification`, which expects an SNS message object.

For a custom host calling `handleSnsNotification` directly, JSON-decode the bytes
and preserve every SNS envelope field, including `Signature`, `SigningCertURL`,
`Timestamp`, and `Message`; do not pass only the inner SES message.

### Owning a single SES delivery attempt

Server applications that manage durable notification attempts can use the focused
`sendfn/adapters/aws-ses` entry point without loading push providers:

```ts
import { AwsSesAdapter } from 'sendfn/adapters/aws-ses';
const provider = new AwsSesAdapter({
  region: 'us-east-1', accessKeyId, secretAccessKey,
  timeoutMs: 30_000, maxResponseBytes: 1024 * 1024,
});
try {
  const receipt = await provider.sendEmail({
    from: 'alerts@example.com', to: ['operator@example.com'],
    subject: 'Service alert', text: 'The service needs attention.',
  }, { signal: controller.signal });
  // Only success with a nonempty providerMessageId acknowledges acceptance.
} finally {
  await provider.close();
}
```

The SES adapter makes one SDK attempt (`maxAttempts: 1`, `retryMode: 'standard'`, so `AWS_RETRY_MODE=adaptive` cannot add a client-side rate-limit wait that ignores cancellation). The existing higher-level
EmailService retry policy remains unchanged: SES throttling answers (`Throttling`,
`ThrottlingException`, `TooManyRequestsException`, `LimitExceededException`) come back as
retryable errors for it to retry. SES server errors and timeouts (`ServiceUnavailable`,
`InternalFailure`, `RequestTimeout`), a lost response and a cancelled attempt are never
retryable, because SES can return them after accepting the message. SES does not provide idempotent send:
a timeout, cancellation, connection loss, or missing receipt can mean the message
was accepted. Durable callers must retain that uncertainty rather than automatically
replay it. A raw MIME idempotency header does not provide SES deduplication.

`timeoutMs` defaults to 30 seconds and covers sending and reading the response.
`maxResponseBytes` defaults to 1 MiB and bounds the body before XML deserialization.
Both accept positive safe integers up to 2,147,483,647. Cancellation aborts the SDK
request and destroys an unfinished response stream (on runtimes without
`AbortSignal.any` or `events.addAbortListener`, such as Node 20.0-20.2, another
listener on your signal that calls `stopImmediatePropagation()` delays this until
`timeoutMs`). JavaScript event-loop stalls
can delay timer delivery; this is not a real-time wall-clock guarantee. `close()`
closes admission, aborts active attempts, waits for their settlement, then destroys
the client. A closed adapter cannot be reused. The optional HTTP(S) `endpoint` is
trusted server configuration for SES-compatible endpoints or local tests; never
accept it from an untrusted notification request.

## Examples

- [Basic email](examples/basic-email.ts)
- [Custom templates](examples/custom-templates.ts)
- [Push notification](examples/push-notification.ts)
- [Event handling](examples/event-handling.ts)

## Database Schema

The database adapter expects the following models to be present in your database:

- `email_transactions`
- `sms_transactions`
- `whatsapp_transactions`
- `push_notifications`
- `device_tokens`
- `suppression_list`
- `communication_events`

## Documentation

- [Getting started](../docs/content/docs/getting-started.md) and [channels](../docs/content/docs/channels.md)
- [Providers](../docs/content/docs/providers.md) and [webhooks](../docs/content/docs/webhooks.md)
- [HTTP API](../docs/content/docs/http-api.md), [idempotency](../docs/content/docs/idempotency.md) and
  [persistence and events](../docs/content/docs/persistence-and-events.md)
- [Administration](../docs/content/docs/administration.md) and the [Python SDK](../docs/content/docs/python.md)

## Development

From the repository root:

```bash
npm install
npm run build --workspace sendfn/typescript
npm run lint --workspace sendfn/typescript
npm test --workspace sendfn/typescript -- --run
```

Inside the package itself you can also run:

```bash
npm run release:verify
```

## Packages

`sendfn` is the TypeScript SDK; the other SendFn packages are optional.

| Package | What it is |
| --- | --- |
| `sendfn` | The SDK: client, channel adapters, templates, suppression handling and the HTTP router |
| `@sendfn/node` | The Node.js server entry point: the database-backed client and the Amazon SES, APNs and FCM providers (not on npm yet) |
| `@sendfn/admin` | Super Console administration capability for SendFn |
| `@mailfn/sendfn` | MailFn's outbound adapter, which sends through SendFn |
| `sendfn` (PyPI) | The Python SDK |

## License

MIT
