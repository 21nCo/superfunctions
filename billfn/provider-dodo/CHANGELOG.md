# Changelog

## Unreleased

- Checkout verification tells `@billfn/core` when the payment it read and checked for the purchase succeeded with an
  amount above zero. A core that lists purchases with their paid time then dates a subscription that was already
  canceled or expired when BillFn first stored it. An active subscription with a trial, an active
  subscription whose starting payment was read and is not paid yet or has failed, and an active purchase whose payment
  was read and is not above zero, is reported as not confirmed and gets no paid time from its status.

## 0.10.2

- `@billfn/core` is now a peer dependency (`^0.10.2`) instead of a regular dependency. Apps must install `@billfn/core` 0.10.2 or later in the 0.10.x line themselves; npm warns or fails when an app pins an older core. If your app uses the `billfn` package, upgrade it to 0.10.2 or later in the 0.10.x line.
- Core 0.9.x is no longer accepted: it does not apply a catalog trial only once per account, which this adapter relies on core to decide.
