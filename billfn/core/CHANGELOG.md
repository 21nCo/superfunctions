# Changelog

## Unreleased

- A StoreKit read no longer restores an Apple charge after its full refund,
  whatever triggered the read: a sync, a queued sync job, a verification or a
  restore. Such a read fails with a retryable `BILLFN_PROVIDER_ERROR` until
  StoreKit catches up; the reconciliation worker retries a queued job. A full
  refund that arrives after such a read still cancels its charge. A renewal with
  a later period and a refund reversal (`REFUND_REVERSED`) still apply.
- Breaking. The HTTP checkout route rejects caller-supplied return URLs by
  default. List the permitted origins in `checkout.allowedReturnOrigins` or
  explicitly allow caller-chosen origins with `checkout.allowAnyReturnUrl`.
- Breaking. The HTTP checkout route ignores the body's `customer` object,
  including any billing address. Use `auth.resolveCustomer` to supply the
  customer's email and name. A trusted server can pass a billing address to
  `billfn.createCheckout()` directly. Deployments with trusted HTTP callers can
  accept their `customer` object by setting `checkout.allowClientCustomer`.
