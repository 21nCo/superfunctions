---
title: Configuration
description: Every option you can pass to authfn() and app.createServer().
---

# Configuration

authfn splits configuration into two stages. Declare a side-effect-free app, then inject runtime dependencies when you create the server. See [SDKs → authfn](../sdk/core) for the typed surface.

```ts
import { authfn, authFnPlugins } from "authfn";
import { authFnPasswordPlugin } from "@authfn/password";
import { authFnEmailOtpPlugin } from "@authfn/email-otp";

const authApp = authfn({
  namespace: "authfn",          // table prefix; defaults to 'authfn'
  basePath: "/auth",            // path the kernel mounts under; defaults to '/auth'
  cookie: { /* ... */ },
  accountLinking: { /* ... */ },
  openApi: { title: "AuthFn API", version: "1.0.0" },
  scopes: { notes: ["read", "write"] }, // scopes API keys may be granted
  apiKeyVerificationCache: false, // the default; read below before turning it on
  plugins: authFnPlugins(
    authFnPasswordPlugin(),
    authFnEmailOtpPlugin(),
  ),
});

const auth = authApp.createServer({
  database,                     // @superfunctions/db Adapter
  stores: { kv, atomicKv },     // optional shared stores
  rateLimit: { enabled: true, resolveClientIp }, // off by default; see below
  environment: { resolve(request) { /* ... */ } },
  hooks: { /* ... */ },
  pluginRuntime: {
    password: { otp: { delivery } }, // required to use password reset
    emailOtp: { delivery },     // required when email-OTP is enabled
  },
  observability: {
    emit(event) { /* ... */ },
  },
});
```

Use `authFnPlugins(...)` when declaring plugins so TypeScript preserves their exact names and infers the matching `pluginRuntime` shape.

## `authfn(config)` — declaration

These options live on `AuthFnConfig`. They are safe to import from schema generation and build tooling because they do not connect to a database or provider.

### `plugins`

An array of `AuthFnPlugin` instances from the `@authfn/*` plugin packages. Each plugin contributes routes, schema, hooks, and OpenAPI surface. See [plugins](../plugins).

### `namespace`

String — the table prefix. Defaults to `'authfn'`. Multiple authfn deployments in the same DB use distinct namespaces (e.g., `authfn_internal`, `authfn_external`).

### `basePath`

Path under the origin (`/auth` by default). The kernel uses this when composing routes.

### `cookie`

See [concepts → cookies](../core-concepts/cookies). Cookie policy can also be overlaid per request by the [runtime resolver](../core-concepts/runtime).

### `accountLinking`

See [concepts → account linking](../core-concepts/account-linking).

### `openApi`

```ts
openApi: true
// or
openApi: {
  title: 'AcmeApp Auth API',
  version: '1.0.0',
}
```

When enabled, the server exposes `auth.openApi()`. The kernel composes the spec from your plugins; this just labels it. See [concepts → openapi](../core-concepts/openapi).

### `scopes`

```ts
scopes: defineAuthFnScopes({
  notes: ['read', 'write'],
  analytics: ['read', 'write'],
})
```

