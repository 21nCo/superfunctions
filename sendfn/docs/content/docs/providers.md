---
title: Providers
description: Set up AWS SES, Resend, Meta WhatsApp, APNS and FCM, and keep their credentials out of code.
---

Pass one provider per channel to `sendfn({ ... })` and leave out channels you don't use. Read
credentials from your secret store or environment, and check they are set before you build the
client.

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
