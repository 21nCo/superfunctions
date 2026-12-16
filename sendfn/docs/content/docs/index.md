---
title: SendFn
description: Self-hosted communications with provider adapters and persistence.
---

SendFn sends email, WhatsApp and push messages from your own backend, through providers you
choose (AWS SES, Resend, Meta WhatsApp, APNS and FCM). It records each send and its delivery
events in your database, keeps an email suppression list, and can expose an HTTP API. SMS has
only a console adapter for development.

**Status:** `sendfn` 0.0.6 on npm and `sendfn` 0.0.1 on PyPI. Both are early, pre-1.0 releases:
the API can change between versions. The Python package is older than the TypeScript one and has
fewer features; see [Python SDK](/docs/python).

## Start here

- [Getting started](/docs/getting-started): install and send a first message.
- [Channels](/docs/channels): email, SMS, WhatsApp and push calls.
- [Providers](/docs/providers): set up SES, Resend, WhatsApp, APNS and FCM.
- [Persistence and events](/docs/persistence-and-events): what SendFn stores.
- [SES webhooks](/docs/webhooks), [idempotency](/docs/idempotency) and the [HTTP API](/docs/http-api).
- [TypeScript reference](/docs/reference/typescript) and [Python reference](/docs/reference/python).
