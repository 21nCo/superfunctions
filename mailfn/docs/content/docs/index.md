---
title: MailFn
description: "Give your software an inbox: receive real email, keep the original message, and read codes and links from it."
---

MailFn gives apps, agents and tests real inboxes. It receives mail on a domain you control, stores
each original message and its attachments, parses them, and lets you wait for a message and pull
a one-time code or verification link out of it. You run the service in your own Cloudflare
account; your code talks to it with the `mailfn` client, the CLI or the MCP server. Sending mail
is optional; you add it with a send adapter such as [SendFn](https://sendfn.com).

**Status:** beta (`mailfn` 0.1.2, the `@mailfn/*` packages 0.1.1). Self-hosted on Cloudflare
Workers with D1, R2 and Queues. The API is versioned as `v1`; the packages are pre-1.0 and can
change between minor releases.

## Start here

- [Getting started](/docs/getting-started): deploy the service, create a project and an inbox, and read a code.
- [Cloudflare runtime](/docs/cloudflare-runtime): every setting the Worker reads.
- [Credentials and scope](/docs/credentials-and-scope): project and inbox tokens and what each may do.
- [Operations and limits](/docs/operations-and-limits): what to monitor, retention and recovery.
