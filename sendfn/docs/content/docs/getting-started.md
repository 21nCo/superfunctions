---
title: Getting started
description: Install the TypeScript SDK and send a first message.
---

Install `sendfn` and the database package it was built against:

```sh
npm install sendfn @superfunctions/db@0.1.4
```

`sendfn` 0.0.6 depends on `@superfunctions/db` 0.1.4 exactly. Install the same version so the
database adapter you pass in matches the one SendFn uses.

Create a client with a database adapter and a provider for each channel you use. This example
uses the in-memory database and the console SMS adapter, so it runs without any credentials:

```ts
import { sendfn, consoleSmsAdapter } from "sendfn";
import { memoryAdapter } from "@superfunctions/db/adapters";

const client = sendfn({
  database: memoryAdapter(),
  smsProvider: consoleSmsAdapter(),
});

const sms = await client.sms({ userId: "user-123", to: "+15555550123", message: "Hello" });
console.log(sms.id, sms.status);

await client.close();
```

The memory adapter loses its records when the process exits, and the console adapter logs the
message instead of delivering it. For real sends:

1. Swap `memoryAdapter()` for a durable `@superfunctions/db` adapter (Drizzle, Prisma or Kysely)
   whose database has the [SendFn tables](/docs/persistence-and-events).
2. Add a provider for each channel. See [Providers](/docs/providers).
3. For email, set the default sender with `email: { fromEmail: "noreply@example.com" }`.

## Send an email

```ts
import { sendfn, awsSesAdapter } from "sendfn";

const client = sendfn({
  database,
  emailProvider: awsSesAdapter({
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    region: "us-east-1",
  }),
  email: { fromEmail: "noreply@example.com", fromName: "Example" },
});

await client.email({
  userId: "user-123",
  to: "user@example.com",
  subject: "Welcome",
  html: "<p>Thanks for signing up.</p>",
});
```
