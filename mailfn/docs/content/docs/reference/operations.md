---
title: "Operations"
description: Cloudflare setup, monitoring, queues and recovery.
---

## Cloudflare deployment inputs

Use `@mailfn/cloudflare` and copy `wrangler.example.jsonc`. Provision one D1 database, one private R2 bucket, separate parse and webhook-delivery Queues with their own DLQs, and the scheduled retention trigger. Then configure a Cloudflare Email Routing rule (or catch-all) for `MAILFN_DOMAIN` that sends mail to this Worker; Email Routing is configured on the zone, not as a Wrangler binding. Configure these secrets/variables:

- `MAILFN_DOMAIN`, `MAILFN_SECRET_KEY` (32 random bytes, hex or base64)
- `MAILFN_STORAGE_REGION`, matching the provisioned D1 location and R2 jurisdiction; a deployment accepts only this region
- `MAILFN_ADMIN_TOKEN` for project bootstrap/admin operations
- `MAILFN_PROJECT_ID` after bootstrap
- optional `MAILFN_CORS_ORIGINS`
- optional Cloudflare API token, zone ID, and Worker name for custom domains
- custom domains also require `CLOUDFLARE_ZONE_NAME`; it must exactly match the custom domain being enabled, which must be the apex of the zone identified by `CLOUDFLARE_ZONE_ID`
- keep `MAILFN_PUBLIC_PLATFORM_ENABLED`, `MAILFN_BILLING_ENABLED` and `MAILFN_SUPPORT_ENABLED` set to false unless you run MailFn as a hosted multi-tenant service, and turn each one on only after it has been approved on its own; keep `MAILFN_PRODUCTION_SECURITY_APPROVED` false until that service has passed a security review
- keep `MAILFN_PROTOCOL_SERVICES_ENABLED=false`; HTTP/MCP availability never authorizes public IMAP/SMTP/JMAP services

Apply `migrations/0001_mailfn.sql` or allow `createCloudflareMailFn` to run versioned migrations. Bootstrap once with `POST /v1/admin/projects`, store the returned project credential in a secret manager, then set the project ID used by administrative operations.
Provision a separate Worker/D1/R2 deployment for every supported data region. MailFn rejects an allowlist that does not exactly match the deployment's declared storage region; region migration requires an explicit export/import operation and is not performed by configuration alone.

## Health and observability

`GET /health` confirms the Worker/API version. `GET /v1/operations/snapshot` reports active/expired inboxes, pending/failed parses, storage estimate, webhook failures, authorization failures, and rate-limit events with threshold alerts. Usage records support tenant billing/reconciliation but do not activate a billing provider.

Alert on Queue DLQ growth, `queue_failed` or `parse_failed` messages, webhook quarantine, authorization/rate-limit spikes, R2/D1 errors, retention deletion failures, stored-byte growth, and Email Routing failures. Cloudflare logs must not capture Authorization headers or content-bearing bodies.


## Recovery

- Queue outage: accepted messages remain `queue_failed` with raw MIME. Call `POST /v1/admin/reconcile` after Queue recovery.
- Parse failure: raw MIME remains. Fix parser/configuration and replay the versioned job; consumers must tolerate at-least-once delivery.
- Webhook outage: delivery state remains independent of message acceptance. Retry bounded transient failures; quarantine endpoints after repeated failures.
- Retention deletion failure: message/attachment metadata remains so the next scheduled pass can retry. Review `retention.delete_failed` audits.
- D1 metadata write after R2 raw write: raw cleanup is best effort. Inventory R2 keys without matching D1 IDs during maintenance.
- R2 loss: normalized D1 message remains but raw/attachment retrieval fails; restore from bucket recovery if configured.
- Project/inbox bootstrap: D1 batch transactions commit the resource and its initial credential/idempotency record together; a batch failure exposes neither.
- Concurrent inbound duplicate: the unique D1 delivery constraint elects one canonical message; the losing request removes its own R2 object and quota reservations, then returns the canonical row.
- Cloudflare delivery identity: normalized envelope plus SHA-256 raw evidence is the stable retry key. Do not substitute sender-controlled `Message-ID`. Distinct raw messages that reuse a header remain distinct; byte-identical envelope/raw evidence is intentionally treated as the same delivery.
- Ingress reservations: each new hourly bucket deletes older bucket rows through the indexed cleanup path, bounding the durable rate-limit ledger.
- Custom-domain activation: if D1 cannot persist the active rule ID, MailFn deletes the newly created provider rule. Rule creation first reuses a matching owned rule to make retry safe.
- Outbound failure: a newly created daily quota reservation is released when SendFn rejects before accepting the send; queued/sent provider acceptance keeps one deterministic per-draft usage record.

Before runtime changes, record a D1 Time Travel bookmark (`wrangler d1 time-travel info <database>`; `wrangler d1 export` can't produce a reimportable dump because MailFn's search index is an FTS5 virtual table), confirm a recent copy of the R2 bucket exists (R2 has no object versioning, and D1 holds no raw mail or attachments), and retain the prior Worker version and Email Routing rule ID. Time Travel restores a database in place, so rehearse the restore on a separate disposable deployment with its own bookmark, and compare message IDs, raw object keys, attachment hashes, credential status and schema version there. The rehearsal tests the procedure, not the production bookmark. Rollback restores the previous Worker route; keep the current D1 data when the schema is still compatible, because the pre-release bookmark predates any mail and credentials written since. Restore D1 to the bookmark (`wrangler d1 time-travel restore <database> --bookmark=<bookmark>`) only for an incompatible schema change, after stopping writes and preserving or replaying every write made after the bookmark. Time Travel keeps restore points for a limited window (30 days on the Workers Paid plan, 7 on Free), and a bookmark older than that can't be restored. Finish verifying a release inside the window; past it, an incompatible schema has to be fixed forward with a new migration. Never roll schema state backward while leaving a newer Worker active.
