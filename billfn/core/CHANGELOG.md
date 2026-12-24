# Changelog

## Unreleased

- A StoreKit read no longer restores an Apple charge after its full refund,
  whatever triggered the read: a sync, a queued sync job, a verification or a
  restore. Such a read fails with a retryable `BILLFN_PROVIDER_ERROR` until
  StoreKit catches up; the reconciliation worker retries a queued job. A full
  refund that arrives after such a read still cancels its charge. A renewal with
  a later period and a refund reversal (`REFUND_REVERSED`) still apply. The
  protection starts with Apple's signed `REFUND` notice, also for a refund
  requested through BillFn. Refunds and reversals processed before this release
  are not remembered: if you replay an old `REFUND` whose refund Apple later
  reversed, replay its `REFUND_REVERSED` as well.
- An account scan syncs the account's other subscriptions before it fails for a
  read that has to be retried.
- Breaking. The HTTP checkout route rejects caller-supplied return URLs by
  default. List the permitted origins in `checkout.allowedReturnOrigins` or
  explicitly allow caller-chosen origins with `checkout.allowAnyReturnUrl`.
- Breaking. The database schema is now version 9. Before deploying, add the
  `usageReservations` table, the new `usageMeters` and `usageLedger` columns and
  their indexes, and update your ORM mappings, even if you use only the legacy
  quota provider. Existing rows need no backfill.
- `billfn.reserveUsage()`, `commitUsage()` and `releaseUsage()` hold quota while
  an action runs, so concurrent callers cannot both take the last room. A hold
  expires after 15 minutes unless you set `ttlSeconds`.
- `billfn.recordUsage()` counts repeated calls with the same `idempotencyKey`
  once. Pass a key if you retry after an error: without one, a retry can count
  twice. When BillFn cannot tell whether a write without a key arrived, it throws
  `BILLFN_USAGE_RESULT_UNKNOWN` with a key to retry with. It rejects negative,
  fractional and non-finite amounts, and amounts above 2,147,483,647. `quotaProvider.recordUsage()` still accepts signed adjustments.
- Breaking. The HTTP checkout route ignores the body's `customer` object,
  including any billing address. Use `auth.resolveCustomer` to supply the
  customer's email and name. A trusted server can pass a billing address to
  `billfn.createCheckout()` directly. Deployments with trusted HTTP callers can
  accept their `customer` object by setting `checkout.allowClientCustomer`.
- An Apple refund of an older charge no longer undoes access restored while
  StoreKit was being read.
