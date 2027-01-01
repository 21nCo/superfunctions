# Changelog

## Unreleased

- A trial stays used for the account and plan family it was offered for, also
  after expiration, cancellation or a plan change, once one verified provider
  record shows it, names its checkout and shows the offered product. A failed
  first payment alone leaves the trial available. A late provider record can
  record a trial without moving the subscription's state. A customer whose trial
  started before this version, or without an offer that BillFn stored, may get
  at most one more trial. An adapter that sets `checkoutTrialOverride` has to
  name the checkout and the product in its records.
- A restore no longer completes an open checkout that only the caller named and
  the purchase did not pay for.

## 0.10.2

- For providers other than Apple, a plan that the provider has already changed
  stays. A payment, cancel, resume
  or refund that crosses the change no longer writes the old plan back, and a
  plan event that arrives late still changes the plan and the price. A late
  `payment.succeeded` can still link its charge when it wins charge ordering.
  A refund or dispute event preserves the plan even when it carries the
  product of the payment it takes back.
  When BillFn cannot establish which price the charge paid,
  `refunds.authorize` omits the charge's plan and price. Two
  payments with the same time end with the same charge in either order. A
  repeated `verifyCheckout`, for example a success page opened again, keeps the
  newest charge and a completed checkout. A restore takes the plan from the
  product in the provider's answer. The times of the plan and the charge are
  stored in the subscription's metadata without a migration. The first
  activation of a purchase whose product the catalog has since given to
  another plan keeps the plan that its only linked checkout sold. Apple
  subscriptions keep their existing behavior.
- A one-time price can give access for a fixed term: set
  `accessTerm: { unit: 'year', count: 1 }` (or `month`) on it. BillFn stores the
  start and end with the purchase and ends the access without a provider event.
  The catalog rejects terms longer than 100 years (1,200 months) at startup.
  The term starts at the provider's payment time, or when BillFn first sees the
  payment confirmed if the provider gives none. Dodo gives it only in its
  `payment.succeeded` event.
  Terms of the same plan follow each other in the order they were paid, and a
  full refund or lost dispute moves the next one forward to that moment. When a
  payment is refunded in parts, that moment is when BillFn first sees the whole
  charge returned. While a term gives access, a lifetime purchase of the same
  plan goes before it, and the latest one-time purchase goes before the order of
  `catalog.plans`. A price without `accessTerm` works as before. Run the
  `lifecycle-events` job to record `entitlement.changed` when a term ends; an
  entitlement read also ends it. An adapter whose checkout can complete with no
  amount due reports `accessTermConfirmed: true`.
- The `@superfunctions/db` peer also accepts `^0.5.0` and `^0.6.0`, and the
  optional `@superfunctions/queue` peer also accepts `^0.3.0`. Every range
  accepted before still works.
- A Dodo payment event that names no single subscription no longer turns off the
  renewal of the subscription it belongs to, and the app no longer receives
  `subscription.canceled` for it. A payment whose money went back still does
  both. One-time purchases work as before.
- Billing account IDs are compared exactly, also when the database ignores case,
  accents or trailing spaces. An account stored under another spelling counts as
  not found, so its plan, usage and quota no longer reach a caller who asked for
  a similar ID. A call that would create the missing account throws
  `BILLFN_CONFLICT` and writes nothing. Nothing changes on a database that
  compares text exactly, such as PostgreSQL or SQLite by default.
- `billfn.services.subscriptions.list({ subject })` lists all purchases on a
  billing account with their price and state, and with the time they were first
  stored as paid (`purchasedAt`) when known. For a subscription that renews it
  is the time of its first payment, never that of a later renewal; when BillFn
  is not sure, it is missing. The refund authorization hook receives the
  price the refunded charge paid and the paid time of a one-time purchase,
  including on keyed retries and after a plan change that kept the charge. The
  price is left out when BillFn does not know for certain which one the charge
  paid. A charge that BillFn first links after a plan change is described with
  the new price. The paid time needs the provider package's proof of a payment
  (`paymentConfirmed: true`); an active state alone sets none, and a proof that
  comes after a one-time purchase was already stored as active or ended sets
  none either. For a subscription the provider package also says when nothing is
  paid yet (`paymentConfirmed: false`, or `'nothing_charged'` when the named
  charge ended without taking money), so that the first charge after it can set
  the time. Upgrade `@billfn/provider-dodo` together with this version, because
  times are missing with an older one.
  When the record that belongs to an `active` event cannot be written, BillFn
  asks for the event again.
- Breaking. `POST /subscriptions/change` returns 403 when the request body sets
  `prorationBehavior`. Omit it to use the provider's default, or set
  `subscriptions.allowCustomerProration: true` in the host config to accept
  `provider_default`, `prorate`, and `none`. Direct service and admin calls can
  still choose the proration behavior.
- Breaking. The HTTP checkout route rejects caller-supplied return URLs by
  default. List the permitted origins in `checkout.allowedReturnOrigins` or
  explicitly allow caller-chosen origins with `checkout.allowAnyReturnUrl`.
- Breaking. The database schema is now version 11. Before deploying, add the
  `usageReservations` table, the new `usageMeters` and `usageLedger` columns and
  their indexes, and the nullable `billingAccounts.checkoutReservation`,
  `checkoutSessions.expiresAt`, `checkoutSessions.providerProductId` and
  `reconciliationJobs.historyRetryDispatchAt` columns.
  Update your ORM mappings, even if you use only the legacy quota provider.
  Existing rows need no backfill.
