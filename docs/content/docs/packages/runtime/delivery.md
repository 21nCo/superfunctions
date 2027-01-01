---
package: "@superfunctions/delivery"
description: Share typed email, SMS, and push provider contracts.
---

Use these TypeScript contracts when one or more libraries need to request notifications through a provider owned by the application. The host supplies the implementation that sends the message, including vendor credentials and any queue or retry policy.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/delivery
```

The TypeScript declarations use Node.js types. If your project does not already include them, run `npm install -D @types/node`.

## Send through an injected provider

```ts
import type { DeliveryProvider, EmailDeliveryRequest } from "@superfunctions/delivery";

export function sendReceipt(provider: DeliveryProvider<EmailDeliveryRequest>) {
  return provider.send({
    channel: "email",
    to: "customer@example.com",
    subject: "Order received",
    text: "Thanks for your order.",
  });
}
```

## Main exports

| Export | Use |
| --- | --- |
| `DeliveryProvider<TRequest, TResult, TEvent>` | Define a `send` method that returns a result or a promise. An optional `emit` method can handle a typed event. |
| `DeliveryRequest`, `DeliveryChannel`, `DeliveryMetadata` | Define a shared request shape or a custom channel. |
| `EmailDeliveryRequest`, `SmsDeliveryRequest`, `PushDeliveryRequest` | Type the channel-specific fields. Email and SMS use `to`. Push uses `userId`. |
| `CommunicationDeliveryRequest` | Accept any of the three built-in notification request shapes. |
| `DeliveryAttachment` | Describe email attachment content, filename, and optional encoding. |
| `DeliveryResult` | Return a `sent` flag and optional provider metadata. |

Handle the provider's real result. Whether a successful response means the vendor accepted the message or confirmed final delivery depends on the provider. Use a type-only import in the caller and put the actual transport in the host application.

See the [package source](https://github.com/21nCo/superfunctions/tree/dev/packages/delivery), [Queue](/docs/packages/runtime/queue) for background work, and [Webhooks](/docs/packages/runtime/webhooks) for delivering signed events.
