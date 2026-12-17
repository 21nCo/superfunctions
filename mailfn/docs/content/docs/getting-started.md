---
title: Getting started
description: Deploy the MailFn service to Cloudflare, create an inbox and read a verification code from it.
---

MailFn has two halves: a service you deploy to your own Cloudflare account, which receives and
stores mail, and the `mailfn` client, which your app or tests use to create inboxes and read
messages. Start with the service.

## 1. Deploy the MailFn service

You need a Cloudflare account with a zone (domain) you can point mail at, and Wrangler.

Create a Worker project and install the runtime:

```sh
mkdir mailfn-service && cd mailfn-service
npm init -y
npm install @mailfn/cloudflare
npm install --save-dev wrangler
cp node_modules/@mailfn/cloudflare/wrangler.example.jsonc wrangler.jsonc
```

Add the Worker entry file, `src/index.ts`:

```ts
import { createMailFnCloudflareHandlers } from "@mailfn/cloudflare";

export default createMailFnCloudflareHandlers();
```

Set `"main": "src/index.ts"` in `wrangler.jsonc`, and `MAILFN_DOMAIN` to the domain that will
receive mail, for example `example.com`. Use a zone apex: Cloudflare Email Routing only
offers a catch-all rule there. A subdomain such as `inbound.example.com` needs its own Email
Routing setup in Cloudflare and supports exact-address rules only, so generated inbox addresses
won't reach the Worker.

Create the storage the Worker uses. The names match the example config:

```sh
npx wrangler d1 create mailfn
npx wrangler r2 bucket create mailfn-objects
npx wrangler queues create mailfn-parse
npx wrangler queues create mailfn-parse-dlq
npx wrangler queues create mailfn-webhook
npx wrangler queues create mailfn-webhook-dlq
```

Copy the `database_id` that `d1 create` prints into `wrangler.jsonc`. The Worker applies its
database migrations when it starts; the SQL is also in
`node_modules/@mailfn/cloudflare/migrations` if you prefer to apply it yourself.

Set two secrets. `MAILFN_SECRET_KEY` must be 32 random bytes as hex or base64; the Worker won't
start without a valid one. `MAILFN_ADMIN_TOKEN` is the credential for creating your first
project.

```sh
openssl rand -hex 32 | npx wrangler secret put MAILFN_SECRET_KEY
export MAILFN_ADMIN_TOKEN="$(openssl rand -hex 32)"
printf '%s' "$MAILFN_ADMIN_TOKEN" | npx wrangler secret put MAILFN_ADMIN_TOKEN
```

Step 2 uses `$MAILFN_ADMIN_TOKEN` from this shell; store the value in your secret manager too.
Then deploy:

```sh
npx wrangler deploy
```

Finally, send mail to the Worker. In the Cloudflare dashboard, open Email Routing for your zone,
enable it, and add a catch-all rule (or a rule for the `MAILFN_DOMAIN` addresses) whose action is
**Send to a Worker** with this Worker selected. Email Routing is configured on the zone, not in
`wrangler.jsonc`. MailFn rejects mail to addresses that aren't registered inboxes, so if the zone
already has a catch-all that forwards mail somewhere else, replacing it stops that mail. Generated
inbox addresses need the catch-all, so give MailFn a zone of its own rather than sharing one that
already receives mail.

`wrangler deploy` prints the Worker's URL. Save it and check the service is up:

```sh
export MAILFN_URL="https://mailfn.your-subdomain.workers.dev"
curl "$MAILFN_URL/health"
```

## 2. Create a project

A project owns inboxes and credentials. Create one with the admin token:

```sh
curl -X POST "$MAILFN_URL/v1/admin/projects" \
  -H "Authorization: Bearer $MAILFN_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"slug": "my-app", "displayName": "My app"}'
```

The response's `data.credential.token` is the project token, and `data.project.id` the project
ID. The token is shown once: store it in your secret manager, and give it to your app as
`MAILFN_TOKEN` (with `MAILFN_URL`) for the client below. Set the project ID on the Worker as
`MAILFN_PROJECT_ID` (a plain variable in `wrangler.jsonc`) and deploy again.

## 3. Wait for a verification email

Install the client in your app or test suite:

```sh
npm install mailfn
```

Use the project token to create an inbox. Creating an inbox returns its address and a token
scoped to that inbox; use that token to read it.

```ts
import { MailFnClient } from "mailfn";

const admin = new MailFnClient({
  baseUrl: process.env.MAILFN_URL!,
  token: process.env.MAILFN_TOKEN!,
});

// Record the start time before the inbox exists, so mail that arrives early is not filtered out.
const startedAt = new Date().toISOString();

const { inbox, credential } = await admin.createInbox({
  kind: "expiring",
  expirySeconds: 3600,
  idempotencyKey: `signup:${crypto.randomUUID()}`,
});

// Sign up in your app with inbox.address here.

const scoped = new MailFnClient({
  baseUrl: process.env.MAILFN_URL!,
  token: credential.token,
});

const result = await scoped.waitForMessages(inbox.id, {
  senderDomain: "example.com", // replace with your app's sending domain
  subject: "Verify", // a word in your verification email's subject
  after: startedAt,
  timeoutMs: 30_000,
});

if (result.status === "matched") {
  const verification = await scoped.extractVerification(inbox.id, result.messages[0].id, "otp");
  console.log(verification.value);
}
```

`waitForMessages` returns `{ status: "timeout", retryable: true }` instead of throwing when
nothing arrives in time, and it stops early if you pass an `AbortSignal`. Filter by sender,
subject, time and expected count when several messages may arrive. Use `"verification_link"`
instead of `"otp"` to pull out a link.

## Next steps

- [Credentials and scope](/docs/credentials-and-scope): which token can do what.
- [Webhooks and domains](/docs/webhooks-and-domains): get notified of new mail, or use your own domain.
- [Cloudflare runtime](/docs/cloudflare-runtime): every setting the Worker reads.
- [Client reference](/docs/reference/client): the rest of the `MailFnClient` methods.
