---
title: Operations and limits
description: What to monitor, how retention and recovery work, and the settings that stay off by default.
---

## Before you receive real mail

- Provision D1, R2, both Queues with their dead-letter queues, the Email Routing rule and the
  secrets described in [Getting started](/docs/getting-started).
- Keep the scheduled trigger (`*/15 * * * *` in the example config): it runs retention and
  recovers webhook deliveries that were never sent.
- Point webhooks at a DNS name that resolves straight to your origin. Cloudflare-proxied hosts are
  rejected, because a Worker can't open a TCP connection to Cloudflare's own IP ranges.
- Set `MAILFN_STORAGE_REGION` to where your D1 database and R2 bucket live (a label such as `global`, `eu`,
  `us` or `in`), and set `MAILFN_ALLOWED_DATA_REGIONS` to the same value: the Worker refuses to start
  with `MAILFN_REGION_BINDING_MISMATCH` when they differ. Projects default to `global`, so pass
  the same region as `"dataRegion"` when you create a project. One deployment serves one region;
  run a separate Worker, database and bucket per region.

## Monitor

`GET /health` returns the API version. `GET /v1/operations/snapshot` reports active and expired
inboxes, pending and failed parses, storage, webhook failures, authorization failures and
rate-limit events. Alert on dead-letter queue growth, messages stuck in `queue_failed` or
`parse_failed`, webhook quarantine, D1 or R2 errors and retention failures. Make sure your logs
don't capture `Authorization` headers or message bodies.

## Recovery

- **Queue outage:** messages that arrived stay in `queue_failed` with their raw MIME. Call
  `POST /v1/admin/reconcile` once the queue is back.
- **Before a change:** record a D1 Time Travel bookmark with
  `wrangler d1 time-travel info <database>`, and keep the previous Worker version and Email Routing
  rule so you can roll back. Rolling back the Worker usually keeps the current D1 data; restoring
  D1 to the bookmark erases mail and credentials written since, so follow the
  [rollback steps](/docs/reference/operations) before you restore. Don't rely on
  `wrangler d1 export`: MailFn's search index is an FTS5 virtual table, and D1 can't export a
  database with virtual tables into a dump it can import again.
- **Raw messages and attachments** live in R2, not D1, so a D1 restore doesn't bring them back. R2
  has no object versioning: if you need to recover them, copy the bucket to a second bucket on a
  schedule and test restoring from it.

## Off by default

These settings in `wrangler.jsonc` stay `false` unless you are building a multi-tenant hosted
service on top of MailFn: `MAILFN_PUBLIC_PLATFORM_ENABLED`, `MAILFN_BILLING_ENABLED`,
`MAILFN_SUPPORT_ENABLED` and `MAILFN_PROTOCOL_SERVICES_ENABLED`. Keep
`MAILFN_PRODUCTION_SECURITY_APPROVED` false until that service has passed a security review. With
the public platform on, outbound mail stays blocked until `MAILFN_PRODUCTION_SECURITY_APPROVED` is
also set. MailFn has no IMAP, SMTP or JMAP server.

See the [operations guide](/docs/reference/operations) and [threat model](/docs/reference/threat-model)
for the full detail.
