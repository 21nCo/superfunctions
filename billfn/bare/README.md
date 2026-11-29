# billfn

BillFn is a self-hostable billing and entitlement layer for product builders. It gives you billing accounts, checkout
flows, subscription state, entitlement snapshots, usage metering and webhook ingestion behind one normalized interface,
so your product can ask a simpler question: what is this account allowed to do right now?

The core design is entitlement-first:

- providers are the source of truth for money movement
- `billfn` is the internal source of truth for entitlement state
- downstream consumers should read entitlements and quotas, not provider payloads

## Install

```bash
npm install billfn @billfn/provider-dodo @superfunctions/db
```

`import ... from "billfn"` gives `@billfn/core` at the same version. Add a provider adapter (`@billfn/provider-dodo`,
`@billfn/provider-apple`) and, for the browser, `@billfn/client` or `@billfn/svelte`.

## Quick start

```ts
import { createBillFn, type BillFnCatalog } from "billfn";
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

## Configuration

If you do not override them, `namespace` defaults to `"billfn"`, `basePath` to `"/billfn"`, ids come from the built-in
`defaultIdFactory()`, and billing accounts come from the default resolver: `organizationId` or `tenantId` becomes an
organization billing account, otherwise `principalId` or `actorId` becomes a user billing account, and a request with
none of them fails.

The router needs `auth.resolveSubject` to know who a request acts for; a `subject` in the request body or query string
is ignored when it is set. Without a resolver the account routes answer 401, unless you set
`auth.allowClientSubject: true` for trusted server-to-server callers. See
[getting started](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/getting-started.mdx) and [routes](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/server/routes.mdx).

## Documentation

- [Overview](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/index.mdx) and [getting started](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/getting-started.mdx)
- [Architecture](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/architecture.mdx)
- [Server setup](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/server/setup.mdx), [routes](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/server/routes.mdx),
  [entitlements and quotas](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/server/entitlements-and-quotas.mdx) and
  [administration](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/server/administration.mdx)
- Providers: [overview](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/providers/overview.mdx), [Dodo](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/providers/dodo.mdx),
  [Apple](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/providers/apple.mdx)
- Clients: [TypeScript](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/clients/typescript.mdx), [Svelte](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/clients/svelte.mdx),
  [Swift](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/clients/swift.mdx), [Python](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/clients/python.mdx)
- [Production readiness](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/production-readiness.mdx) and
  [troubleshooting](https://github.com/21nCo/superfunctions/blob/dev/billfn/docs/content/docs/troubleshooting.mdx)

## Packages

`billfn` is the front door; the scoped packages remain for installing one part.

| Package | What it is |
| --- | --- |
| `billfn` | The core as `import "billfn"` |
| `@billfn/core` | Billing domain, service, router, schema helpers, entitlement and quota providers; `billfn` re-exports it at the same version |
| `@billfn/client` | Typed HTTP client for browser or server consumers |
| `@billfn/svelte` | Svelte context and entitlement store helpers |
| `@billfn/admin` | Super Console administration capability backed by the configured BillFn instance |
| `@billfn/provider-dodo` | Dodo adapter: checkout, verification, sync, restore, refunds and webhooks |
| `@billfn/provider-apple` | Apple adapter: StoreKit verification, sync, restore and App Store Server Notifications |
| `@billfn/swift-bridge` | JavaScript bridge protocol for native-backed embedded web apps |

The Swift client (`BillFnSwift`) and the Python SDK (`billfn` on PyPI) live in [billfn/swift](https://github.com/21nCo/superfunctions/tree/dev/billfn/swift) and
[billfn/python](https://github.com/21nCo/superfunctions/tree/dev/billfn/python).
