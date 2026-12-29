# authfn

`authfn` is the session and identity kernel for the Superfunctions ecosystem. It composes declared plugins, manages browser sessions, generates schema/OpenAPI output, and provides `@superfunctions/auth` provider integration without bundling every auth method into the root package.

## Install

```bash
npm install authfn @superfunctions/db@0.4.4
```

This quickstart uses the built-in routes and the database adapter version that this AuthFn release is built and tested with. Add `@authfn/password` for password sign-in or `@authfn/email-otp` for email codes when a published plugin version pins your installed version of `authfn`. Other optional plugins include `@authfn/social-oauth`, `@authfn/api-keys`, `@authfn/two-factor`, `@authfn/multi-region`, and `@authfn/native-handoff`. Add `@authfn/client` for browsers.

## Two-stage API

Declare a side-effect-free app, then inject an in-memory database to run it locally.

```ts
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { authfn } from 'authfn';

const authApp = authfn({
  namespace: 'authfn',
  plugins: []
});

const auth = authApp.createServer({
  database: memoryAdapter({ debug: false })
});
```

Mount `auth.router` with a `@superfunctions/http-*` adapter and use `auth.provider` anywhere an `@superfunctions/auth` provider is expected. `authApp.getSchema()` works without creating a server.

See the [AuthFn SDK reference](https://authfn.com/docs/sdk/core) and the [HTTP route reference](https://authfn.com/docs/api/authfn) for methods and paths under the default `/auth` base path. The routes available on your server depend on the plugins you enable.

## Mounting

`basePath` is the prefix AuthFn sees on the request passed to its router. It defaults to `/auth`. A root mount such as `app.use(toExpress(auth.router))` keeps the whole path, so the default serves `GET /auth/session`.

When Express mounts middleware under a prefix, it removes that prefix before calling the adapter. Declare the AuthFn app with `basePath: '/'` so `/api/auth/session` reaches its router as `/session`. Use `express.raw()` to pass JSON and form bodies through `req.body` as bytes for AuthFn to parse.

```ts
import express from 'express';
import { authfn } from 'authfn';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { toExpress } from '@superfunctions/http-express';

const app = express();
const auth = authfn({ namespace: 'authfn', plugins: [], basePath: '/' })
  .createServer({ database: memoryAdapter({ debug: false }) });
const authBody = express.raw({ type: ['application/json', 'application/x-www-form-urlencoded'] });
app.use('/api/auth', authBody, toExpress(auth.router));
```

Use the prefix-stripping pattern for apps that use the session and account routes directly. If you expose OpenAPI or OAuth endpoints that AuthFn generates from `basePath`, forward the full request path and set `basePath` to the public prefix. In Express, a root-mounted handler can forward only requests under `/api/auth` while preserving `req.url`. This Hono handler also forwards `/api/auth/session` with the full path.

```ts
import { Hono } from 'hono';
import { authfn } from 'authfn';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';

const app = new Hono();
const auth = authfn({ namespace: 'authfn', plugins: [], basePath: '/api/auth' })
  .createServer({ database: memoryAdapter({ debug: false }) });
app.all('/api/auth/*', (context) => auth.router.handler(context.req.raw));
```

An AuthFn gateway configured with resource routes requires an absolute, non-root `basePath` such as `/api/auth`. Preserve that prefix when passing requests to the gateway.

An unknown route returns `404 AUTHFN_NOT_FOUND`. A known route called with an unsupported method returns `405 AUTHFN_METHOD_NOT_ALLOWED` with the supported methods in `Allow`. Both responses use the AuthFn error envelope and have `retryable: false`.

## Password resets

A reset ends the account's sessions as its last step, after the new password is saved; if that step fails, the answer is a 500 error although the password is already changed, and resetting it once more also ends the sessions.

On a PostgreSQL database whose default isolation level was changed to `repeatable read`, a sign-in or a password change for the same account at the same moment can make the reset fail; `read committed` avoids it. When a reset fails this way, the old password still works, and the reset has to be repeated with a new code. This applies to the Prisma adapter in every version, and to the Kysely adapter of `@superfunctions/db` below 0.4.0.

PostgreSQL uses `read committed` unless you change it. To set it back:

```sql
ALTER DATABASE your_database SET default_transaction_isolation = 'read committed';
```

The setting applies to new connections. A setting on the database user overrides it, so check `SHOW default_transaction_isolation` on a new connection of your app.

## Release notes

Upgrade notes for releases that change behavior or need a migration; every release is listed on
[npm](https://www.npmjs.com/package/authfn?activeTab=versions).

### 0.9.0 security release

AuthFn applies a per-email OTP budget, clears credentials set up before the first proof of an unverified mailbox, and revokes existing sessions and pending two-factor sign-ins on password reset. Disabled users fail session authentication. Two-factor now limits failed TOTP attempts and enforces single-use recovery codes.

Before deployment:

1. Apply AuthFn schema v3. Check that the generated migration adds nullable integer `failedAttemptCount` and nullable timestamp `lockedUntil` to the two-factor enrollment table, with column names matching your schema. Check for the OTP index `idx_authfn_otp_challenges_email_created_at` on `(email, createdAt, id)`.
2. Upgrade the server and installed plugins together so their exact dependency pins resolve to `authfn@0.9.0`. Roll out `@authfn/client@0.4.0` and `@authfn/svelte@0.4.0` if you use them. A cookie-authenticated request to add a password or verify the signed-in user’s address needs the CSRF token. A bearer-only request authenticates with the session token. For address verification, use `requireAccountHolder` when the request must come from the user's live session.
3. Finish the server rollout before enrolling users in two-factor. Recovery codes generated by this release require the updated servers.

### 0.7.0 release

`AuthFnSession` is now the union `AuthFnUserSession | AuthFnApiKeySession`, and both variants are exported. Checking `session.type === 'api-key'` narrows `session.credential` to a required `AuthFnSessionCredential` (`{ type: 'api-key', id }`), and `session.type === 'session'` narrows it to `undefined`. Indexed access such as `AuthFnSession['methods']` keeps working. This is a type-only change: sessions are built and checked at runtime exactly as before.

Migration: TypeScript code that builds an `AuthFnSession` with `type: 'api-key'` (a custom authenticator, a test double) must now set `credential: { type: 'api-key', id: <keyId> }`, and code that builds `type: 'session'` must not set `credential`; either mistake is now a compile error. Code that narrowed with `session.credential!` or `session.credential?.id` after checking `session.type === 'api-key'` can drop the assertion.

A key whose owner was deleted or is disabled fails authentication (401) and no session is issued; that behavior is unchanged since 0.5.0, and only the documentation wording changed. The placement-context issuer keeps `actorType: 'api-key'` for a user-owned key in the derived and signed context, unlike the session, where the key acts as its owner; the signed context is a wire contract that regional verifiers check (see the placement-bound auth context recipe).

`@authfn/api-keys` 0.2.3, `@authfn/email-otp` 0.1.7, `@authfn/multi-region` 0.2.3, `@authfn/native-handoff` 0.1.7, `@authfn/oauth-provider` 0.3.5, `@authfn/password` 0.1.8, `@authfn/social-oauth` 0.1.7 and `@authfn/two-factor` 0.1.7 depend on `authfn` 0.7.0; upgrade them together so only one copy of `authfn` is installed.

### 0.6.2 release

A `429 AUTHFN_RATE_LIMITED` refusal now reports in `details.resetAt` the end of the fixed window that refused the request. Refused retries in the same window all report that same time, and a request at or after it is counted in a new window. Before, `resetAt` was the refusal time plus `windowSeconds`, so every refused retry reported a later reset. In `local` mode, counters now expire at the window boundary instead of `windowSeconds` after their first request. Rate-limit counters were already kept per route category (`otp-send`, `otp-verify`, `password`, …) and per fixed window in every mode; the counter keys are unchanged, so existing counters carry over after an upgrade.

When rate limiting is enabled (`rateLimit.enabled: true`), `rateLimit.policies.<category>.windowSeconds` must now be a whole number of seconds from 1 to 4,320,000,000,000. Creating the server with any other value (0, a negative number, a fraction such as 0.5 or 1.5, `NaN` or `Infinity`) throws `AuthFnConfigError` (`AUTHFN_CONFIG_INVALID`) naming the category. Before, such values were accepted, and a refusal could then report an invalid, early or already-passed reset time or fail with a 500 error instead of a 429, and stores that keep TTLs in whole seconds (such as Redis) could drop or refuse a counter with a sub-second window. With rate limiting disabled, policies are not checked.

`@authfn/api-keys` 0.2.2, `@authfn/email-otp` 0.1.6, `@authfn/multi-region` 0.2.2, `@authfn/native-handoff` 0.1.6, `@authfn/oauth-provider` 0.3.3, `@authfn/password` 0.1.7, `@authfn/social-oauth` 0.1.6 and `@authfn/two-factor` 0.1.6 depend on `authfn` 0.6.2; upgrade them together so only one copy of `authfn` is installed.

### 0.6.1 release (historical)

The email OTP attempt limit (`maxAttempts`, default 5) now holds when wrong codes for one challenge are submitted concurrently. Each verification reserves an attempt with a conditional write before it compares the code, so a challenge is compared at most `maxAttempts` times for wrong codes; before, parallel requests that read the same attempt count were all compared while the stored count rose by one. A request that cannot reserve an attempt gets `400 AUTHFN_OTP_INVALID`, except when it finds the challenge already consumed, which gives `409 AUTHFN_OTP_REPLAYED`. A correct code that is rejected without consuming the challenge (for example, sign-in for an email with no user) hands its attempt back only when no other request reserved an attempt or consumed the challenge in between and that write succeeds; otherwise the attempt stays counted. Before, such a code never counted. The write is acknowledged by the row `update` returns on adapters that support `RETURNING` (memory, and Drizzle or Kysely on SQLite, D1 and Postgres) and by the affected-row count of `updateMany` on the others (Prisma, and Drizzle on MySQL). On MySQL, OTP verification therefore needs Drizzle with `@superfunctions/db` 0.3.0 or newer: with 0.2.x (including the 0.2.0 pinned by `authfn` 0.6.1) the Drizzle MySQL adapter reports no affected-row count, and Kysely on MySQL reports no rows from `updateMany` in every version through 0.3.2, so verification is rejected with `400 AUTHFN_OTP_INVALID` there. OTP verification did not succeed on either of those before this release (correct codes came back as `AUTHFN_OTP_REPLAYED`). `POST /auth/otp/verify` and password reset completion get the fix through `@authfn/email-otp` 0.1.5 and `@authfn/password` 0.1.6. Those, `@authfn/api-keys` 0.2.1, `@authfn/multi-region` 0.2.1, `@authfn/oauth-provider` 0.3.2, and `@authfn/native-handoff`, `@authfn/social-oauth` and `@authfn/two-factor` 0.1.5 depend on `authfn` 0.6.1; upgrade them together so only one copy of `authfn` is installed.

### 0.6.0 release

Scopes are now enforced. Declare the scopes your app accepts as a registry on `authfn()`, then call `requireScopes` before protected work:

```ts
import { authfn, authFnPlugins, defineAuthFnScopes, requireScopes } from 'authfn';
import { authFnApiKeyPlugin } from '@authfn/api-keys';

const scopes = defineAuthFnScopes({ memotron: ['read', 'write'], pointron: ['read', 'write'] });
const authApp = authfn({ scopes, plugins: authFnPlugins(authFnApiKeyPlugin()) });
const auth = authApp.createServer({ database }); // database: your @superfunctions/db adapter

const session = await auth.provider.authenticate(request);
requireScopes(session, 'memotron:read', { registry: scopes }); // 401 without a session, 403 AUTHFN_INSUFFICIENT_SCOPE without the scope
```

- Every session carries `scopes: string[]`. Cookie and bearer user sessions get `['*']`; API-key sessions get the key's stored scopes that the registry can grant.
- A scope is `<owner>:<action>`. `<owner>:*` grants every action of that owner and `*` grants every registered scope.
- API-key creation (the `POST /auth/api-keys` route and `createApiKey`) rejects any scope outside the registry with `400 AUTHFN_VALIDATION_ERROR` and `details.unknownScopes`. Without a registry only `*` is accepted. Trusted code calling `createApiKey` directly passes the registry as `config.scopes`.
- `session.metadata.scopes` is deprecated; read `session.scopes`.

Migration: declare a registry before creating keys with scopes. Keys stored before 0.6.0 were never validated, so an API-key session keeps only the stored entries the current registry can grant: a registered scope, `<owner>:*` for a registered owner, or `*`. Any other stored entry (an unregistered scope or an unregistered owner's `<owner>:*`) grants nothing, and a key stored without scopes grants nothing. A legacy key that stored `*` still grants every registered scope, and a stored `<owner>:*` every action of that owner, so audit such keys and reissue them with narrower scopes. The deprecated `session.metadata.scopes` still lists every stored string but is never a grant. `@authfn/api-keys` 0.2.0, `@authfn/password` 0.1.5, and `@authfn/email-otp`, `@authfn/social-oauth`, `@authfn/two-factor` and `@authfn/native-handoff` 0.1.4, and `@authfn/multi-region` 0.2.0 depend on `authfn` 0.6.0. Upgrade them together: an older plugin pins an older `authfn`, installs a second copy, and issues sessions without `scopes` (and `@authfn/multi-region` 0.1.3 re-exports a placement-context issuer that signs every stored API-key scope).

### 0.5.0 release

A session authenticated by a user-owned API key now acts as the key's owner: `actorType` is `'user'`, `actorId` is the owner's user ID, and the new `credential` field is `{ type: 'api-key', id: <keyId> }`. A host that keys data by `actorId` reaches the owner's data with the key. `type` stays `'api-key'`.

- A key whose owner was deleted or is disabled (`metadata.disabled === true` on the user record) fails authentication (401) and no session is issued, through `auth.provider.authenticate` and through the placement-context issuer alike.
- An unowned service key keeps `actorType: 'api-key'` with the key ID as `actorId`, so routes that require a user reject it.
- `session.metadata.ownerUserId` is deprecated and stays for one more minor version; read `actorId`.
- AuthFn's own account routes and password linking still accept only interactive sessions (`type: 'session'`).

Migration: if your host detects API keys with `session.actorType === 'api-key'`, check `session.type === 'api-key'` (or `session.credential`) instead; owned keys no longer match the old check.

### 0.4.1 release

Concurrent sign-ups for the same email now return `409 AUTHFN_CONFLICT` to every request except the one that creates the user. Before, a request that passed the existence check but lost the insert to the unique index got a retryable `500 AUTHFN_INTERNAL_ERROR`. Password sign-up gets the fix through `@authfn/password` 0.1.3, which depends on `authfn` 0.4.1; `@authfn/password` and `@authfn/api-keys` 0.1.2 pin `authfn` 0.3.0. A storage conformance suite now runs password sign-in, sessions and API keys on better-sqlite3 and on a local Cloudflare D1 database in workerd; see [Self-hosting authfn on SQLite and D1](https://github.com/21nCo/superfunctions/blob/dev/authfn/docs/content/docs/recipes/self-hosting-sqlite-d1.md).

### 0.4.0 release

The core API key helper accepts `userId: null` to create an unowned key for a trusted service principal. Existing user-owned keys remain supported.

```ts
import { createApiKey } from 'authfn/core/api-keys';

const key = await createApiKey(
  { database, namespace: 'authfn', scopes: { skills: ['read'] } }, // 0.6.0+: pass the app's registry
  {
    userId: null,
    name: 'service-worker',
    scopes: ['skills:read'],
    metadata: { servicePrincipalId: 'service:worker' }
  }
);
```

Call this helper only from trusted server-side provisioning code. Cookie-session API key management remains user-owned; it does not list or revoke unowned service keys. Core-only publication does not update the existing `@authfn/*` packages' dependency pins.

## Documentation

- [Getting started](../docs/content/docs/getting-started.md) and [quickstarts](../docs/content/docs/quickstart)
- [Core concepts](../docs/content/docs/core-concepts), [plugins](../docs/content/docs/plugins) and
  [adapters](../docs/content/docs/adapters)
- [Frameworks](../docs/content/docs/frameworks), [recipes](../docs/content/docs/recipes) and
  [examples](../docs/content/docs/examples)
- [HTTP API](../docs/content/docs/api), [SDKs](../docs/content/docs/sdk) and [reference](../docs/content/docs/reference)

## Packages

`authfn` is the kernel; install the plugins and clients you use beside it, at versions that pin this `authfn`.

| Package | What it is |
| --- | --- |
| `authfn` | Session and identity kernel: plugin composition, sessions, schema and OpenAPI output, `@superfunctions/auth` provider |
| `@authfn/password` | Password sign-up and sign-in |
| `@authfn/email-otp` | Email one-time codes |
| `@authfn/social-oauth` | Social sign-in through OAuth providers |
| `@authfn/api-keys` | API keys |
| `@authfn/two-factor` | TOTP two-factor and recovery codes |
| `@authfn/multi-region` | Multi-region routing |
| `@authfn/native-handoff` | Handing a session to a native app |
| `@authfn/oauth-provider` | OAuth 2.1 authorization server |
| `@authfn/oidc-issuer` | OpenID Connect discovery, JWKS and ID tokens (not on npm yet) |
| `@authfn/schema-plugin` | Schema-only plugin helper |
| `@authfn/lookup-cloudflare-do`, `@authfn/lookup-dynamodb` | Lookup stores for multi-region routing |
| `@authfn/admin` | Admin routes and operations |
| `@authfn/client` | Typed browser client |
| `@authfn/svelte` | Svelte wrappers for the client |
