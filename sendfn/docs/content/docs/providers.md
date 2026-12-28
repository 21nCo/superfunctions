---
title: Providers
description: Set up AWS SES, Resend, Cloudflare Email, a connected mailbox, Meta WhatsApp, APNS and FCM, and keep their credentials out of code.
---

Pass one provider per channel to `sendfn({ ... })` and leave out channels you don't use. Read
credentials from your secret store or environment, and check they are set before you build the
client.

On Cloudflare Workers with `sendfn` 0.0.8, use [Cloudflare Email](#email-cloudflare-email) as the only
email provider: that version does not accept a list of providers. With a later release, or a build from
source, the recommended setup is Cloudflare Email first with Resend as the fallback, in one client: see
[provider fallback](/docs/channels#provider-fallback).

## Email: AWS SES

The SendFn suite uses AWS SES SDK 3.1121.0.

```sh
npm install @aws-sdk/client-ses@^3.400.0
```

```ts
import { sendfn, awsSesAdapter } from "sendfn";

const client = sendfn({
  database,
  emailProvider: awsSesAdapter({
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    region: "us-east-1",
    configurationSetName: "sendfn", // optional SES configuration set
  }),
  email: { fromEmail: "noreply@example.com", fromName: "Example" },
});
```

The sender address must be verified in SES, and a new SES account sends only to verified
addresses until AWS moves it out of the sandbox. To record bounces and complaints, see
[SES webhooks](/docs/webhooks).

## Email: Resend

```ts
import { sendfn, resendAdapter } from "sendfn";

const client = sendfn({
  database,
  emailProvider: resendAdapter({ apiKey: process.env.RESEND_API_KEY! }),
  email: { fromEmail: "noreply@example.com" },
});
```

## Email: Cloudflare Email

`cloudflareEmailAdapter` sends through a Workers `send_email` binding, so it needs no API key. It
needs `sendfn` 0.0.8 or later. Onboard your sending domain in Cloudflare Email Service, then add the
binding to `wrangler.jsonc`:

```jsonc
{
  "send_email": [{ "name": "EMAIL" }]
}
```

```ts
import { cloudflareEmailAdapter, createSendFn, type CloudflareSendEmailBinding } from "sendfn/edge";

export function createMailClient(env: { EMAIL: CloudflareSendEmailBinding }) {
  return createSendFn({
    emailProvider: cloudflareEmailAdapter({ binding: env.EMAIL }),
    email: { fromEmail: "noreply@example.com", fromName: "Example" },
  });
}
```

Who you can send to depends on your Cloudflare plan:

- Workers Free sends only to
  [verified destination addresses](https://developers.cloudflare.com/email-service/configuration/destination-addresses/)
  in your account. Verify the address you test with.
- Sending to any other recipient, such as your customers, needs
  [Workers Paid](https://developers.cloudflare.com/email-service/platform/pricing/#plan-pricing).

Cloudflare refuses any other recipient on Workers Free with the code `E_RECIPIENT_PLAN_RESTRICTED`. The
send then fails, and a fallback provider is not tried.

`sendfn/edge` needs no database and stores nothing. With the database-backed client, import the same
adapter from `sendfn/adapters/cloudflare-email`.

Attachments and scheduling are not supported, and Cloudflare Email has no idempotency keys. `tags` and
`metadata` are not passed to Cloudflare.

A request with attachments fails before anything is sent. When it reaches the adapter, the adapter's
response has the error code `ATTACHMENTS_UNSUPPORTED`. The client above, with a single `emailProvider`
on `sendfn/edge`, then throws a plain `Error` with only the message. The database-backed client, or a
list in `emailProviders`, throws `EmailProviderError` with that `code`. A check in the client can refuse
the request earlier with a different error: for example, the database-backed client reports attachments
over its size limit as `SENDFN_PROVIDER_LIMIT`.

## Email: connected mailbox

`connectedMailboxAdapter` sends from a Gmail or Outlook mailbox that a user has connected to your app.
Your app keeps the OAuth connection and makes the API call. The adapter checks the message and builds
the request. In this example, `connection` is your own code for one authorized mailbox:

```ts
import { sendfn, connectedMailboxAdapter } from "sendfn";

const client = sendfn({
  database,
  emailProvider: connectedMailboxAdapter({
    provider: "gmail", // or "outlook"
    address: connection.address, // the verified address of the connection
    dispatch: (action, input) => connection.execute(action, input),
    isConnected: () => connection.isReady(), // must not send a message
  }),
  email: { fromEmail: connection.address },
});
```

`dispatch` must throw when the API call fails. What it receives and must return depends on the mailbox:

- Gmail: the action `messages.send` with `{ body: { raw } }`. Return Gmail's response, with its `id`.
- Outlook: the action `mail.messages.send` with `{ message, saveToSentItems }`. Return
  `{ success: true }`.

Limits and failures:

- The sender must be the mailbox's own address. Take it from the connection, never from user input.
- One message takes up to 50 recipients and 2 MiB of attachments. With both `html` and `text`, only
  `html` is sent. Outlook accepts only custom headers that start with `x-`.
- A failed send is reported as `SENDFN_MAILBOX_SEND_FAILED` and is not retried, because the mailbox may
  already have sent the message. Check the mailbox before you send it again.

## WhatsApp: Meta Cloud API

```ts
import { sendfn } from "sendfn";
import { metaWhatsAppAdapter } from "sendfn/adapters/meta-whatsapp";

const client = sendfn({
  database,
  whatsappProvider: metaWhatsAppAdapter({
    accessToken: process.env.WHATSAPP_ACCESS_TOKEN!,
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
  }),
});
```

`apiVersion` and `endpoint` are optional overrides. Meta only delivers free-form messages inside
the customer service window; outside it, Meta requires an approved template.

## Push: APNS and FCM

Push providers are keyed by platform. Install the SDK for each one you use:

- APNs on iOS uses `npm install apns2@^11`. The SendFn suite uses 11.8.0.
- FCM on Android and the web uses `npm install firebase-admin@^12`. The SendFn suite uses 12.7.0. `firebase-admin@^14` also works with a `sendfn` release after 0.0.8 or a source build, and needs Node.js 22 or later; the packed check covers 14.6.0. On Node.js 20, or with `sendfn` 0.0.8, use version 12.

```ts
import { sendfn } from "sendfn";
import { apnsAdapter } from "sendfn/adapters/apns";
import { fcmAdapter } from "sendfn/adapters/fcm";

const client = sendfn({
  database,
  pushProviders: {
    ios: apnsAdapter({
      bundleId: "com.example.app",
      keyId: process.env.APNS_KEY_ID!,
      teamId: process.env.APNS_TEAM_ID!,
      key: process.env.APNS_PRIVATE_KEY!, // the .p8 key contents
      production: false, // true for App Store and TestFlight builds
    }),
    android: fcmAdapter({
      // A parsed service-account object; a string is read as a path to the JSON file.
      serviceAccountKey: JSON.parse(process.env.FCM_SERVICE_ACCOUNT_JSON!),
    }),
  },
});
```

`fcmAdapter` also takes an optional `projectId`.

## SMS

There is no production SMS provider yet. `consoleSmsAdapter()` logs messages for development.
To send real SMS, implement the `SmsProvider` interface (`name`, `initialize`, `sendSms`, `isHealthy`,
`close`) around your SMS service and pass it as `smsProvider`.

## Writing your own provider

`EmailProvider`, `SmsProvider`, `WhatsAppProvider` and `PushProvider` are exported types, so any
service can be plugged in the same way. Test against each provider's sandbox or test endpoint
before sending live traffic.
