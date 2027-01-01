---
title: BillFn
description: Self-hosted billing and entitlement layer for subscriptions, checkouts, usage metering, and payment provider webhooks.
---

BillFn is a self-hosted billing and entitlement layer. Payment providers remain the source of truth for money movement, while BillFn normalizes billing accounts, subscriptions, usage meters, webhook receipts, and entitlement snapshots in your own database so your application can check what an account is allowed to do without parsing provider payloads. Check [Functions](/docs/functions) for current release status.

## When to use it

- You want one internal entitlement and quota API across web and mobile payment providers (currently Dodo and Apple App Store).
- You need idempotent webhook ingestion, subscription state synchronization, usage metering, and reconciliation stored in your own database.
- You want typed clients for TypeScript, Svelte, Python, or Swift reading normalized plans, entitlements, and usage.

## When not to use it

- You need a turnkey Stripe, Polar, Google Play, or Microsoft Store adapter today; those provider adapters are not included yet.
- You only take an occasional one-off payment and can read your payment provider's API directly without an entitlement or usage ledger.

## Install

```sh
npm install billfn @superfunctions/db@^0.6.0
```

`billfn` re-exports `@billfn/core`. For queue-backed reconciliation, add `@superfunctions/queue@^0.3.1` or choose a combination from [database and queue compatibility](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/getting-started.mdx#database-and-queue-compatibility). Add `@billfn/provider-dodo` or `@billfn/provider-apple` for payment providers, and `@billfn/client` or `@billfn/svelte` for clients. See [Package map](/docs/packages) for shared package releases.

## Smallest example

Create a BillFn instance with an in-memory database and a one-plan catalog, then fetch the catalog route:

```js
import { createBillFn } from "billfn";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const bill = createBillFn({
  db: memoryAdapter({ debug: false }),
  catalog: {
    plans: [
      {
        productKey: "example-app",
        planKey: "pro",
        displayName: "Pro",
        features: { sync: true },
        limits: { storage: 1000 },
        prices: [],
      },
    ],
  },
  providers: {},
});

const response = await bill.router.handle(new Request("http://localhost/billfn/catalog"));
console.log(response.status, await response.text());
```

Expect HTTP 200 with the normalized `pro` plan catalog. For production, configure a durable `@superfunctions/db` adapter, add real provider adapters and prices, and supply `auth.resolveSubject` so account routes know who a request acts for.

## Server setup

BillFn does not follow the [common pattern](/docs/common-pattern). It starts in one step with `createBillFn({ db, catalog, providers })`, taking `db` instead of a separate declaration and `createServer({ database })` step. The returned instance still exposes `getSchema()` for migrations.

## What it works with

- `@superfunctions/db` adapters, `@superfunctions/queue` for reconciliation jobs, and [`@superfunctions/http`](/docs/packages/http) framework adapters for mounting `bill.router`.
- [AuthFn](/docs/functions/authfn) for resolving authenticated billing subjects, [FileFn](/docs/functions/filefn) through `bill.quotaProvider`, and `@billfn/admin` for [Super Console](/docs/super-console).
- Python and Swift clients sharing the same HTTP contract.

## Full documentation

Read the [BillFn docs](https://billfn.com/docs) for provider setup, subject resolution, entitlements, quotas, and schema migrations. See [Functions](/docs/functions) for current release status.
