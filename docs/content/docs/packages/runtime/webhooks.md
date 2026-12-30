---
package: "@superfunctions/webhooks"
description: Sign webhook payloads, verify incoming signatures, and send retries from Node.js.
---

Use these Node.js helpers when an integration sends signed JSON events or receives raw payloads that need signature verification. Verify the body as received before parsing or acting on it, and use the delivery helper when the caller needs the outcome of each attempt.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/webhooks
```

## Sign and verify the same payload

```ts
import { signWebhookPayload, verifyWebhookSignature } from "@superfunctions/webhooks";

const rawBody = JSON.stringify({ type: "item.updated", id: "item-123" });
const secret = "test-webhook-secret";
const signature = signWebhookPayload(rawBody, secret);

console.log(verifyWebhookSignature(rawBody, signature, secret)); // true
```

In an integration, read the shared secret from application configuration. On receipt, pass the signature from the sender and the original body text. Parsing and serializing the JSON again can change the signed bytes.

## Main exports

| Export | Use |
| --- | --- |
| `signWebhookPayload` | Generate an HMAC signature string. The default is SHA-256 with hexadecimal encoding. |
| `verifyWebhookSignature` | Check the raw body and signature with the same algorithm, encoding, and optional prefix as the sender. |
| `verifyStandardWebhookSignature` | Verify Standard Webhooks using the message ID, timestamp, signature header, and shared secret. It includes a timestamp tolerance check. |
| `deliverWebhook` | Send a JSON payload, optionally signing it, and get an overall result and a list of attempts. |
| `WebhookDeliveryInput`, `WebhookDeliveryOptions`, `WebhookDeliveryResult` | Type delivery inputs, attempt and delay settings, and results. |

For `deliverWebhook`, `maxRetries` bounds the total number of attempts, including the first one. Set the delays and per-attempt timeout to fit the worker's available time. The helper validates HTTP(S) delivery targets and rejects redirects. Use the attempt status and error to diagnose delivery failures before scheduling another job.

See the [package source](https://github.com/21nCo/superfunctions/tree/dev/packages/webhooks), [HTTP](/docs/packages/http) for receiving requests, and [Queue](/docs/packages/runtime/queue) for background delivery.
