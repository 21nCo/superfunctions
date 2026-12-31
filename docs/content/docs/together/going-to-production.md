---
title: Going to production
description: Set up durable services, rate limits, workers and webhook delivery for a production deployment.
---

Start by listing what each function needs at runtime. Supply connections, credentials and callbacks when starting the server, so tools can still load its declaration separately.

## Provision and verify runtime dependencies

| You supply | Verify before routing traffic |
| --- | --- |
| Database and storage | Choose adapters supported by each function. Apply [migrations](/docs/together/database-and-migrations), check access from the target runtime and test recovery from a backup. |
| Public origins and authentication | Configure the real HTTPS origins and callback URLs. Check sign-in, sign-out, session cookies and authorization through the public proxy. |
| Secrets and provider access | Inject credentials and signing or encryption keys at startup. Test with environment-specific providers and keys, and plan rotations so in-flight requests and existing encrypted data remain usable. |
| Rate-limit storage and workers | Share limiter state where the limit must hold across replicas. Use a durable queue for work that must survive restarts, and schedule the worker or job consumer that drains it. |
| Telemetry | Check that logs or traces correlate a request with its background work. Track errors, rate-limit denials, queue age and webhook failures. Redact credentials and sensitive payloads. |

## Limit requests before queueing work

Choose the rate-limit key from trusted context, such as a verified tenant and the operation being limited. Scope worker queues to the workloads they serve and enforce tenant boundaries where a shared worker handles several tenants.

```mermaid
flowchart TD
  accTitle: Rate-limit requests before enqueuing jobs
  A[Incoming request] --> B{Tenant rate limit}
  B -->|Allowed| C[Persist job]
  B -->|Denied| D[Return HTTP 429]
  C --> E[Worker claims job]
```

| Stage | What to do |
| --- | --- |
| Ingress | Check the limit before creating work. Use a fixed window for a straightforward quota, a sliding window for a rolling count, or a token bucket for bursts within a replenishing budget. |
| Denied | Return HTTP 429 and include retry timing if known. The request does not create a job. |
| Accepted | Persist the job before reporting that it was accepted. Use a store with the atomic operations required by your limiter when several instances enforce one quota. |
| Worker | Claim a lease, perform the work and acknowledge it. A job can be delivered again if a worker loses its lease or crashes before acknowledging it. |
| Failure | Retry transient failures with bounded backoff and jitter. Record terminal failures for inspection. The database queue retains jobs explicitly marked dead. |

For `@superfunctions/queue`, pass the claim's `attempt` to lease extensions, acknowledgements and failures so a stale worker cannot update a newer claim. Use `deliveryId` as the stable identifier for deduplicating side effects across retries. A queue adapter stores and leases jobs. Your application still has to run the consumer and make side effects idempotent.

## Deliver and receive webhooks

```mermaid
flowchart TD
  accTitle: Send a signed webhook and handle delivery outcomes
  G[Serialize event with a stable event ID] --> A[Timestamp and sign this attempt]
  A --> B[Send HTTPS request]
  B --> C{Delivery outcome}
  C -->|2xx| D[Record success]
  C -->|Transient with attempts left| E[Back off with jitter]
  E --> A
  C -->|Permanent or exhausted| F[Record failure and surface for review]
```

| Stage | Responsibility |
| --- | --- |
| Build and sign | Serialize the event and sign the body with the scheme the receiver expects. For Standard Webhooks, use a fresh timestamp and signature on each attempt and keep the same event ID across retries. Use a scoped signing key and store it on the server. |
| Send | Use HTTPS and a delivery timeout. Record the attempt number, outcome and response status without storing secrets or unnecessary response bodies. |
| Verify and accept | Verify the exact received body before parsing or acting. For Standard Webhooks, validate the timestamp and use the verified event ID to deduplicate deliveries. Return success only after durable acceptance. |
| Retry or escalate | Treat a successful response as delivered. Retry transient failures with a bounded attempt budget and backoff. Surface permanent or exhausted failures for investigation or deliberate replay. |

For a sender that uses Standard Webhooks with a UTF-8 payload, this Node.js helper checks the signature before handing the body to application code. Call it before consuming the request body. The helper preserves a leading byte order mark if present and rejects malformed UTF-8. The signature verifier checks freshness and uses a timing-safe comparison.

```ts
import { verifyStandardWebhookSignature } from "@superfunctions/webhooks";

export async function readVerifiedWebhook(request: Request, secret: string) {
  const id = request.headers.get("webhook-id");
  const timestamp = request.headers.get("webhook-timestamp");
  const signature = request.headers.get("webhook-signature");
  if (!id || !timestamp || !signature) return null;

  const bytes = await request.arrayBuffer();
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  if (!verifyStandardWebhookSignature(body, { id, timestamp, signature }, secret)) {
    return null;
  }

  return { id, body };
}
```

Reject failed verification. For verified events, validate the parsed payload, then record acceptance and the event ID durably so a repeated delivery cannot repeat the work. For outgoing deliveries you control, install the new verification key before switching the signer. Keep the previous key available for a bounded overlap if in-flight deliveries can still use it, and retire it when that window closes. Follow the provider's rotation procedure for incoming events. Keep a body-size limit at the HTTP boundary.

Use the [package map](/docs/packages) to find the shared middleware, queue, database and webhook packages. Run a smoke test through the deployed route and worker using the same adapter choices you tested before deployment.