- A catalog trial (`trialDays`) is offered once per billing account and plan
  family. The family is the plan's `family`, or its `planKey` when none is set.
  An account with a recorded trial in that family, also one it canceled, gets
  the checkout without a trial. BillFn counts a subscription from a completed
  checkout for which this version offered the trial, and a subscription stored
  as `trialing` or with a `trialEnd`. A Dodo trial started with core 0.9.x is
  not recorded this way, so that account can get one more trial. Checkouts
  opened before a completed trial is recorded can each offer one. The checkout
  response says in `trialApplied` whether BillFn applied the trial. The rule
  applies to prices with `trialDays` whose adapter sets `checkoutTrialOverride`,
  as `@billfn/provider-dodo` does; Apple manages its own introductory offers.
  Upgrade `@billfn/provider-dodo` together with this version.
- `checkout.singleOpenCheckout` reserves one Dodo checkout per billing account. Apple takes no
  part, and a config with any other provider is refused at start-up. While the reservation holds,
  a second request returns `BILLFN_CHECKOUT_NOT_AVAILABLE` with the reserved checkout ID and its
  link once available.
- A checkout session records the product it sold. A webhook naming it through metadata must confirm
  that product, and any plan the notice resolves in the current catalog must agree with the checkout.
  Older sessions compare against the current product. Adapters include the provider's product in
  `billingState.raw` because after the price moves to another product, missing evidence drops the
  checkout reference and emits `billfn.webhook.checkout_reference.dropped`, leaving the payment waiting
  if it cannot link or apply independently.
- A plan limit can refill on the first of each calendar month (UTC): list it in
  the plan's `limitRefills`, for example `{ api_requests: 'calendar_month' }`.
  Other limits keep their running total. Upgrade every process that runs
  BillFn on the database, including scheduled jobs, before a catalog uses
  `limitRefills`: an older version keeps using the total of an earlier month.
  `quotaProvider.checkQuota()` and `quotaProvider.recordUsage()` refuse a
  resource that any plan refills, because the signed adjustments belong to no
  month. Reserve and commit where the limit must
  hold; `billfn.recordUsage()` only counts. Do not give a refill
  rule to a resource that FileFn charges: FileFn uses both calls.
- `billfn.getUsageQuota({ subject, resource })` answers limit, use, holds, refill
  rule and current period of one usage limit in one server call, or `null` when
  the subject has no quota to use. It is a reading: only `reserveUsage()` admits
  work.
- `billfn.reserveUsage()`, `commitUsage()` and `releaseUsage()` hold quota while
  an action runs, so concurrent callers cannot both take the last room. A hold
  expires after 15 minutes unless you set `ttlSeconds`. `reserveUsage()` also
  returns the reservation's `state`, `amount`, `expiresAt` and whether it was
  `repeated`. The same idempotency key finds an active or committed reservation,
  refuses another amount for it, and reserves again after one that was released,
  expired or denied. Pass `subject` and `resource` to `commitUsage()` and
  `releaseUsage()` to settle only that payer's hold. `details.reason` of a
  `BILLFN_CONFLICT` tells an expired hold, an inactive one and too many
  concurrent writers apart.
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
- Breaking. When an account has more than one subscription or purchase, a fixed
  order now decides which plan gives access, no longer the one written last.
  Those that give access (`active`, `trialing`, `grace` or `past_due`) come
  first, then one-time purchases before recurring subscriptions, then the plan
  that is earlier in `catalog.plans`, then the later period end. Fixed terms
  change the order of one-time purchases as described above. A subscription whose
  plan is no longer in the catalog gives no access. The order applies when BillFn
  next writes the account's entitlements. Before you update, check that
  `catalog.plans` lists the plan that should win first, and that every plan with
  current subscribers is still in the catalog.
- Breaking. `createWebhookIngress` makes at most 8 owner lookups for one
  delivery, 4 at a time and within 5 seconds in total. Before, it asked every
  region about every reference in the event. When no owner was found and some
  lookups were not started or not answered, it answers 503 and forwards nothing,
  so the provider sends the delivery again, with the same limit. An event with
  two references needs two lookups per region, so 8 cover four regions. Before
  you update with more regions, route by `billfn_region` metadata or
  `resolveRegion`, or raise `maxOwnerLookups`; `ownerLookupConcurrency` and
  `ownerLookupTimeoutMs` set the other two limits. See
  [Regions and webhook ingress](https://billfn.com/docs/server/regions).
- An Apple refund of an older charge no longer undoes access restored while
  StoreKit was being read.
- A request whose path has broken percent-encoding, such as
  `/webhooks/%E0%A4%A`, gets a 400 with code `BILLFN_VALIDATION_ERROR` instead of
  a 500.

## 0.9.4

- The `@superfunctions/db` peer also accepts `^0.5.0` and `^0.6.0`, and the optional `@superfunctions/queue` peer also
  accepts `^0.3.0`. Every version accepted by 0.9.3 still works.
- BillFn itself behaves as in 0.9.3: the same API and options, the same schema version and the same tables.

### Upgrading from 0.9.3

- BillFn needs no change and no migration of its own.
- If you also move `@superfunctions/queue` from 0.2 to 0.3 and use its `DatabaseQueueAdapter`, upgrade the queue's own
  jobs table before you deploy: run the adapter's `migrate()`, or apply the queue package's
  `0002_queue_delivery_id.sql`. It adds one nullable column, `delivery_id`. The shipped SQL file fits only the default
  table, `queue_jobs`. If you set your own `tableName`, apply the SQL from
  `queueDeliveryIdMigrationSql(dialect, tableName)` instead.
- `@superfunctions/queue` 0.3 needs global Web Crypto (`globalThis.crypto`). Node 20 and later have it; start Node 18
  with `--experimental-global-webcrypto`.
