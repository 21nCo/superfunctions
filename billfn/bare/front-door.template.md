# billfn

BillFn is a self-hostable billing and entitlement layer for product builders. It gives you billing accounts, checkout
flows, subscription state, entitlement snapshots, usage metering and webhook ingestion behind one normalized interface,
so your product can ask a simpler question: what is this account allowed to do right now?

<!-- include ../README.md#design -->

## Install

```bash
npm install billfn@0.9.4 @billfn/provider-dodo@0.10.0 @superfunctions/db@^0.3.1
```

BillFn also accepts DB `0.2.x`, `0.4.x`, `0.5.x` and `0.6.x`. If you use
`@superfunctions/queue` for reconciliation, install `@superfunctions/db` as a
direct dependency: `^0.3.1` with queue `0.2.x`, or any version from `0.3.1` to
`0.6.x` with queue `0.3.1`. Add it when upgrading if npm previously installed DB
automatically.

`import ... from "billfn"` gives `@billfn/core` at the same version. Add a provider adapter (`@billfn/provider-dodo`,
`@billfn/provider-apple`) and, for the browser, `@billfn/client` or `@billfn/svelte`.

## Quick start

<!-- include ../core/README.md#usage -->

## Configuration

<!-- include ../core/README.md#configuration -->

## Documentation

- [Overview](../docs/content/docs/index.mdx) and [getting started](../docs/content/docs/getting-started.mdx)
- [Architecture](../docs/content/docs/architecture.mdx)
- [Server setup](../docs/content/docs/server/setup.mdx), [routes](../docs/content/docs/server/routes.mdx),
  [entitlements and quotas](../docs/content/docs/server/entitlements-and-quotas.mdx) and
  [administration](../docs/content/docs/server/administration.mdx)
- Providers: [overview](../docs/content/docs/providers/overview.mdx), [Dodo](../docs/content/docs/providers/dodo.mdx),
  [Apple](../docs/content/docs/providers/apple.mdx)
- Clients: [TypeScript](../docs/content/docs/clients/typescript.mdx), [Svelte](../docs/content/docs/clients/svelte.mdx),
  [Swift](../docs/content/docs/clients/swift.mdx), [Python](../docs/content/docs/clients/python.mdx)
- [Production readiness](../docs/content/docs/production-readiness.mdx) and
  [troubleshooting](../docs/content/docs/troubleshooting.mdx)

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

The Swift client (`BillFnSwift`) and the Python SDK (`billfn` on PyPI) live in [billfn/swift](../swift) and
[billfn/python](../python).
