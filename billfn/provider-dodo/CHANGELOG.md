# Changelog

## Unreleased

- For a one-time purchase, checkout verification, restore, the `payment.succeeded` event and the event of a full refund
  or lost dispute tell `@billfn/core` that a payment above zero succeeded (`paymentConfirmed: true`). A core that lists
  one-time purchases with their paid time dates them only from this proof, so upgrade both packages together. A payment
  named at checkout verification that was made through another checkout carries no proof, and neither does a payment or
  an event of a subscription.
- Requires `@superfunctions/webhooks` 0.1.2 or later in the 0.1.x line, which needs a patched `undici` (6.29.1 or later).

## 0.10.2

- `@billfn/core` is now a peer dependency (`^0.10.2`) instead of a regular dependency. Apps must install `@billfn/core` 0.10.2 or later in the 0.10.x line themselves; npm warns or fails when an app pins an older core. If your app uses the `billfn` package, upgrade it to 0.10.2 or later in the 0.10.x line.
- Core 0.9.x is no longer accepted: it does not apply a catalog trial only once per account, which this adapter relies on core to decide.
