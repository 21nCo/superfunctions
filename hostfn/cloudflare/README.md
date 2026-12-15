# Cloudflare Workers route sync

`@hostfn/cloudflare` reconciles the routes you specify in one Cloudflare zone.
It creates missing patterns, keeps matching routes, and repoints routes whose
Worker script has changed.

```ts
import { syncZoneRoutes } from '@hostfn/cloudflare';

const summary = await syncZoneRoutes({
  zoneName: 'example.com',
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
  token: process.env.CLOUDFLARE_API_TOKEN!,
  routes: [{ pattern: 'example.com/docs/*', script: 'docs-worker' }],
  dryRun: true,
});
```

Pass `zoneId` to address a zone directly. Name lookup requires exactly one
matching zone. Cloudflare API failures throw `CloudflareApiError` with the
HTTP status and any API error details. You can pass a `cloudflare` transport
for testing that returns the unwrapped API result.

Use the exact spelling of an existing pattern. When only the hostname case
differs, the sync stops before writing so it cannot repoint a legacy route
with different matching rules.
