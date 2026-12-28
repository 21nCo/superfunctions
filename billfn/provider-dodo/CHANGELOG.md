# Changelog

## Unreleased

- Checkout verification and the `payment.succeeded` event tell `@billfn/core` when a succeeded payment above zero
  belongs to the purchase (`paymentConfirmed: true`). A core that lists purchases with their paid time dates them only
  from this proof, so upgrade both packages together. A subscription event or subscription read never carries it, and
  neither does a payment that charges several subscriptions or names no customer.

## 0.10.2

- `@billfn/core` is now a peer dependency (`^0.10.2`) instead of a regular dependency. Apps must install `@billfn/core` 0.10.2 or later in the 0.10.x line themselves; npm warns or fails when an app pins an older core. If your app uses the `billfn` package, upgrade it to 0.10.2 or later in the 0.10.x line.
- Core 0.9.x is no longer accepted: it does not apply a catalog trial only once per account, which this adapter relies on core to decide.
