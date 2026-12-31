---
title: MailFn
description: Self-hosted programmable inboxes for apps, agents, and automated tests to receive real email and extract codes or links.
---

MailFn gives applications, agents, and test suites programmable inboxes on a domain you control. It accepts real email, stores the original MIME message and attachments as evidence, parses normalized content, and lets callers wait for matching messages and extract one-time codes or verification links. Check [Functions](/docs/functions) for current release status.

## When to use it

- You want real, expiring or stable inboxes on your own domain for end-to-end tests, AI agents, or application workflows without a hosted mailbox SaaS.
- You need deterministic `waitForMessages` polling and structured OTP or verification-link extraction backed by raw MIME evidence.
- You want a self-hosted Cloudflare Workers service (`@mailfn/cloudflare`) paired with a typed client (`mailfn`), CLI, or MCP server.

## When not to use it

- You only need to send outbound transactional email and do not need programmable inbound inboxes; use [SendFn](/docs/functions/sendfn) instead.
- You need IMAP, POP3, or JMAP access for human mail clients, or a hosted service without operating Cloudflare Email Routing, D1, R2, and Queues.

## Install

```sh
npm install @mailfn/core
```

`@mailfn/core` runs the provider-neutral domain service and in-memory adapters locally. To call a deployed MailFn service from an app or test suite, install `mailfn` (which exports `MailFnClient`); to deploy the Cloudflare runtime, install `@mailfn/cloudflare`. Add `@mailfn/testing` for test fixtures, `@mailfn/cli` for command-line access, or `@mailfn/mcp` for agent tools.

## Smallest example

Run the provider-neutral MailFn core with in-memory stores, bootstrap a project, and create an expiring inbox:

```js
import {
  MailFn,
  MemoryMailFnObjectStore,
  MemoryMailFnStore,
  noOpSecretProtector,
} from "@mailfn/core";

const mail = new MailFn({
  store: new MemoryMailFnStore(),
  objects: new MemoryMailFnObjectStore(),
  defaultDomain: "inbound.example.com",
  secretProtector: noOpSecretProtector, // Local testing only.
});

const { project, credential } = await mail.bootstrapProject({
  slug: "demo",
  displayName: "Demo",
});
const actor = await mail.authenticate(credential.token);
const { inbox } = await mail.createInbox(actor, {
  projectId: project.id,
  kind: "expiring",
  expirySeconds: 3600,
});
console.log(project.slug, inbox.address);
```

Expect `demo` followed by a generated `inbox-...@inbound.example.com` address. `noOpSecretProtector` and the in-memory stores are for local testing only; production deployments use `@mailfn/cloudflare` with D1, R2, Queues, and an encrypted secret protector.

## Server setup

MailFn does not follow the [common pattern](/docs/common-pattern). Its production runtime is a Cloudflare Worker created with `createMailFnCloudflareHandlers()` from `@mailfn/cloudflare` using Cloudflare Email Routing, D1, R2, and Queues, while `@mailfn/core` constructs `new MailFn({ store, objects, ... })` with its own store interfaces.

## What it works with

- Cloudflare Workers, Email Routing, D1, R2, and Queues through `@mailfn/cloudflare`, and [SendFn](/docs/functions/sendfn) through `@mailfn/sendfn` for optional outbound email.
- `mailfn` (`@mailfn/client`), `@mailfn/testing`, `@mailfn/cli`, `@mailfn/mcp`, and `@mailfn/admin` for [Super Console](/docs/super-console).

## Full documentation

Read the [MailFn docs](https://mailfn.com/docs) for Cloudflare deployment, scoped credentials, message waits, webhooks, and client reference. See [Functions](/docs/functions) for current release status.
