---
title: TypeScript SDK reference
description: Configuration, channel calls, the HTTP router and SES webhooks for sendfn 0.1.0.
---

Reference for `sendfn` 0.1.0, the TypeScript SDK. It sends email, WhatsApp and push through
providers you configure, stores records through a `@superfunctions/db` adapter, and can expose
an HTTP router. SMS has only a console adapter for development.

## Features

- **Unified API**: Send emails, SMS, WhatsApp messages, and push notifications through a single interface.
- **Adapter-Based Providers**: Inject your preferred providers (for example AWS SES for email, Meta WhatsApp Cloud API for WhatsApp, APNs or FCM for push, and the console SMS adapter for development). SendFn 0.0.8 uses its own SES SDK 3, `apns2` 11 and Firebase Admin 12. In 0.1.0 and later, these SDKs are optional peers. `firebase-admin@^14` needs Node.js 22 or later and SendFn 0.1.0 or later. Use `firebase-admin@^12` on Node.js 20 or with SendFn 0.0.8.
- **Built-in API Router**: Optional REST API endpoints for remote management.
- **Template Engine**: Lightweight engine with default templates (Welcome, Password Reset, etc.).
- **Suppression Management**: Built-in handling for email bounces and complaints.
- **Database Agnostic**: Uses `@superfunctions/db` adapters (Drizzle, Prisma, Kysely, etc.).

## Installation

```bash
npm install sendfn @superfunctions/db@0.4.3 zod@4 @superfunctions/http-express@0.2.2 express
npm install @aws-sdk/client-ses@^3.400.0 apns2@^11 firebase-admin@^12
```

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
  emailProviders?: EmailProvider[]; // Ordered list, used instead of emailProvider
  failoverOnUncertain?: boolean;    // default: false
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

## Usage Guide

See [provider fallback](/docs/channels#provider-fallback) for the list rules and the risk of
duplicate delivery with `failoverOnUncertain: true`. The [AuthFn OTP guide](/docs/authfn-otp-delivery)
shows how to use `createAuthFnOtpDelivery` from `sendfn/authfn`.

### Sending Email

```typescript
await client.email({
  userId: 'user-123',
  to: 'user@example.com',
  subject: 'Hello',
  html: '<strong>Welcome to Superfunctions!</strong>',
});
```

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

## Examples

- [Basic email](https://github.com/21nCo/superfunctions/blob/dev/sendfn/typescript/examples/basic-email.ts)
- [Custom templates](https://github.com/21nCo/superfunctions/blob/dev/sendfn/typescript/examples/custom-templates.ts)
- [Push notification](https://github.com/21nCo/superfunctions/blob/dev/sendfn/typescript/examples/push-notification.ts)
- [Event handling](https://github.com/21nCo/superfunctions/blob/dev/sendfn/typescript/examples/event-handling.ts)

## Database Schema

The database adapter expects the following models to be present in your database:

- `email_transactions`
- `sms_transactions`
- `whatsapp_transactions`
- `push_notifications`
- `device_tokens`
- `suppression_list`
- `communication_events`

## Packages

`sendfn` is the TypeScript SDK; the other SendFn packages are optional.

| Package | What it is |
| --- | --- |
| `sendfn` | The SDK: client, channel adapters, templates, suppression handling and the HTTP router |
| `@sendfn/admin` | A typed description of SendFn resources and admin actions, for building an admin console |
| `@mailfn/sendfn` | MailFn's outbound adapter, which sends through SendFn |
| `sendfn` (PyPI) | The Python SDK |

## License

MIT