The scope registry (TypeScript `authfn` 0.6.0 and later). Each owner maps to its actions, registering `notes:read`, `notes:write`, and so on. API-key creation rejects any scope outside the registry except `<owner>:*` for a registered owner and `*`; without a registry only `*` is accepted. `createServer` throws `AUTHFN_CONFIG_INVALID` for a malformed registry. Check scopes on your routes with `requireScopes`; see [Plugins → API keys → Scopes](../plugins/api-keys#scopes).

### `apiKeyVerificationCache`

Boolean, `false` by default. With `true`, the server remembers keys that `verifyApiKey` allowed. While it remembers one as marked as used less than 60 seconds ago, a call with the same root key scope asks for the key and its owner (if it has one) at once and, if the key may still act and its stored last use is as recent, writes nothing. Any other call is a full check. All checks of a key, requests made with it included, mark it as used at most about once every 60 seconds, and a failure to mark it emits `authfn.api_key.last_used_failed` instead of failing the check. `lastUsedAt` can then be up to 60 seconds behind. Do not turn it on with read replicas or a query cache in front of the database, such as Cloudflare Hyperdrive's default one: a revocation can arrive late there. See [Plugins → API keys → Verification cache](../plugins/api-keys#verification-cache).

## `app.createServer(config)` — runtime

These options live on `AuthFnServerConfig`. The server wraps the incoming database with authfn's combined schema before any service uses it.

### `database`

Any database adapter that implements the `@superfunctions/db` `Adapter` contract:

- `@superfunctions/db/testing` / `@superfunctions/db/adapters/memory` — for tests.
- `@superfunctions/db/adapters/drizzle` — production Drizzle (Postgres, SQLite, D1, …).

See [adapters → database](../adapters/database).

### `pluginRuntime`

Runtime dependencies keyed by plugin name. Schema and policy options stay on the plugin factory; secrets, delivery, clocks, and encryption keys go here.

| Plugin | Typical `pluginRuntime` keys |
| --- | --- |
| `emailOtp` | `delivery` (required), `message`, `codeGenerator`, `now`, `challengeTtlSeconds`, `maxAttempts`, `maxFailedAttemptsPerEmail`, `maxChallengesPerEmail`, `emailAttemptWindowSeconds` |
| `password` | `otp` (password-reset delivery and challenge settings) |
| `socialOAuth` | `providers` (required), `fetcher`, `tokenHttpClient`, `now` |
| `twoFactor` | `issuer`, `encryptionKeyRef`, `encryptionKeyResolver`, TOTP window/digits/period, `authorizeEnrollment` |
| `apiKey` | `now` |
| `multiRegion` | Configure `regions`, `defaultRegionId`, `lookupStore`, and `routing` with `authFnMultiRegionEnvironment(...)`, then pass it as `environment`. |
| `nativeHandoff` | `now` |

`emailOtp` and `socialOAuth` declare required runtime config, so omitting those
entries fails type-checking. If an untyped caller bypasses that check, the
affected route rejects the request when it reads the missing runtime config.
Plugins can implement `validateConfig` when they need creation-time validation.

### `stores`

Optional KV / atomic KV stores used for caching, coordination, and rate limiting. See [concepts → regions](../core-concepts/regions) and [concepts → rate limiting](../core-concepts/rate-limiting).

### `rateLimit`

Optional request rate limiting for AuthFn HTTP routes. **Off by default**: AuthFn logs a warning at startup until it is enabled (an edge limiter does not silence it), and another one when it is enabled without `resolveClientIp` (every client then counts as the one IP `unknown`). See [concepts → rate limiting](../core-concepts/rate-limiting).

```ts
rateLimit: {
  enabled: true,
  mode: 'local',            // 'strict' | 'best-effort' | 'local'
  // Safe only when Cloudflare removes client-supplied copies of this header.
  resolveClientIp: (request) => request.headers.get('cf-connecting-ip') ?? undefined,
  policies: {
    password: { ipLimit: 10, windowSeconds: 60 },
  },
}
```

### `apiKeyAdmission`

Optional function that admits or refuses each request with a key that `verifyApiKey` or `POST /auth/api-keys/verify` found allowed, such as by a per-key rate limit or a quota. It gets `{ key, root }`, and an `operation` hash for a request with an operation key, never a secret, and returns `{ code: 'admitted' }`, with a `reservation` if it holds usage for the request, `{ code: 'rate_limited' }`, `{ code: 'usage_exceeded' }` or `{ code: 'operation_repeated', state }`. When it throws or its answer is still pending after 3 seconds, the check fails. Without it, every allowed key is admitted. AuthFn makes two such steps: `createApiKeyRateLimitAdmission` for a limit per key, and `createApiKeyQuotaAdmission({ billing, resource, subject?, units?, holdSeconds? })`, which reserves from the [BillFn quota](../plugins/api-keys#quota-from-billfn) of a key. `holdSeconds` is a whole number from 10 to 900, 60 by default. Usage counts when your server [commits the reservation](../plugins/api-keys#counting-the-usage); behind the gateway, [`createAuthFnGatewayKeyAdmission(config, { headers?, rootScope?, operationKeyHeader? })`](../recipes/canonical-gateway-multi-region#usage-of-a-quota) does that by the backend's status and reads the operation key from `Idempotency-Key`, or from the header that `operationKeyHeader` names, and passes that header on to the backend unchanged. The step's `readQuota` lets [`getApiKeyQuota` and the quota routes](../plugins/api-keys#reading-the-quota) read the limit, the usage and the refill time; copy it, with `settle`, to a step of your own that calls this one. See [Plugins → API keys → Admit each request](../plugins/api-keys#admit-each-request).

### `onApiKeyDecision`

Optional function that gets one event for each answer of `POST /auth/api-keys/verify`, in the shape of LogFn's key-decision event. `verifyApiKey` and `createAuthFnGatewayKeyAdmission` take it in their own `config`. It is called last and is not awaited, and its failure is ignored. `createServer` throws `AUTHFN_CONFIG_INVALID` when it is not a function. Off by default. See [Plugins → API keys → Reporting decisions to LogFn](../plugins/api-keys#reporting-decisions-to-logfn).

### `apiKeyRateLimit`

Optional bounds and defaults of the request limit that can be set per API key: `{ maxLimit, minWindowSeconds, default?, ownerDefault? }`. `createServer` throws `AUTHFN_CONFIG_INVALID` when it is malformed or `default` is outside the bounds. AuthFn stores and resolves the limits; the `apiKeyAdmission` step that `createApiKeyRateLimitAdmission` makes enforces them and reads what is left of them. Without `apiKeyRateLimit`, no key has a limit and none can be set. See [Plugins → API keys → Rate limit per key](../plugins/api-keys#rate-limit-per-key).

### `environment`

Per-request resolver for issuer, base URL, region, cookie overlays, and OAuth environment values. See [concepts → runtime](../core-concepts/runtime).

### `hooks`

See [concepts → hooks](../core-concepts/hooks).

### `observability`

See [concepts → observability](../core-concepts/observability).
