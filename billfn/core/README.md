# @billfn/core

The BillFn core: the billing domain, service, HTTP router, schema helpers, and entitlement and quota providers. The
`billfn` package re-exports it: `import ... from "billfn"`.

## Install

<!-- region:install -->
BillFn needs three things to start: a `@superfunctions/db` adapter, a billing catalog, and at least one provider
adapter.

```bash
npm install @billfn/core@0.9.4 @billfn/provider-dodo@0.10.0 @superfunctions/db@^0.3.1
```

BillFn also accepts DB `0.2.x`, `0.4.x` and `0.6.x`. If you use
`@superfunctions/queue` for reconciliation, install `@superfunctions/db` as a
direct dependency: `^0.3.1` with queue `0.2.x`, or any version from `0.3.1` to
`0.6.x` with queue `0.3.1`. Add it when upgrading if npm previously installed DB
automatically.
<!-- endregion:install -->

## Usage

<!-- region:usage -->
```ts
import { createBillFn, type BillFnCatalog } from "@billfn/core";
import { createDodoProvider } from "@billfn/provider-dodo";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";

const catalog: BillFnCatalog = {
  plans: [
    {
      productKey: "nucleus",
      planKey: "pro",
      displayName: "Pro",
      features: { sync: true, analytics: true },
      limits: { storage: 1_000 },
      prices: [
        {
          priceId: "price_pro_dodo_month",
          provider: "dodo",
          providerProductId: "pdt_pro_month",
          currency: "USD",
          amount: 12,
          kind: "subscription",
          interval: "month",
        },
      ],
    },
  ],
};

const billfn = createBillFn({
  db: memoryAdapter({ debug: false }), // in-memory, for trying it out; use a durable adapter in production
  catalog,
  providers: {
    dodo: createDodoProvider({
      apiKey: process.env.DODO_API_KEY!,
      webhookSecret: process.env.DODO_WEBHOOK_SECRET!,
    }),
  },
});
```

This example targets Dodo's test mode, the adapter's default: use a test mode key (`dodo_test_...`). Production sets
`environment: "live_mode"` with a live key; see [server setup](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/server/setup.mdx).

`createBillFn()` returns a service instance with:

- `router`, the HTTP routes under `basePath` (default `/billfn`): status, catalog, entitlements, usage, checkouts,
  subscription cancel and sync, purchase restore, and `POST /billfn/webhooks/:provider`;
- `getSchema()`, the database schema for migrations;
- direct methods such as `createCheckout()` and `verifyCheckout()`;
- `subscriptionProvider` and `quotaProvider`, for the rest of your app to read entitlements and quotas.
<!-- endregion:usage -->

## Configuration

<!-- region:configuration -->
If you do not override them, `namespace` defaults to `"billfn"`, `basePath` to `"/billfn"`, ids come from the built-in
`defaultIdFactory()`, and billing accounts come from the default resolver: `organizationId` or `tenantId` becomes an
organization billing account, otherwise `principalId` or `actorId` becomes a user billing account, and a request with
none of them fails.

The router needs `auth.resolveSubject` to know who a request acts for; a `subject` in the request body or query string
is ignored when it is set. Without a resolver the account routes answer 401, unless you set
`auth.allowClientSubject: true` for trusted server-to-server callers. See
[getting started](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/getting-started.mdx) and [routes](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/server/routes.mdx).
<!-- endregion:configuration -->
