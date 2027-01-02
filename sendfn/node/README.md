# @sendfn/node

The Node.js server entry point of [SendFn](https://www.npmjs.com/package/sendfn): the database-backed client and the
Amazon SES, APNs and FCM providers.

In this version `@sendfn/node` exports the same names as the matching `sendfn` entries, from the same code. With one
installed `sendfn`, errors are the same class in both; clients only if both are loaded by `import` or both by `require`.

## Install

```sh
npm install @sendfn/node @superfunctions/db@0.4.3 zod@4
```

Node.js 20.19 or later in the 20 line, or 22.12 or later, is required. Add the SDK of each provider you use:

| Provider | Install |
| --- | --- |
| Amazon SES | `npm install @aws-sdk/client-ses@3` |
| APNs | `npm install apns2@11` |
| FCM | `npm install firebase-admin@12` |

The provider SDKs have Node.js limits of their own: `apns2` 14 needs Node.js 24, and `firebase-admin` 14 needs Node.js 22.

## Use

```ts
import { createSendFn } from '@sendfn/node';
import { awsSesAdapter } from '@sendfn/node/adapters/aws-ses';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';

const client = createSendFn({
  database: memoryAdapter(), // use a persistent adapter in production
  emailProvider: awsSesAdapter({
    region: 'us-east-1',
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  }),
});

const sent = await client.email({
  userId: 'user-1',
  from: 'hello@example.com',
  to: 'ada@example.com',
  subject: 'Welcome',
  text: 'Hello Ada',
});
console.log(sent.status);
```

## Entries

Each entry works with `import` and `require`.

| Entry | Exports |
| --- | --- |
| `@sendfn/node` | Everything `sendfn` exports: the client, schemas, errors and webhook handler |
| `@sendfn/node/adapters/aws-ses` | `awsSesAdapter`, `AwsSesAdapter` |
| `@sendfn/node/adapters/apns` | `apnsAdapter`, `ApnsProvider` |
| `@sendfn/node/adapters/fcm` | `fcmAdapter`, `FcmProvider` |

For Cloudflare Workers and other edge runtimes, use `sendfn/edge` from the `sendfn` package.

## Documentation

See the [SendFn README](https://github.com/21nCo/superfunctions/blob/dev/sendfn/typescript/README.md) for configuration,
channels, webhooks and the HTTP API.
