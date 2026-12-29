---
title: API keys plugin
description: User-owned and server-issued unowned API keys — hashed, scoped, revocable.
---

# API keys plugin

`authFnApiKeyPlugin` lets signed-in users issue user-owned API keys and use them as bearer tokens against your service. Trusted TypeScript server code can also issue unowned service keys with the exported `createApiKey` helper. Keys are:

- **User-owned or unowned** — cookie-session routes bind keys to the signed-in user's `userId`; trusted server code can explicitly pass `userId: null` to issue an unowned service key.
- **Hashed at rest** — the plaintext is shown once at creation. Only its hash (`secretHash`) and a short [display prefix](#schema) that cannot authenticate are stored.
- **Scoped** — keys carry `<owner>:<action>` scopes from the registry your app declares; `requireScopes` enforces them.
- **Named** — for a user's UI or a service ("CI", "personal laptop", "retrieval-worker").
- **Revocable** — cookie-session routes revoke the caller's user-owned keys; trusted server code can revoke unowned keys with `revokeApiKeyById`. Both set `revokedAt`.

```ts
import { authfn, authFnPlugins } from 'authfn';
import { authFnApiKeyPlugin } from '@authfn/api-keys';

const authApp = authfn({
  scopes: { repo: ['read', 'write'], account: ['read'] },
  plugins: authFnPlugins(authFnApiKeyPlugin({ secretPrefix: 'sk_live_' })),
});
```

## Configuration

| Option | Default | Notes |
| --- | --- | --- |
| `secretPrefix` | `'authfn_'` | Prefix for the issued secret string. Useful for vendor-specific keys (`sk_live_`, `prj_`). |
| `recentAuthenticationSeconds` | unset | When set, creating, updating, enabling or rotating a key, or setting its rate limit, needs a cookie session signed in within this many seconds; a session issued by a handoff from another session does not count. Otherwise the request fails with `AUTHFN_REAUTHENTICATION_REQUIRED` (403). |
| `defaultExpiresInSeconds` | unset | Expiry applied when the request omits `expiresAt`. |
| `maxExpiresInSeconds` | unset | Longest allowed lifetime; a later or missing `expiresAt` fails with `AUTHFN_VALIDATION_ERROR`. An update that sets `expiresAt` counts from the key's creation, a rotation from the rotation. |
| `now` | `() => new Date()` | Clock injection for tests. |

The scope registry is the `scopes` option on `authfn()` itself, not a plugin option; see [Scopes](#scopes).

## Routes

| Method | Path | Operation ID | Notes |
| --- | --- | --- | --- |
| `POST` | `/auth/api-keys` | `createApiKey` | Body: `{ name?, scopes?, expiresAt?, metadata? }`. Returns plaintext once. A scope outside the registry fails with HTTP 400 and stores nothing. |
| `POST` | `/auth/api-keys/root` | `issueRootApiKey` | Body: `{ rootScope, name?, metadata?, expiresAt? }`. Issues a [root key](#root-keys) for one of the caller's tenants. Returns plaintext once. |
| `POST` | `/auth/api-keys/verify` | `verifyApiKey` | For servers, with a root key instead of a session. Body: `{ secret, operationKey? }`. See [Verify a key from your server](#verify-a-key-from-your-server). |
| `POST` | `/auth/api-keys/usage/commit`, `/auth/api-keys/usage/cancel` | `commitApiKeyUsage`, `cancelApiKeyUsage` | For servers, with a root key. Body: `{ keyId, reservationId }`. [Counts reserved usage](#counting-the-usage), or gives it back. |
| `GET` | `/auth/api-keys` | `listApiKeys` | One page of the caller's keys as [safe metadata](#listing-and-reading-keys). Query: `limit` and `cursor`. |
| `GET` | `/auth/api-keys/:keyId` | `getApiKey` | One of the caller's keys, as `{ key }` with the same fields. |
| `PATCH` | `/auth/api-keys/:keyId` | `updateApiKey` | Body: any of `{ name, scopes, metadata, expiresAt }`. Returns `{ key }`. See [Changing, disabling and revoking keys](#changing-disabling-and-revoking-keys). |
| `POST` | `/auth/api-keys/:keyId/disable` | `disableApiKey` | Stops a key until it is enabled. Returns `{ key }`. |
| `POST` | `/auth/api-keys/:keyId/enable` | `enableApiKey` | Enables a disabled key. Returns `{ key }`. |
| `GET`, `PUT` | `/auth/api-keys/:keyId/rate-limit` | `getApiKeyRateLimit`, `setApiKeyRateLimit` | Reads or sets the [rate limit](#rate-limit-per-key) of one of the caller's keys. |
| `GET`, `PUT` | `/auth/api-keys/managed/:keyId/rate-limit` | `getManagedApiKeyRateLimit`, `setManagedApiKeyRateLimit` | The same for servers, with a root key instead of a session. |
| `GET` | `/auth/api-keys/:keyId/rate-limit/status`, `/auth/api-keys/managed/:keyId/rate-limit/status` | `getApiKeyRateLimitStatus`, `getManagedApiKeyRateLimitStatus` | Reads [what is left](#reading-what-is-left) of the limit, for the owner or with a root key. |
| `GET` | `/auth/api-keys/:keyId/quota`, `/auth/api-keys/managed/:keyId/quota` | `getApiKeyQuota`, `getManagedApiKeyQuota` | Reads the [BillFn quota](#reading-the-quota) of a key, for the owner or with a root key. |
| `POST` | `/auth/api-keys/:keyId/rotate` | `rotateApiKey` | Issues a key that replaces this one. Body: `{ expiresAt? }`. Returns the new plaintext once. See [Rotating a key](#rotating-a-key). |
| `DELETE` | `/auth/api-keys/:keyId` | `revokeApiKey` | Revokes a key, and retires a rotated one. |

## Schema

| Table | Purpose |
| --- | --- |
| `authfn_api_keys` | One row per key: `{ id, userId, externalIdentity, secretHash, displayPrefix, enabled, rateLimit, rateLimitWindowSeconds, name, scopes, metadata, expiresAt, revokedAt, lastUsedAt, createdAt, updatedAt }`. |

`externalIdentity`, `displayPrefix`, `enabled`, `rateLimit` and `rateLimitWindowSeconds` were added in AuthFn schema version 5 and are nullable. Add them before deploying the release that declares them; a key created earlier has no value in them, counts as enabled, has no rate limit of its own and keeps working. See the [changelog](../reference/changelog).

- `externalIdentity` names the customer, organization or tenant a key is for, in your application's own terms (at most 255 characters). Trusted server code sets it with `createApiKey(config, { userId, name, externalIdentity })`. Several keys may share one, and it is scoped to the key's owner: `listApiKeysForUser(config, userId, { externalIdentity })` returns only that owner's keys.
- `displayPrefix` is the secret prefix and the first six random characters, for telling keys apart in a list. It never authenticates.
- `enabled` set to `false` stops the key from authenticating without revoking it. A Python cell that shares the database refuses the key only when its database adapter returns this column, which the Python schema does not declare yet. If you are not sure that it does, revoke the key to stop it there too.
- `rateLimit` and `rateLimitWindowSeconds` are the key's own [rate limit](#rate-limit-per-key), always set or empty together. A row with only one of them, or with a value below 1, counts as a key without a setting. The Python kernel neither reads nor writes them, and its schema does not declare them.

A custom `schema` that already uses one of these column names for another field fails at startup with a duplicate column mapping error. Declare the new field with another `fieldName` to keep both. A field that your `schema` already declares under one of the new field names keeps your definition, so it must be nullable and of the same type.

## When a key was last used

`lastUsedAt` is the time of the last accepted check of the key: a request made with it, or a verification of it. A check that refuses the key does not change it.

- **How exact it is.** Every accepted check stores its time, unless a later one is already stored. With the [verification cache](#verification-cache) on, a check stores it only when the key was never used or the stored time is 60 seconds or more away from the server's clock, so it can be up to 60 seconds behind.
- **It never moves backward** when several TypeScript servers write, also when they finish out of order or their clocks differ a little. A time that a check reads 60 seconds or more ahead of the server's clock counts as wrong and is replaced. The Python kernel stores the time of every accepted check without comparing, so on a table that both write, this holds only for the TypeScript writes.
- **`updatedAt`** is written together with `lastUsedAt`, and also by changes of the key. Without the verification cache, a check that leaves `lastUsedAt` as it is, because a later time is stored, the key was just refused or its [hold](#the-reservation) has expired, can still write it. It can move backward between servers whose clocks differ.

## Authentication via API key

When a request carries `Authorization: Bearer <secret>`, the TypeScript `authfn` kernel (0.5.0 and later):

1. Looks up the key by `secretHash`; returns `null` if no key matches.
2. Throws `AUTHFN_API_KEY_REVOKED` if `revokedAt` is set.
3. Returns `null` if `enabled` is `false` or `expiresAt` is at or before the current time.
4. For a user-owned key, loads the owner; returns `null` if the owner was deleted or is disabled (`metadata.disabled === true` on the user record). Such a key fails authentication (401) and no session is issued, and the key is not marked as used. Session cookies and bearer session tokens of a disabled user are refused the same way while the flag is set (including for placement contexts). The session records are kept, so clearing the flag restores bearer tokens; a browser whose cookies were cleared by a `GET /session` in the meantime signs in again.
5. Updates [`lastUsedAt`](#when-a-key-was-last-used).
6. Synthesizes an `AuthFnSession` with `type: 'api-key'`, `methods: ['api-key']`, `scopes` set to the key's stored scopes that the registry can grant (`[]` when it has none), and `credential: { type: 'api-key', id: <keyId> }`.

In the TypeScript `authfn` package (0.5.0 and later), a user-owned key acts as its owner: the session carries `actorType: 'user'` and `actorId` set to the owner's user ID, so data you key by `actorId` is the owner's data. An unowned service key keeps `actorType: 'api-key'` with the key ID as `actorId`. AuthFn looks up the key and loads its owner only in the configured `namespace`; with an adapter that isolates namespaces, a key or owner from another tenant fails authentication (401) and no session is issued.

`session.metadata.ownerUserId` still carries the owner's user ID for one more minor version. It is deprecated; read `session.actorId` instead.

> **Python SDK:** the Python `authfn` package (0.2.0 and later) applies the same actor, `credential` and owner rules: an owned key acts as its owner, and a key whose owner was deleted or disabled fails authentication. It has no scope registry or `require_scopes` yet. See [SDKs → Python](../sdk/python#api-key-sessions).

The synthesized session is what `auth.provider.authenticate(request)` returns. To tell a key apart from an interactive sign-in, branch on `session.type` (or `session.credential`), not on `session.actorType`. In TypeScript (`authfn` 0.7.0 and later), `AuthFnSession` is the union `AuthFnUserSession | AuthFnApiKeySession`: checking `session.type === 'api-key'` narrows `session.credential` to a required `{ type: 'api-key', id }`, and `session.type === 'session'` narrows it to `undefined`. A custom authenticator that returns `type: 'api-key'` without `credential` no longer compiles. To authorize a request, call `requireScopes` (below) on any session rather than branching on its type.

## Listing and reading keys

Lists and key detail return safe metadata: `id`, `userId`, `name`, `externalIdentity`, `role`, `rootScope`, `displayPrefix`, `enabled`, `status`, `replacesKeyId`, `replacedByKeyId`, `scopes`, `metadata`, `expiresAt`, `revokedAt`, `lastUsedAt`, `createdAt` and `updatedAt`. They never contain the secret or its hash; the secret is in the response that creates the key only. `status` is the key's own state: `revoked`, `expired`, `disabled` or `active`, the first that applies. `replacesKeyId` and `replacedByKeyId` link the two keys of a [rotation](#rotating-a-key) and are `null` otherwise. `role` is `customer` or `root`, and `rootScope` is what a [root key](#root-keys) covers (`null` for a customer key).

`GET /auth/api-keys` returns `{ keys, nextCursor }`, oldest key first. A page holds at most 100 keys: that is the default, and a higher `limit` is lowered to it. Pass `nextCursor` back as `cursor` for the next page; it is `null` on the last one. A key that belongs to someone else gets the same `AUTHFN_NOT_FOUND` as a key that does not exist.

The Python kernel has no paging, `status`, rotation links or key detail route yet: its list route returns every key of the caller as `{ keys }`.

Trusted server code uses the same reads with an explicit scope:

```ts
import { getApiKey, listApiKeys } from 'authfn/core/api-keys';

// One owner's keys, optionally for one external identity.
const page = await listApiKeys(config, { userId }, { externalIdentity: 'org_acme', limit: 20 });

// Every key of the namespace, unowned service keys included. AuthFn does not
// decide who is an operator: authorize the caller first.
const all = await listApiKeys(config, { operator: true }, { cursor });
const key = await getApiKey(config, { operator: true }, keyId);
```

An operator scope can name one owner with `userId`, or only unowned keys with `userId: null`. Reading the whole namespace has no index for the order, so its cost grows with the table. `listApiKeysForUser` still returns all of one owner's keys in one unbounded array; do not answer a request with it.

## Issued plaintext shape

```ts
const created = await client.createApiKey({ name: 'CI', scopes: ['repo:read'] });
console.log(created.secret);   // shown once: "sk_live_<random>"
```

The plaintext follows `<secretPrefix><base64url(random)>`. Display it once, then redirect to a "you can't see this again" UI.

## Scopes

A scope is `<owner>:<action>`: the owner is an app or API (`repo`, `account`) and the action is what it allows (`read`, `write`). Declare every scope your app accepts as a registry on `authfn()`; each owner maps to its actions:

```ts
import { authfn, authFnPlugins, defineAuthFnScopes } from 'authfn';
import { authFnApiKeyPlugin } from '@authfn/api-keys';

const scopes = defineAuthFnScopes({
  repo: ['read', 'write'],
  account: ['read'],
});

const authApp = authfn({ scopes, plugins: authFnPlugins(authFnApiKeyPlugin()) });
```

Owners and actions are 1–64 characters of `a-z`, `0-9`, `_`, `.` or `-`, starting with a letter or digit. `createServer` throws `AUTHFN_CONFIG_INVALID` for a malformed registry.

A key may be granted:

| Scope | Grants |
| --- | --- |
| `repo:read` | Exactly that registered scope. |
| `repo:*` | Every action of the registered owner `repo`. |
| `*` | Every registered scope. |

Creating a key with any other scope, through the route or the `createApiKey` helper, fails with `AUTHFN_VALIDATION_ERROR` (HTTP 400) and `details.unknownScopes`; nothing is stored. Without a registry only `*` is accepted. A key created without scopes grants nothing.

Every session carries `scopes: string[]`. Interactive cookie and bearer sessions carry `['*']`, so a signed-in user passes every check; an API-key session carries its key's stored scopes that the registry can grant. `requireScopes(session, needed)` is the shared check: it throws `AUTHFN_UNAUTHENTICATED` (401) when there is no session and `AUTHFN_INSUFFICIENT_SCOPE` (403, with `details.missingScopes`) unless the session grants every needed scope. `hasScopes` returns the same answer as a boolean. Both read only `session.scopes`; `session.metadata` is never a grant. Needed scopes must be concrete `<owner>:<action>` pairs; pass `{ registry: scopes }` to also check that each one is registered (and to type-check them against the registry). Either mistake is a host bug and throws a `TypeError`.

Keys created before `authfn` 0.6.0 were never validated. When such a key authenticates, its session keeps only the stored entries the current registry can grant: a registered scope, `<owner>:*` for a registered owner, or `*`. Any other stored entry, such as an unregistered scope or `<owner>:*` for an unregistered owner, grants nothing, and a key with no stored scopes grants nothing. A legacy key that stored `*` still grants every registered scope, and a stored `<owner>:*` grants every action of that owner, so audit such keys and reissue them with narrower scopes. The deprecated `session.metadata.scopes` still lists every stored string but is never a grant.

Return HTTP 401 for a missing or invalid credential and HTTP 403 for a missing scope. In this example, `auth` is your AuthFn server and `handleAuthorizedRequest` is your application's protected handler; it only runs after the scope check passes.

```ts
import { AuthFnError, requireScopes, type AuthFnSession } from 'authfn';

async function handleRepositoryRequest(request: Request): Promise<Response> {
  let session: AuthFnSession | null;
  try {
    session = await auth.provider.authenticate(request);
    requireScopes(session, 'repo:read');
  } catch (error) {
    if (error instanceof AuthFnError && (error.status === 401 || error.status === 403)) {
      const body = { error: error.status === 401 ? 'unauthorized' : 'forbidden' };
      return Response.json(body, { status: error.status });
    }
    throw error;
  }
  return handleAuthorizedRequest(request, session);
}
```

Missing, invalid, expired, or revoked credentials receive HTTP 401; a session without `repo:read` receives HTTP 403. The catch maps only AuthFn's 401 and 403 errors; unexpected failures propagate to your host's error handler, and protected work stays outside the catch. Inside AuthFn's own router you can let `requireScopes` throw: AuthFn's error handler maps `AUTHFN_INSUFFICIENT_SCOPE` to HTTP 403.

## Unowned service keys

Trusted server code can issue an unowned key with the exported `createApiKey` helper. Pass `userId: null` explicitly, along with your server's database adapter and namespace:

```ts
import { createApiKey, revokeApiKeyById } from 'authfn/core/api-keys';

// `scopes` is the same registry you pass to authfn().
const config = { database, namespace: 'authfn', scopes };
const serviceKey = await createApiKey(config, {
  userId: null,
  name: 'retrieval-worker',
  scopes: ['repo:read'],
  metadata: { servicePrincipalId: 'service:retrieval-worker' },
  expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
});

// Before distributing serviceKey.secret, persist serviceKey.keyId in your
// application's authorized service-key inventory and audit the issuance.

// After checking your application's service-principal management policy:
await revokeApiKeyById(config, serviceKey.keyId);
// Update your inventory and audit the successful revocation.
```

These keys persist a null owner, use the same hashed-secret, expiry, and revocation behavior, and authenticate as `actorType: 'api-key'` with the key ID as their actor ID. Host routes that require `actorType: 'user'` reject them. Authentication exposes the stored scopes the registry can grant in `session.scopes` (every stored string is still mirrored, deprecated, in `session.metadata.scopes`) and leaves `session.metadata.ownerUserId` undefined. Your application must authorize service-principal issuance and use, and must call `requireScopes` on its routes; the helper does not create a user identity.

Unowned keys authenticate through the normal `auth.provider.authenticate` path only. The opt-in [placement-context issuer](../recipes/placement-bound-auth-context) (`createAuthFnPlacementContextIssuer`) binds each API-key grant to its owning user's placement, so it rejects an unowned key with `AUTHFN_UNAUTHENTICATED`. Use a user-owned key when a service must derive placement-bound context. The issuer applies the same owner check as `auth.provider.authenticate`: a key whose owner was deleted or is disabled fails with `AUTHFN_UNAUTHENTICATED` before any consumer runs or assertion is signed.

AuthFn's own account routes (`GET /auth/session`, `GET`/`DELETE /auth/account`), password linking during sign-up, and the operator console accept only interactive sessions (`type: 'session'`), so a user-owned key cannot manage its owner's account even though it acts as that user.

The cookie-session routes above remain user-owned: creation always uses the signed-in user's ID, and user listing and revocation exclude unowned keys. Manage unowned keys through trusted server code after applying your application's authorization policy.

### Service-key inventory and audit ownership

Keep a durable, access-controlled inventory mapping each `keyId` to its service principal, name, scopes, expiry, and revocation state. Record the ID before distributing the secret: `revokeApiKeyById` requires that ID, and the user listing route cannot discover unowned keys. Use bounded expiries, as in the example, to limit the lifetime of keys whose management records are lost.

Inventory persistence, secret delivery, and recovery are application-owned. The helpers do not make inventory or audit writes atomic with issuance. If inventory persistence fails, do not distribute the secret; use the still-known key ID to attempt revocation and reconcile any cleanup failure through your application's operational tooling.

Direct `createApiKey`, `issueRootApiKey`, `rotateApiKey`, `updateApiKey`, `setApiKeyEnabled` and `revokeApiKeyById` calls do **not** emit the HTTP route events listed below. Audit successful service-key issuance and revocation in your application, recording the authorized management actor, service principal, key ID, timestamp, and relevant scopes. Exclude the plaintext secret and secret hash from inventory and audit logs.

## Changing, disabling and revoking keys

| Action | Route | Trusted server code |
| --- | --- | --- |
| Change `name`, `scopes`, `metadata` or `expiresAt` | `PATCH /auth/api-keys/:keyId` | `updateApiKey(config, scope, keyId, changes)` |
| Disable | `POST /auth/api-keys/:keyId/disable` | `setApiKeyEnabled(config, scope, keyId, false)` |
| Enable | `POST /auth/api-keys/:keyId/enable` | `setApiKeyEnabled(config, scope, keyId, true)` |
| Revoke | `DELETE /auth/api-keys/:keyId` | `revokeApiKeyById(config, keyId, { userId })` |

The routes need a cookie session and its CSRF token, and reach only the caller's own keys. `scope` is the one `listApiKeys` and `getApiKey` take: `{ userId }` for an owner, or `{ operator: true }` once your application has authorized an operator. `revokeApiKeyById` takes it as the option `scope`, instead of `userId`; without either it has an operator's reach.

- **Missing and foreign keys look the same.** Every action answers `AUTHFN_NOT_FOUND` (404) for a key that does not exist and for one that belongs to someone else.
- **The change holds from the next check.** Once a disable or revoke call returns, the next authentication with the key fails. AuthFn does not cache keys. A signed placement context issued earlier stays valid until it expires (at most five minutes).
- **Disabling needs the `enabled` column.** If the ORM model lacks it, disabling and enabling fail with `AUTHFN_CONFIG_INVALID` instead of reporting a change that was not stored. If only the table lacks it, the database refuses the change, and with an adapter that reads the model's columns by name (Drizzle, Prisma) every read of a key fails, authentication included. Apply the migration before you deploy the new model.
- **Revocation is final.** Changing, disabling or enabling a revoked key fails with `AUTHFN_CONFLICT` (409). Revoking it again succeeds and keeps the first `revokedAt`.
- **Concurrent changes are kept.** Each update writes only the fields it was given: changes of different fields all last, and the last write of one field wins. `scopes` and `metadata` are replaced as a whole.
- **The secret, owner and `externalIdentity` are fixed.** An update that names any other field fails with `AUTHFN_VALIDATION_ERROR`. `expiresAt: null` removes the expiry.
- **Placement cells.** On a cell with [credential placement](#multi-region-credential-placement), an update cannot move a user-owned key's expiry later, because its index entry keeps the expiry the key was issued with. A later one fails with `AUTHFN_CONFLICT`. Each update compares with the expiry it read, so of two overlapping updates the last write wins, even when it is the later of the two.

```ts
await client.revokeApiKey({ keyId });
```

After revocation, `auth.provider.authenticate(request)` rejects with `AUTHFN_API_KEY_REVOKED`. AuthFn's HTTP error handler maps that error to HTTP 401; application-owned endpoints should return HTTP 401 as shown above. Unknown or expired keys instead authenticate to `null`.

## Rate limit per key

Each customer key can have its own request limit: at most `limit` requests in `windowSeconds`. AuthFn stores the setting and works out which limit is in force. **It counts requests only when you add the [step that enforces it](#enforcing-it).**

Set the bounds and defaults when you create the server:

```ts
const auth = authApp.createServer({
  database,
  apiKeyRateLimit: {
    maxLimit: 1000,        // no key gets more requests than this
    minWindowSeconds: 60,  // or a shorter window than this
    default: { limit: 100, windowSeconds: 60 },
    ownerDefault: async ({ userId }) =>
      (await planOf(userId)) === 'pro' ? { limit: 500, windowSeconds: 60 } : null
  }
});
```

The first of these that exists applies, as a whole:

1. The key's own setting.
2. `ownerDefault`, for the user who owns the key. An unowned key has no owner default, also when it has an `externalIdentity`.
3. `default`.
4. The bounds themselves: `maxLimit` requests in `minWindowSeconds`.

- **The bounds always hold.** The result is lowered to `maxLimit` and its window raised to `minWindowSeconds`, so bounds that you tighten later apply to every key at once, without a change of its row. `createServer` refuses a `default` outside the bounds with `AUTHFN_CONFIG_INVALID`.
- **A failing `ownerDefault` never removes the limit.** When it throws or returns anything but a limit or null, `default` applies, or the bounds without one. AuthFn does not report that, so log failures in the function. It is called, and waited for, each time the limit of an owned key without its own setting is read.
- **Without `apiKeyRateLimit`** no key has a limit in force, and setting one fails with `AUTHFN_CONFIG_INVALID`.

### Reading and changing it

Both routes answer `{ override, effective }`: the key's own setting as stored, or null, and the limit in force.

```bash
# The key's owner, signed in; PUT also needs the CSRF token and, where configured, a recent sign-in.
GET /auth/api-keys/key_1/rate-limit
PUT /auth/api-keys/key_1/rate-limit          {"limit": 200, "windowSeconds": 60}

# An operator's server, with a root key in the Authorization header.
PUT /auth/api-keys/managed/key_1/rate-limit  {"limit": 20, "windowSeconds": 60}
PUT /auth/api-keys/managed/key_1/rate-limit  null
```

`null` removes the key's own setting. If `express.json()` runs before AuthFn, it refuses that body unless you pass `{ strict: false }`; see [Express](../frameworks/express). Trusted server code calls `getApiKeyRateLimit(config, scope, keyId)` and `setApiKeyRateLimit(config, scope, keyId, setting)` from `authfn/core/api-keys`, with an owner or operator scope, or with what `authenticateRootApiKey` returned.

- **Who may.** The key's owner, and the holder of a [root key](#root-keys) that covers the key. For a root key, a key outside its scope and any root key, itself included, look like a missing key (`AUTHFN_NOT_FOUND`, 404).
- **Both change the same setting.** The last write wins, so an owner can raise a limit that an operator lowered, up to the bounds. Only the bounds hold against the owner.
- **A setting outside the bounds is refused**, never adjusted: `AUTHFN_VALIDATION_ERROR` (400), and nothing is stored. So are fractions, one of the two fields alone, and other fields. `windowSeconds` is at most 2,147,483,647.
- **A root key has no rate limit**, and the limit of a revoked key cannot be changed (`AUTHFN_CONFLICT`).
- **[Rotation](#rotating-a-key) carries the setting over.** From then on, the two keys' settings change separately.
- **Every change emits `authfn.api_key.rate_limit_updated`** with the key's ID, who made it (the owner, the root key, or `operator` for trusted server code), and the new and the previous setting. When two changes overlap, both can name the same previous one.

### Enforcing it

`createApiKeyRateLimitAdmission` makes an [admission step](#admit-each-request) that counts every request of a key and refuses the ones above its limit with `rate_limited`. It counts in a store that you pass. `createSqlAtomicKVStore` is one, in `@superfunctions/db` 0.4.0 and later; AuthFn's install command names 0.3.4, which does not have it. Install the newer one beside it under another name:

```bash
npm install sf-atomic-store@npm:@superfunctions/db@^0.4.0
```

```ts
import { createApiKeyRateLimitAdmission } from 'authfn/core/api-key-limit-admission';
import { createSqlAtomicKVStore } from 'sf-atomic-store/adapters/sql-kv';

const apiKeyRateLimit = { maxLimit: 1000, minWindowSeconds: 60, default: { limit: 100, windowSeconds: 60 } };
const atomicStore = createSqlAtomicKVStore({ dialect: 'postgres', query }); // query runs one statement with your driver

const auth = authApp.createServer({
  database,
  apiKeyRateLimit,
  apiKeyAdmission: createApiKeyRateLimitAdmission({ database, apiKeyRateLimit }, { atomicStore })
});
```

Create the store's table first, with `SQL_ATOMIC_KV_DDL` from the same module. Create the step once, with the server's `database` and `apiKeyRateLimit`, and its `namespace` if you set one.

- **Several servers need one shared `atomicStore`.** The counts are in the store, so servers that share it cannot pass a limit together, as long as their clocks agree: one that runs ahead can end a window early. With a store in the memory of each server, every server admits the full limit.
- **You pass the store, not a limiter.** The step makes its own limiter from `@superfunctions/middleware`, always in strict mode, so a missing or failing store can never admit a request.
- **Each key has its own count**, whichever root key asks and whichever of your APIs it is for. Keys of different owners, external identities or AuthFn namespaces never share one. Installations that share a store need different namespaces.
- **A new key starts a new count**, also one from [rotation](#rotating-a-key). An owner who creates keys gets a full limit with each, so limit the number of keys, or count per owner in a step of your own, if that matters.
- **A changed limit applies to the next request.** The step reads the limit for each request it is asked about, and the count goes on, also in a window that you make longer: a lowered limit can refuse at once, and a raised one admits again at once. Refused requests are not counted. A request that is already being checked while you change the limit can still be decided, and start a new window, under the old one.
- **A window starts with a key's first counted request** and ends `windowSeconds` later; the next request starts a new one. The store keeps one small entry per key, without an expiry.
- **It fails closed.** When the limit cannot be read or the store fails, or an answer takes longer than 3 seconds, the check fails with `AUTHFN_INTERNAL_ERROR`. The same happens now and then when several servers get a burst of requests for one key at the same moment and one of them cannot store its count in 16 attempts. Retry such an answer. A check that took too long is not counted, unless its write was already on the way or a step of your own ran before this one and used part of the 3 seconds. The step is not created, with `AUTHFN_CONFIG_INVALID`, without `apiKeyRateLimit` or without an `atomicStore` that has `compareAndSet`.
- **What it costs.** Each request reads the key once more, calls `ownerDefault` for an owned key without its own setting, reads the count from the store and, unless it refuses a cost above 1, writes it back. The [verification cache](#verification-cache) does not change that.

A request takes 1 from the limit. To charge some keys more, choose the cost on your server:

```ts
createApiKeyRateLimitAdmission({ database, apiKeyRateLimit }, {
  atomicStore,
  cost: ({ key }) => (key.externalIdentity === 'org_batch' ? 5 : 1)
});
```

`cost` gets what the admission step gets, and nothing the client sent. It returns a whole number from 1 to 1,000,000; anything else fails the check. A cost above 1 needs a store with `incrIfAtMost`: `createSqlAtomicKVStore` has it from `@superfunctions/db` 0.5.0 on, and with an older one every such check fails. One above the limit itself is always refused.

To combine it with a check of your own, call both. The first refusal wins, and what the first step counted stays counted:

```ts
const rateLimit = createApiKeyRateLimitAdmission({ database, apiKeyRateLimit }, { atomicStore });

apiKeyAdmission: Object.assign(
  async (check: Parameters<ApiKeyAdmission>[0]) => { // the type is in authfn/core/api-keys
    const limited = await rateLimit(check);
    return limited.code === 'admitted' ? checkQuota(check) : limited;
  },
  { readStatus: rateLimit.readStatus } // for the status of a key's limit
)
```

For a limiter of your own, `getEffectiveApiKeyRateLimit(config, check)` from `authfn/core/api-keys` returns the limit in force, or null when `config` has no `apiKeyRateLimit`. Only a `rate_limited` answer of `verifyApiKey` contains the limit.

### Telling the client when to retry

A `rate_limited` answer of `verifyApiKey` and `POST /auth/api-keys/verify` says how long the key has to wait:

```json
{
  "code": "rate_limited",
  "key": { "keyId": "key_1", "userId": "user_1", "externalIdentity": null, "expiresAt": null },
  "retryAfterSeconds": 42,
  "rateLimit": { "limit": 100, "windowSeconds": 60, "remaining": 0, "resetAt": "2026-12-01T00:01:00.000Z" }
}
```

The route still answers 200 without a `Retry-After` header, because your server's own request succeeded and only the key it asked about has to wait. Pass the seconds on in your own answer:

```ts
if (answer.data.code === 'rate_limited') {
  const { retryAfterSeconds } = answer.data;
  return new Response('Too many requests', {
    status: 429,
    headers: retryAfterSeconds === undefined ? {} : { 'retry-after': String(retryAfterSeconds) }
  });
}
```

- **`retryAfterSeconds`** is a whole number of at least 1, and not above the `windowSeconds` that comes with it. It is left out when waiting does not help, because the request costs more than the whole limit.
- **`rateLimit`** is the limit in force, with what is left of it and when the window ends. `remaining` can be above 0 when the request costs more than 1.
- **Both can be missing**, so treat them as optional: a step of your own may not return them.

### Reading what is left

The status of a key's limit comes from the same counts that the step keeps. Reading it counts nothing and starts no window.

```bash
# The key's owner, signed in.
GET /auth/api-keys/key_1/rate-limit/status

# An operator's server, with a root key in the Authorization header.
GET /auth/api-keys/managed/key_1/rate-limit/status
```

Both answer with `{ rateLimit: { limit, windowSeconds, remaining, resetAt } }` as `data`. `resetAt` is null when no window is running: the key was not used yet, or its last window ended. Trusted server code calls `getApiKeyRateLimitStatus(config, scope, keyId)` from `authfn/core/api-keys`, which returns the inner object. The `config` needs the server's `apiKeyRateLimit` and `apiKeyAdmission`.

- **Who may** is the same as for [reading the limit](#reading-and-changing-it), with the same refusals.
- **`remaining` counts units.** A request with a [cost](#enforcing-it) above it is refused. It is 0, not less, after you lower a limit below what was used.
- **It is a snapshot.** Requests made at the same moment can use up what it reports, so let the verification decide.
- **Without `apiKeyRateLimit`** the routes answer with `{ rateLimit: null }` as `data`, and the function returns null: no key has a limit.
- **It needs the step.** With `apiKeyRateLimit` but no `apiKeyAdmission` that has `readStatus`, it fails with `AUTHFN_CONFIG_INVALID`. The step that `createApiKeyRateLimitAdmission` makes has it; a step of your own that calls that one needs a copy, as shown [above](#enforcing-it).
- **It never guesses.** When the stored limit or the count cannot be read, or that takes longer than 3 seconds, it fails with `AUTHFN_INTERNAL_ERROR`. A failing `ownerDefault` and an incomplete setting in the key's row count as not set, so the [next limit in the order](#rate-limit-per-key) applies. The time starts after AuthFn has found the key and checked who asks.

## Quota from BillFn

A quota is what the plan of a key's owner allows, across all of the owner's keys. [BillFn](https://github.com/21nCo/superfunctions/tree/dev/billfn) holds the plan, the limit and the usage. `createApiKeyQuotaAdmission` makes an [admission step](#admit-each-request) that reserves units of that quota for each request and refuses the request when there is no room.

**Usage is counted when your server says that the work is done.** AuthFn reserves the units and does not know how the work ended, so [settle each reservation](#counting-the-usage) and read [what is counted](#what-is-counted) before you rely on it.

```ts
import { createApiKeyQuotaAdmission } from 'authfn/core/api-key-quota-admission';

const quota = createApiKeyQuotaAdmission({
  billing: billfn, // what createBillFn of @billfn/core returned; it needs reserveUsage, commitUsage, releaseUsage and getUsageQuota
  resource: 'api_requests' // the name in the plan's limits
});

const auth = authApp.createServer({ database, apiKeyAdmission: quota });
```

AuthFn does not install BillFn. You pass the object, and this step calls only its `reserveUsage`, `commitUsage` and `releaseUsage`, and `getUsageQuota` when somebody [reads the quota](#reading-the-quota). It needs a BillFn version whose `reserveUsage` answers with `state` and `repeated` (0.9.3 has none of these methods), with its database and ORM mappings at BillFn's schema version 10; without one of the methods, `createApiKeyQuotaAdmission` fails with `AUTHFN_CONFIG_INVALID`.

- **`resource`** is the limit that requests with a key use: a name, or a function of the key that returns one. When the function returns null, the key has no quota and BillFn is not asked.
- **`subject`** says who pays: a function of the key that returns a BillFn subject. By default it is the key's owner, `{ principalId: key.userId }`, also for a key with an `externalIdentity`. It returns a plain object with at least one of `actorId`, `principalId`, `tenantId` and `organizationId`, and `actorType` (`user`, `api-key` or `service`) if your BillFn account resolver uses it. Null, any other field, or a value that is blank, undefined or of another type fails the check; the owner never pays instead. Do not use `externalIdentity` as the tenant ID by itself: it is unique for its owner only, so two owners can have the same one and would share a BillFn account. Look the tenant up by both, as below.
- **`units`** is what a request takes: a function that gets a copy of the `{ key, root }` that the admission step gets, and returns a whole number from 1 to 2,147,483,647. Anything else fails the check. Without it a request takes 1.
- **`holdSeconds`** is how long the units of an admitted request are held: a whole number from 10 to 900, and 60 without it. Make it longer than your slowest work: work that ends after the hold cannot be counted. Units of work that nobody settles stay held that long.
- **No other option.** A name that AuthFn does not know, such as a misspelled `subjects`, is refused with `AUTHFN_CONFIG_INVALID`, also one that a class instance has or inherits; private `#` fields are fine.
- **None of them sees the request.** Each gets its own copy of the stored key (`keyId`, `userId`, `externalIdentity`, `expiresAt`), so nothing in a request can choose the account or the limit. A signed-in user can set the `expiresAt` of their own keys, so do not choose the payer or the limit by it. AuthFn installations that share one BillFn need a `subject` that keeps their users apart. BillFn finds the account by the ID you give. Account IDs that its database compares as equal are still different accounts, so a key whose payer has such a look-alike of an existing ID gets no reservation, and its check fails with `AUTHFN_INTERNAL_ERROR`. Depending on the collation, that can be IDs that differ only in case, accents or trailing spaces. Do not use such IDs. The user IDs that AuthFn makes are safe.
- **Each value is read once.** AuthFn reads the options when the step is made and each answer of your functions once, so a later change of them has no effect. A function of yours that reads other values, such as variables around it, sees them as they are at each check. AuthFn uses what it read: it cannot know what an object that answers differently from one read to the next (a changing getter, a proxy) would have said later.

```ts
createApiKeyQuotaAdmission({
  billing: billfn,
  resource: 'api_requests',
  subject: async ({ userId, externalIdentity }) => {
    const tenantId = await findBillingTenant(userId, externalIdentity); // your own records
    return tenantId ? { tenantId } : null;
  }
});
```

| BillFn's answer to `reserveUsage` | The step |
| --- | --- |
| A new hold | admits, with the [reservation](#the-reservation) |
| `denied`: no room left, no billing account, no active entitlement, or a plan without this limit. BillFn does not say which. | refuses with `usage_exceeded` |
| The hold, or the counted usage, of an earlier request with the same [operation key](#retrying-an-operation) | refuses with `operation_repeated` |
| An error, a malformed answer, a hold that has ended already, or no answer within 3 seconds | fails the check with `AUTHFN_INTERNAL_ERROR` |

A key that needs a quota but has no subject fails the check too: without a `subject` function, that is a key without an owner. So does a `resource` that neither the account's entitlement nor any plan lists; an entitlement that BillFn stored can still have a limit that was removed from the plans. AuthFn does not try a failed reservation again. Without the step nothing changes and BillFn is not asked.

Each check that reaches the step makes one BillFn call for a key that has a `resource` and a `subject`, with or without the [verification cache](#verification-cache). AuthFn keeps no copy of the answer, so [a month end or a changed entitlement](#when-the-month-ends-or-the-plan-changes) counts from the next check on.

To use it with the [rate limit step](#enforcing-it), combine them as shown there, with `quota(check)` in place of `checkQuota(check)` and `{ readStatus: rateLimit.readStatus, settle: quota.settle, readQuota: quota.readQuota }` as the last argument. Without `settle` nothing can be counted, and without `readQuota` nobody can [read the quota](#reading-the-quota) of a key. The rate limit comes first, so nothing is reserved for a request that it refuses.

### The reservation

For a key with a quota, an `allowed` answer of `verifyApiKey` and `POST /auth/api-keys/verify` then has a `reservation: { id, expiresAt }`; a key whose `resource` is null has none.

The `id` is a handle that AuthFn makes for this key: up to 256 characters, encrypted, different for each check. It is not BillFn's ID, so BillFn's own `commitUsage` and `releaseUsage` do not know it. It opens only together with the key it was made for, and only the two functions and routes under [Counting the usage](#counting-the-usage) settle it.

- **`expiresAt`** is `holdSeconds` after AuthFn asked, as `toISOString()` writes it. It is a time of AuthFn's clock and not later than BillFn's own expiry when both use one clock. Settle before it.
- **Only an `allowed` answer has one.** When the key expires while the step runs, or a full check finds its owner disabled after the step, the answer has no reservation, and the units stay held until the hold expires. A check from the [verification cache](#verification-cache) sees a disabled owner only on the next call. The units also stay held when the reservation is granted after the check failed for its time. When the hold has expired before the answer is ready, a check that would be `allowed` fails with `AUTHFN_INTERNAL_ERROR`; `lastUsedAt` stays as it was when the hold had expired before AuthFn started to mark the key as used. When the hold expires while a slow sink takes the `authfn.api_key.verified` event, the check fails in the same way although the event said `allowed`.
- **Each check has its own.** Two checks never share a reservation, and the verification cache keeps none.
- **One per check.** A step of your own that combines steps passes on what the one that reserved returned; if two of them reserve, let it throw, because AuthFn takes one reservation and fails the check for a list.
- **Pass the quota step's answer on unchanged.** A step of your own that calls the quota step still sees BillFn's ID in its answer; AuthFn makes the handle afterwards. Return the answer or its `reservation` object, or a spread of it. A reservation that you build anew from `id` and `expiresAt`, or send through JSON, counts as your own: BillFn's ID then goes out as it is, and AuthFn cannot settle it. Do not log that ID or give it out: with it and any key that has the same payer and resource, the hold can be settled.

### Counting the usage

Commit the reservation when the work has succeeded, and cancel it when the work was refused or has failed:

```ts
import { cancelApiKeyUsage, commitApiKeyUsage } from 'authfn/core/api-keys';

const held = { keyId: result.key.keyId, reservationId: result.reservation.id };
try {
  await doTheWork();
} catch (error) {
  await cancelApiKeyUsage(config, root, held);
  throw error;
}
const { code } = await commitApiKeyUsage(config, root, held);
if (code !== 'committed') reportUncounted(held, code); // the work took longer than the hold, for example
```

An `allowed` key without a quota has no `reservation`, so skip both calls for it. `config` and `root` are those of [`verifyApiKey`](#verifying-a-key-with-a-root-key). A server that verifies over HTTP sends the same two IDs with its root key to `POST /auth/api-keys/usage/commit` or `/auth/api-keys/usage/cancel`. Both answer 200 with one of these as `data`:

| `code` | After | Meaning |
| --- | --- | --- |
| `committed` | commit | The units are counted, once, however often you commit. |
| `expired` | commit | The hold ended before. The usage is not counted and can no longer be with this reservation. |
| `cancelled` | commit | The reservation was cancelled before. The usage is not counted. |
| `ended` | cancel | The reservation holds nothing any more. Usage that was committed before stays counted. |
| `not_found` | both | This key has no such reservation. |

- **A failed call can be repeated.** When BillFn fails, answers something else or does not answer within 3 seconds, the call throws the retryable `AUTHFN_INTERNAL_ERROR`. BillFn is not asked any more after that error, but a call that was already on its way can still have counted the units. Repeat the same call: it never counts twice. If you do not, and they were not counted, the hold expires and the usage is lost.
- **A key settles only its own reservations.** A handle of another key, also one of the same payer, a changed or malformed one, BillFn's own ID, a key outside the root key's scope and a root key all get the same `not_found`, and BillFn is not asked. Otherwise AuthFn finds the payer and the resource of the key again and gives them to BillFn with its ID, so a key without a quota, or with another payer or resource by now, gets `not_found` too.
- **Only reservations of the quota step.** One that a step of your own made keeps the ID you gave it. Settle it yourself; here it is `not_found`.
- **The key may be disabled, revoked or expired by then.** Its work was admitted. A key that was deleted, moved to another owner or `externalIdentity`, or given another payer or resource is `not_found`, and the hold expires.
- **After a [rotation](#rotating-a-key)** the reservation still belongs to the old key: settle it with the old key's ID, which works as long as that key is stored, also when it is revoked. With the new key's ID it is `not_found`.
- **A step of your own** that calls the quota step needs its `settle` too: `Object.assign(yourStep, { settle: quota.settle })`. Without it both functions fail with `AUTHFN_CONFIG_INVALID` for a reservation of the quota step. A `settle` of your own that calls `quota.settle` passes on all four arguments. The last one is the `deadline`, a time of `performance.now()` at which the caller is told that the call failed; from then on `quota.settle` does not ask BillFn, however late your function calls it, and without a deadline it fails.
- **Over HTTP the [built-in limiter](../core-concepts/rate-limiting) counts these calls too**, when it is on: in the `account` category per client IP, together with verifications. A commit that is refused with 429 counts nothing, so repeat it before the hold ends. Give that category room for two calls per request, or call the functions instead.

### Retrying an operation

A client that got no answer sends its request again. Give `verifyApiKey` the client's name for the operation, and it is not charged twice:

```ts
const result = await verifyApiKey(config, root, presentedSecret, {
  operationKey: request.headers.get('idempotency-key') ?? undefined // the header you choose
});
```

Over HTTP it is the field `operationKey` next to `secret`. It has 1 to 256 visible ASCII characters without spaces; anything else fails with `AUTHFN_VALIDATION_ERROR` (400).

| The last request with this key and operation key | This request |
| --- | --- |
| None, or one that was cancelled, expired or refused with `usage_exceeded` | is a new attempt: `allowed`, or `usage_exceeded` without room |
| Still holds its units | is refused: `operation_repeated` with `state: 'active'` |
| Was committed | is refused: `operation_repeated` with `state: 'committed'` |

- **A repeat is never `allowed`**, because the same operation key would then give a client any number of requests for one charge. It gets no reservation, so it cannot end that of the first request. To give the client its result again, store the result yourself under the ID of the key together with the operation key: clients with different keys can choose the same operation key. Where the same key can have another owner, `externalIdentity`, payer or resource, as with two services that each have a quota step for their own resource, add those too.
- **The state is about the units, not the work.** `active` can also mean that the first request failed after its units were held; the operation can be tried again when the hold has expired. An attempt after an expired hold can follow work that was done but not committed.
- **It names an operation of one key.** Another key, also the one that [replaces it](#rotating-a-key), owner, `externalIdentity`, payer or resource makes it another operation.
- **It chooses nothing else.** Your `resource`, `subject` and `units` functions do not get it, and an admission step gets only a hash of it. When `units` returns another number for a repeat of an operation that is held or counted, the check fails with `AUTHFN_INTERNAL_ERROR`.
- **Without an operation key** every request is an operation of its own. For a key without a quota it changes nothing.
- **On Cloudflare D1 with `@superfunctions/db` 0.2**, BillFn can on a busy account report a hold as found to the request that made it. With an operation key that request is refused as `active`, and a retry is admitted after the hold time.

### What is counted

Usage counts when it is committed, in the month of the commit for a limit that refills. What this does not do:

- **Usage that nobody commits is not counted.** Its hold ends after `holdSeconds` and the units are free again. If your server never commits, a limit of 100 a month means at most 100 units held at the same moment, not 100 a month.
- **Behind the gateway the backend's status decides.** The gateway's key admission [counts the usage](../recipes/canonical-gateway-multi-region#usage-of-a-quota) of a request that is answered with 2xx or 3xx, or whose client left while the gateway waited for the backend, and gives back that of any other. Work that a backend did although it timed out is not counted.
- **Every new attempt that BillFn grants or refuses can add a reservation row there**, and nothing removes these rows yet. A repeat of an operation that is held or counted adds none.
- **A payer that BillFn does not know gets a billing account** with the first check, although that check is refused.
- **Many checks at the same moment on one account can fail.** BillFn takes one account's reservations, commits and cancellations one after the other, and one reservation costs 16 to 18 database calls. A check that waits longer than 3 seconds, or loses 50 races, gets `AUTHFN_INTERNAL_ERROR`. Nothing is wrongly allowed, but a late grant holds its units until the hold expires.

This is what checks started at once on one account with room for all of them gave:

| Delay of each database call | 10 at once | 20 at once | 30 at once |
| --- | --- | --- | --- |
| 1 ms | all allowed | all allowed | all allowed, the last after 0.6 s |
| 2 ms | all allowed | all allowed | all allowed, the last after 1.0 s |
| 5 ms | all allowed | all allowed | all allowed, the last after 2.5 s |
| 10 ms | all allowed, the last after 1.6 s | 18 allowed, 2 failed | 18 allowed, 12 failed |

The delay was artificial, on a database in memory with one run each; no networked database was measured. Without a delay, 50 at once were all allowed, and of 60 at once 10 failed.

### When the month ends or the plan changes

BillFn decides every period and every limit when it is asked. AuthFn calculates no date and remembers no limit, no period and no "this key has no quota" from one check to the next, also not with the [verification cache](#verification-cache).

- **A limit that refills each month** counts from 0 again from the first moment of the new month, in UTC and by BillFn's clock. Nothing has to run for it.
- **A request that is still held when the month ends** takes room in the new month until it is settled. Committed, it counts in the new month. When its hold expires, it counts in neither.
- **A changed entitlement** (another plan, a new or a revoked grant) counts from the first check after BillFn stored it. A check that runs at that moment can still get the old answer. How soon a change at a payment provider is stored is up to BillFn and its webhooks. A change of the plans in your catalog reaches an entitlement that BillFn stored for a paid plan when BillFn recomputes it (`recomputeEntitlements`).
- **A request that was admitted before the change** keeps its hold and can still be committed, also when the account has no quota any more. Usage can then be above a limit that was lowered.

### Reading the quota

The owner of a key and a server with a root key can read where the key stands with its quota:

```bash
# The key's owner, signed in.
GET /auth/api-keys/key_1/quota

# An operator's server, with a root key in the Authorization header.
GET /auth/api-keys/managed/key_1/quota
```

Both answer with `{ quota }` as `data`. For a key that has a `resource` they ask BillFn at that moment. Trusted server code calls `getApiKeyQuota(config, scope, keyId)` from `authfn/core/api-keys`, which returns the inner object:

| `quota` | Meaning |
| --- | --- |
| `{ state: 'limited', limit, used, reserved, remaining, refillsAt? }` | The key has a limit. |
| `{ state: 'unlimited', used, reserved, refillsAt? }` | The plan sets no limit; BillFn still counts. |
| `{ state: 'not_entitled' }` | The key needs a quota and there is none to use: no billing account, no active entitlement, or a plan without this limit. Its requests are refused. A resource that BillFn finds in no plan and no entitlement is an error instead. |
| `{ state: 'not_configured' }` | Your `resource` function returned null: the key has no quota, and none of its requests is refused for one. |

- **`used`** is what was counted in the current period, or in total for a limit that never refills. **`reserved`** is held by requests that are not settled yet. **`remaining`** is how many whole units BillFn would still grant: what is left of `limit` after both, and never below 0. Whatever the limit, BillFn refuses a request that, when it is checked, would take usage and holds together above 2,147,483,647 units, so `remaining` counts up to there.
- **`refillsAt`** is the end of BillFn's current period, as `toISOString()` writes it. It is left out when the limit never refills, and when BillFn does not know the time.
- **The numbers are those of the payer, over all of its keys.** By default the owner of a key pays, so a root key for one tenant of that owner sees what all tenants of the owner used together. If they may not see that, give each tenant its own [`subject`](#quota-from-billfn). In the same way, when your `subject` lets a team pay, everybody who owns a key of the team sees the team's numbers. The answer never names the payer, its account or the resource.
- **Who may** is the same as for [reading the rate limit](#reading-and-changing-it): the owner, an operator, and a root key that covers the key. For everybody else the key looks like one that does not exist (`AUTHFN_NOT_FOUND`), and BillFn is not asked. A customer key cannot read its own quota. A disabled, expired or revoked key can still be read; the quota does not say whether the key works.
- **It is a snapshot.** Requests made at the same moment can use up what it reports, so let the verification decide.
- **Reading counts, reserves and extends nothing**, makes no billing account, and does not mark the key as used. A root key that asks is marked as used itself. BillFn can finish an interrupted write or release expired holds while it reads, as it does before every reservation.
- **It never guesses.** When BillFn fails, answers something malformed or does not answer within 3 seconds, it fails with `AUTHFN_INTERNAL_ERROR`. It also does for a key that has a `resource` but no subject. The answer is only as good as what your server settles: [usage that nobody commits](#what-is-counted) is not in it.
- **It needs the step.** Without an `apiKeyAdmission` that has `readQuota` it fails with `AUTHFN_CONFIG_INVALID`. A step of your own that calls the quota step needs a copy: `Object.assign(yourStep, { settle: quota.settle, readQuota: quota.readQuota })`.
- **Nothing else in AuthFn is a quota.** The `remaining` of a [rate limit](#reading-what-is-left) is about that limit only, and a `remaining` or `refill` that you put into a key's `metadata` yourself means nothing to AuthFn and is not kept up to date.

#### Without a stored key

Trusted server code that has a verified key, but no `apiKeyAdmission` of the quota step, can ask with `resolveApiKeyQuota({ billing, resource, subject }, key)` from `authfn/core/api-key-quota-admission`. It checks no access. It finds the payer and the limit as the step does, calls BillFn's `getUsageQuota` once, or not at all for a key whose `resource` is null, and reserves nothing. BillFn can finish an interrupted write or release expired holds while it reads. It returns one of these, and throws when the quota is unknown. It sets no time limit of its own:

- `{ state: 'quota', quota }`, with `billingAccountId`, `resource`, `limit` (below 0: unlimited), `used`, `reserved`, `refill` and `period`. It is a reading, not a promise: other requests can use the room meanwhile.
- `{ state: 'not_entitled', subject, resource }`, when BillFn answers `null`: no billing account, no active entitlement, or a plan without this limit.
- `{ state: 'not_configured' }`, when `resource` returned null.

`period` is null for a limit that never refills; `used` is then the running total, and after a plan drops its refill rule it goes on from the last count that BillFn stored. Otherwise the limit refills at `period.end`, which is null when BillFn does not know that moment. AuthFn checks the form and range of each value, not whether it is true: it does not compare a period with the calendar or the clock, for one. An object of your own in place of BillFn must return what BillFn would.

## Rotating a key

Rotation has two steps, so that a client can move to the new secret without an outage:

```ts
import { revokeApiKeyById, rotateApiKey } from 'authfn/core/api-keys';

// 1. Issue the replacement. Both keys work from here on.
const next = await rotateApiKey(config, { userId }, keyId);
// next.keyId, next.secret: shown once, as for a created key.

// 2. When every client uses the new secret, retire the old key.
await revokeApiKeyById(config, keyId, { userId });
```

Signed-in users do the same with `POST /auth/api-keys/:keyId/rotate`, which returns `{ keyId, secret, secretReturnedOnce, replacesKeyId }`, and then `DELETE /auth/api-keys/:keyId`.

- **What the new key gets.** Its own ID, secret and display prefix, and the old key's owner, name, scopes, metadata, `externalIdentity`, [rate limit](#rate-limit-per-key) and expiry. Pass `expiresAt` for another expiry, or `null` for none. With `maxExpiresInSeconds` (for `rotateApiKey`, an option of the call), the expiry may be at most that long after the rotation, also when it is the old key's; otherwise the request fails with `AUTHFN_VALIDATION_ERROR` and needs an `expiresAt`. Any other change of the old key that is stored while it is being rotated may miss the new key.
- **Scopes must still be registered.** If the old key holds a scope that the registry no longer has, rotation fails with `AUTHFN_VALIDATION_ERROR`. Update the key's scopes first.
- **Nothing retires the old key for you.** It keeps working, unchanged, until you revoke it. Retiring is revoking: the next authentication fails, it cannot be undone, and repeating it keeps the first `revokedAt`.
- **Only an active key can be rotated.** A revoked, disabled or expired key fails with `AUTHFN_CONFLICT` (409, with its `status` in `details`). Enable a disabled key first; create a new key instead of an expired or revoked one. If the old key is revoked, disabled or expires while it is being rotated, the call fails and its replacement is revoked too; the old key then counts as replaced, so create a new key if you still need one.
- **A key is replaced once.** Rotating it again fails with `AUTHFN_CONFLICT`, and of several concurrent rotations exactly one issues a key. The new key can be rotated in turn, before or after the old one is retired. So if the response with a new secret is lost, find the new key as the old one's `replacedByKeyId`, rotate that key, and revoke it. If the new key was already revoked, create a new key instead.
- **The IDs show the link.** The replacement of `key_1` is `key_1_rot2`, and the next one `key_1_rot3`. The link therefore needs no schema change and outlives revocation. Read it from `replacesKeyId` and `replacedByKeyId` rather than from the ID, and do not give keys that you import such an ID.
- **Placement cells.** On a cell with [credential placement](#multi-region-credential-placement), the new user-owned key is indexed before it is returned, and revoking the old key retires the old entry.

The routes emit `authfn.api_key.rotated` and, for the old key, `authfn.api_key.revoked`. The Python kernel has no rotation route. It accepts a rotated key like any other and refuses the old one once it is revoked.

## Root keys

A root key is a separate credential for a server that checks other people's keys, such as an API gateway. It is bound to one scope when it is issued, for good:

| `rootScope` | Covers | Who can issue it |
| --- | --- | --- |
| `{ type: 'tenant', userId, externalIdentity }` | One tenant: the keys that one owner issued for one `externalIdentity` (`userId: null` for unowned service keys) | That owner, or an operator |
| `{ type: 'installation' }` | The whole installation: every key of the AuthFn `namespace` | An operator of the whole namespace |

A root key can do four things with the keys it covers: a server [verifies them](#verify-a-key-from-your-server) with it over HTTP, [counts or gives back](#counting-the-usage) the usage that a verification reserved, reads their [quota](#reading-the-quota), and reads and sets their [rate limit](#rate-limit-per-key), within the host's bounds. Trusted server code can [call the functions](#verifying-a-key-with-a-root-key) instead.

```ts
import { authenticateRootApiKey, issueRootApiKey } from 'authfn/core/api-keys';

const root = await issueRootApiKey(config, { userId }, {
  name: 'gateway',
  rootScope: { type: 'tenant', userId, externalIdentity: 'org_acme' }
});
// root.keyId, root.secret: shown once, as for a created key.

const principal = await authenticateRootApiKey(config, root.secret);
// { type: 'root-key', keyId, rootScope, expiresAt }, or null.
```

A signed-in user does the same for their own tenants with `POST /auth/api-keys/root` and `{ "name": "gateway", "rootScope": { "type": "tenant", "externalIdentity": "org_acme" } }`. No route issues an installation key; trusted server code does, with `{ operator: true }`.

- **It is never a customer key, and no customer key is one.** `auth.provider.authenticate`, `authenticateApiKey` and the placement-context issuer, in TypeScript and in Python, refuse a root key like an unknown one. `authenticateRootApiKey` refuses every customer key. The role is part of the stored hash, which nothing changes, so a key cannot be turned into the other kind.
- **It manages nothing but rate limits and reserved usage.** Only `POST /auth/api-keys/verify`, `POST /auth/api-keys/usage/commit` and `/cancel`, and the routes under `/auth/api-keys/managed/:keyId/` (`rate-limit`, `rate-limit/status` and `quota`) take one. Every other key route needs a signed-in user's cookie session, so a root key cannot list, create, disable, rotate or revoke any key, change its name, scopes, metadata or expiry, or change anything about itself or another root key. Whoever steals a root key can set the limits of the keys it covers, up to the bounds, and read their quotas.
- **Its scope is fixed.** An update can change its name, metadata and expiry. Any other field, `scopes` included, fails with `AUTHFN_VALIDATION_ERROR`: a root key has no scopes.
- **Another scope looks like a missing key.** Issuing for another owner's tenant, or for the installation without an operator of the whole namespace, fails with `AUTHFN_NOT_FOUND` (404). An operator limited to one owner, or to unowned keys, does not reach installation keys either.
- **Rotation and revocation are the ones above.** [Rotating](#rotating-a-key) a root key gives a root key of the same scope, and revoking it makes its next check fail with `AUTHFN_API_KEY_REVOKED`. A disabled or expired root key, or one whose owner was deleted or disabled, gives `null`.
- **The secret starts with `<secretPrefix>_root_`**, so that people can tell it apart. The same expiry limits and recent sign-in apply as for creating a key.
- **It is not routed.** A root key is not in the [credential placement](#multi-region-credential-placement) index, so the canonical gateway does not route it.

Root keys need no schema change. Upgrade every TypeScript server that shares the table before you issue one. An older one refuses it as a credential, but lists it as an ordinary key, and its credential placement backfill stops at the row. The Python kernel refuses a root key too, lists it without its role, and cannot issue, authenticate or rotate one.

### Verify a key from your server

Send the root key in the `Authorization` header (`Bearer` or `Api-Key`) and the key you were given in the body:

```ts
const response = await fetch('https://account.example.com/auth/api-keys/verify', {
  method: 'POST',
  headers: {
    authorization: `Bearer ${process.env.AUTHFN_ROOT_KEY}`, // such as ak_root_example-root-key
    'content-type': 'application/json'
  },
  body: JSON.stringify({ secret: presentedKey }) // such as ak_example-customer-key
});
const answer = await response.json();
if (!answer.ok) throw new Error(answer.error.code); // The call failed; nothing was verified.
if (answer.data.code === 'allowed') {
  // answer.data.key: { keyId, userId, externalIdentity, expiresAt }
  // answer.data.scopes: what the key grants
}
```

Every verification answers 200, with the [result of `verifyApiKey`](#verifying-a-key-with-a-root-key) as `data`. Serve the request only when `code` is `allowed`; the other codes also come with status 200.

- **Only a root key gets an answer.** A session cookie, a session token, a customer key, no credential, and a revoked, disabled or expired root key all get the same `AUTHFN_UNAUTHENTICATED` (401). Cookies are not read, so the call needs no CSRF token.
- **A key of another tenant or installation is `invalid`**, like a key that does not exist. `POST /auth/api-keys` cannot set an `externalIdentity`, so a key created there belongs to no tenant and is `invalid` for a tenant root key; an installation root key covers it.
- **A body with anything but `secret` and an optional [`operationKey`](#retrying-an-operation)**, both text, fails with `AUTHFN_VALIDATION_ERROR` (400). Never put either key in a URL.
- **Do not cache the answer.** It is sent with `Cache-Control: no-store`, because a key can be revoked at any time.
- **Keep the root key on the server.** The browser client has no method for this route.
- **Rate limits.** When the [built-in limiter](../core-concepts/rate-limiting) is on, the route counts under the `account` category, per client IP.
- **On a cell in gateway mode** the request must come through the gateway, like for every key route, and the credential placement index does not know root keys. Unless your own identity resolver routes them, call `verifyApiKey` in the cell's server code instead. A server without gateway mode serves the route directly.
- **The answer has no timing headers.** AuthFn leaves out the `Server-Timing` header and the `x-authfn-*` call counts and durations that observability adds to its other routes.

### Verifying a key with a root key

`verifyApiKey` checks a key that somebody presented to the holder of a root key. Give it what `authenticateRootApiKey` returned for that holder, with the same `config`:

```ts
import { authenticateRootApiKey, verifyApiKey } from 'authfn/core/api-keys';

const root = await authenticateRootApiKey(config, rootSecret);
if (!root) throw new Error('Not a root key');

const result = await verifyApiKey(config, root, presentedSecret);
if (result.code === 'allowed') {
  // result.key: { keyId, userId, externalIdentity, expiresAt }
  // result.scopes: what the key grants, for requireScopes
}
```

| `code` | Meaning | Also returned |
| --- | --- | --- |
| `allowed` | The key authenticates now. | `key`, `scopes`; also [`reservation`](#the-reservation), when your admission step reserved usage |
| `revoked` | The key was revoked. | `key` |
| `expired` | The key's expiry has passed. | `key` |
| `disabled` | The key is disabled, or its owner was deleted or is disabled. | `key` |
| `rate_limited`, `usage_exceeded` | The key may act, but your [admission step](#admit-each-request) refused this request. Only with `apiKeyAdmission`. | `key`; for `rate_limited` also [`retryAfterSeconds` and `rateLimit`](#telling-the-client-when-to-retry), when known |
| `operation_repeated` | An earlier request with the same [operation key](#retrying-an-operation) still holds its units or was counted. | `key`, and `state`: `active` or `committed` |
| `invalid` | No key in the root key's scope. | nothing |

- **The codes are stable**, and the first that applies in the order revoked, expired, disabled is returned. The admission step is asked only when none of them applies.
- **A key outside the root key's scope is `invalid`**, exactly like a value that is no key: another tenant's key, a root key, a mistyped secret. Such a key is not changed either. A tenant root key covers the keys with its `userId` and its `externalIdentity`, so a key without an `externalIdentity` is verified only by an installation root key.
- **The checks are those of `authenticateApiKey`.** An allowed key is marked as used (`lastUsedAt`), and a key that is disabled or revoked during the call is refused when the change is stored before AuthFn reads the key a second time. The [verification cache](#verification-cache) changes both points.
- **`scopes` can hold `*` and `<owner>:*`.** Check them with `requireScopes(result, 'repo:read')`. A refused key has none.
- **The result never contains** the secret, its hash, the display prefix, the name or the metadata. A database failure throws `AUTHFN_INTERNAL_ERROR` with a fixed message.

Each completed call emits `authfn.api_key.verified` with the code as its `outcome`, the root key's ID and, unless the code is `invalid`, the key's ID. Pass `requestId` in the options to link the event to a request. The Python kernel has no such function.

#### Admit each request

A rate limit or a quota decides per request, so it cannot be part of the key's stored state. Give `createServer` an `apiKeyAdmission` function and it is asked about every key that `verifyApiKey` or `POST /auth/api-keys/verify` finds allowed. For limits per key, use the [step that AuthFn makes](#enforcing-it); another one [reserves from the BillFn quota](#quota-from-billfn) of a key. A function of your own looks like this:

```ts
const auth = authApp.createServer({
  database,
  apiKeyAdmission: async ({ key, root }) => {
    // key: { keyId, userId, externalIdentity, expiresAt }; root: { keyId, rootScope } of the caller
    const { allowed } = await limiter.take(key.keyId); // your own limiter
    return { code: allowed ? 'admitted' : 'rate_limited' };
  }
});
```

A request with an [operation key](#retrying-an-operation) also has an `operation`: a hash that is the same for the same key and operation key. Return `{ code }` with `admitted`, `rate_limited`, `usage_exceeded` or `operation_repeated`; the last one needs a `state` of `active` or `committed`. A refusal becomes the `code` of the answer, with the `key` and without scopes. With `rate_limited` you can also return [`retryAfterSeconds` and `rateLimit`](#telling-the-client-when-to-retry), with `resetAt` as `toISOString()` writes it. A malformed one is left out, and so is a `retryAfterSeconds` longer than the window. With `admitted` you can also return a `reservation: { id, expiresAt }` for usage that you hold for the request, a plain object with both fields of its own and no `then`: an `id` of 1 to 256 characters that is not blank, and a time as `toISOString()` writes it. It is passed on as it is in an `allowed` answer; a malformed or expired one fails the check. AuthFn does not [settle](#counting-the-usage) it.

- **It runs on every allowed check, once**, also on one that the [verification cache](#verification-cache) answers. It is not called for a key that is `invalid`, `disabled`, `expired` or `revoked` when AuthFn reads it.
- **It runs before the key is marked as used.** A request that the step refuses changes nothing on the key, `lastUsedAt` included. The key's expiry is checked again after the step, so a key that expires while it runs is `expired`. When the step admits the request, a full check answers `invalid` when the key was given another owner meanwhile, and, when the step returned a reservation or is AuthFn's [quota step](#the-reservation), also another `externalIdentity`. `lastUsedAt` stays as it was when that change was stored before AuthFn marked the key as used and the database compares the two values as different; some collations ignore case, accents or trailing spaces.
- **It fails closed.** When the step throws, returns anything else or its promise is still pending after 3 seconds, the check throws the retryable `AUTHFN_INTERNAL_ERROR` (HTTP 500) with a fixed message. The step's own error text is dropped. AuthFn cannot interrupt a step that blocks the process, but refuses its answer after 3 seconds all the same. It does not stop one that is still running: its late answer is ignored, but what it counted stays counted.
- **A count can be spent without an `allowed` answer**: when the key is revoked, disabled or expires while the step runs, or when marking it as used fails without the [verification cache](#verification-cache).
- **Keep it fast.** Every check waits for it. When the step admits the request, a full check still sees a change of the key or its owner stored during that time: it reads the owner, if there is one, once more, then the key. A refused request gets the step's code, or `expired` when the key expired meanwhile. A check from the cache sees it only on the next call.
- **It covers nothing else.** Requests that authenticate with the key itself (`authenticateApiKey`, the auth provider) and the root key's own check do not call it. When you call `verifyApiKey` with a `config` of your own, set `apiKeyAdmission` there; without it every allowed key is admitted.

#### Reporting decisions to LogFn

Give `createServer` an `onApiKeyDecision` function and it gets one event for each answer of `POST /auth/api-keys/verify`. `verifyApiKey` with a `config` of your own and the [gateway's key check](../recipes/canonical-gateway-multi-region#api-keys-and-rate-limits) do not read the server's options: set `onApiKeyDecision` in the config of each, `createAuthFnGatewayKeyAdmission({ ...keys, apiKeyAdmission, onApiKeyDecision })` for the gateway. The event has the shape of LogFn's [key-decision event](https://github.com/21nCo/superfunctions/blob/dev/logfn/typescript/README.md#key-decision-events), version 1, so AuthFn needs no dependency on LogFn. Send it through a LogFn logger:

```ts
import { createKeyDecisionEvent, createLogger } from '@logfn/core';

// sinks and countRefusedEvent are yours.
const logger = createLogger({ name: 'api-keys', level: 'info', sinks });

const auth = authApp.createServer({
  database,
  apiKeyAdmission,
  onApiKeyDecision(event) {
    try {
      const checked = createKeyDecisionEvent(event); // throws on an event that LogFn does not accept
      logger[checked.decision === 'deny' ? 'warn' : 'info'](checked.eventType, { keyDecision: checked });
    } catch {
      countRefusedEvent();
    }
  }
});
```

| Answer | `stage` | `decision` | `category` |
| --- | --- | --- | --- |
| `invalid`, `disabled`, `expired`, `revoked` | `verify` | `deny` | `invalid_key`, `disabled_key`, `expired_key`, `revoked_key` |
| `rate_limited` | `request_limit` | `deny` | `rate_limited` |
| `usage_exceeded` | `quota` | `deny` | `quota_exceeded` |
| `operation_repeated` | `quota` | `deny` | `operation_repeated` |
| `allowed` | the last one known to have passed | `allow` | `allowed` |

- **The stage of an `allowed` answer** is `quota` when the [quota step](#quota-from-billfn) admitted the request, with a reservation or because the key has no quota, or when a step of your own returned a reservation. It is `request_limit` when the answer came from the [rate limit step](#enforcing-it), and `verify` without a step or with another one of your own. A step that calls AuthFn's steps must return their answer, or a spread of it.
- **One event for each answer**, for the final one and not for every stage on the way, also when the [verification cache](#verification-cache) is on. A retry is a check of its own and has its own event. A check that throws gave no answer and has no event; that includes a failed [admission step](#admit-each-request), and a request that the gateway refuses because its check took too long or because it has no well-formed key. Reading limits and quotas, counting usage, a request made with the key itself and the root key's own check have none either.
- **What it holds.** Beside the table's fields: the version and type, the time, the key's ID unless the answer is `invalid`, and a hash of the request's ID. An unknown key and one outside the root key's scope look the same. AuthFn adds no secret, hash of a key, operation key, reservation, owner, external identity, root key, scope or address.
- **The request ID** is `options.requestId`, or that of the request. A client can choose the latter with `X-Request-Id` and could write a key into it, so the event never holds the ID itself: `correlation.requestId` is `req_` and the first 32 lowercase hexadecimal digits of the SHA-256 of `authfn:request-id:` followed by the ID, in UTF-8. The prefix is there because AuthFn stores the plain SHA-256 of a key, and an ID can be a key. To find the event of a request, work out the same from the ID that AuthFn used: the `requestId` of `authfn.api_key.verified`, or the `x-request-id` header of an answer that AuthFn or its gateway wrote. An answer that the gateway relays from your backend has the backend's headers, so for that one take the `x-request-id` that the backend received. SecFn's key policy evaluator puts the ID that your `requestId` function returns into its events unchanged, so they can be joined with these only when that is the same ID: `'req_' + createHash('sha256').update('authfn:request-id:' + id).digest('hex').slice(0, 32)`. An ID that repeats the presented key or operation key, whatever its case, separators or a `req_` before it, is replaced by a new one, which cannot be worked out from the ID.
- **Reporting cannot change an answer.** Your function is called last, after an allowed key is marked as used and `authfn.api_key.verified` is emitted, and it is not awaited. AuthFn ignores it when it throws, or when the native promise it returns, such as that of an `async` function, rejects or never settles, and retries nothing, so count failures in it, as above. A function that returns a promise-like object of its own must handle that object's rejections itself. What it does before it returns still holds up the answer, and a [reservation](#the-reservation) runs on meanwhile: keep that short. On Cloudflare Workers, pass work that goes on afterwards to `ctx.waitUntil()`.
- **It is separate from `observability`**, which still gets `authfn.api_key.verified` for every answer. Without the function nothing changes.
- **With SecFn's key policy evaluator**, turn on the `events` of only one of the two. The evaluator reports AuthFn's refusals as well, so with both a refused request has two events.

#### Verification cache

Verifying a user's key takes three reads, one after the other, and a write when the answer is `allowed`; a refused key can take fewer reads and is not marked as used. A request made with a key takes two reads and a write, one read less for an unowned key. A server that verifies the same keys again and again can turn on `apiKeyVerificationCache`. It is off by default.

```ts
const authApp = authfn({
  apiKeyVerificationCache: true,
  plugins: [authFnApiKeyPlugin()]
});
```

It does two things:

- `verifyApiKey` and `POST /auth/api-keys/verify` answer repeated checks from fewer reads, as described below.
- Every check of a key, a request made with the key and the root key's own check on the route included, marks it as used at most about once every 60 seconds, however many servers share the database. Checks that run at the same moment can each write.

**Turn it on only when database reads return every stored change.** With read replicas, or with a query cache in front of the database, a revocation can arrive late: a revoked or disabled key can stay `allowed` until the replica or the cache catches up. Cloudflare Hyperdrive caches reads by default, so use a configuration with caching disabled. Without this option the usage write still catches the change when the adapter returns the updated row from the primary database, as on PostgreSQL.

- **What it saves.** After a key is `allowed`, the server remembers which user owns it and when it was last marked as used. If that is less than 60 seconds from now, the next check with the same root key scope asks for the key and its owner at once and writes nothing, as long as the key may still act and its stored last use is as recent. An unowned key takes one read. Every other check is a full one: the first on each server and for each root key scope, one whose entry was dropped, and one 60 seconds or more after the time this server remembers. A full check marks an allowed key as used, or, when its stored last use is less than 60 seconds old, reads it once more instead.
- **Changes still apply at once.** Every check reads the stored key, and its owner when the answer depends on one. A key that was disabled, revoked, expired or given other scopes before the call, or whose owner was disabled or deleted, gets its new answer on the very next call, whichever server or program stored the change. No schema change is needed.
- **A change during the call.** A change stored while the two reads or your [admission step](#admit-each-request) run may count only from the next call on, as with any read. So when a key is moved to another owner or `externalIdentity` in that time, the answer still names the old one, and a [reservation](#the-reservation) in it is charged to that one. Without the cache, AuthFn reads the key once more when it marks it as used, so it still sees a change that lands before that.
- **When marking a key as used fails.** With this option, the check still gives its answer, from one more read of the key. AuthFn emits `authfn.api_key.last_used_failed` with the key's ID and the error's class and code, and the next accepted check tries again. Without `observability` nothing reports the failure. Without this option, a failed write fails the check with `AUTHFN_INTERNAL_ERROR`, because that write is also the last look at a revocation.
- **What lags.** A key is marked as used at most about once every 60 seconds. So `lastUsedAt` and `updatedAt`, and `authenticatedAt` in a placement context made from the key, can be up to 60 seconds behind.
- **What is kept.** At most 10,000 entries in memory for each server, the least recently used dropped first. An entry holds the owner's ID and the last-used time under a keyed hash that no other process can compute, never the secret or its stored hash. It is used only for the root key scope it was made for.
- **Keep the server.** The entries belong to the server that `createServer` returns. Create it once and reuse it: with a new server for every request, as in a Worker that calls `createServer` inside `fetch`, nothing is ever remembered. When you call `verifyApiKey` with a `config` of your own, set the option there and reuse the same `database` object.

## Multi-region credential placement

On a regional cell that opts in with `credentialPlacement` in its multi-region settings, each user-owned key is indexed in the credential placement index before the key is returned, and its entry is retired when the key is revoked or removed by an account claim or deletion. The route and direct `createApiKey` and `revokeApiKeyById` calls given the cell's AuthFn runtime config do this; pass `credentialPlacement: null` to skip it, or pass a resolved placement when you call them with a storage-only config. If the index fails during issuance, or does not answer within three seconds, no key is stored or returned and the call fails with the retryable `AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE`. If it fails after a revocation, or does not confirm the retirement within three seconds, the key stays revoked and the call fails with the retryable `AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE` (the route still emits `authfn.api_key.revoked`); repeat it to retire the entry. An account claim or deletion never holds its local removal back on the index: it revokes the user's keys, and removes the user's other access (sessions, OAuth grants, the account itself on deletion), before it retires the keys' entries once, then deletes the keys whose entries were retired. A key stored meanwhile is revoked before it returns. When the index fails or does not answer within a second, the revoked keys stay (deletion reports them in `counts.apiKeysAwaitingPlacementRetirement`) and the cell refuses them. The same holds when the keys cannot be read back after they are revoked: the claim or deletion still finishes, and deletion also reports `counts.credentialInventoriesAwaitingBackfill`. In either case, a backfill retires their entries and deletes the rows of a deleted account, and a repeated claim deletes a claimed account's rows. Deletion resolves the user's `identityKeyForUserId` before it deletes the user (waiting at most a second), so a resolver that loads the user still works; when a backfill can no longer resolve a deleted owner, it retires the key's entry under the identity the entry names and then deletes the row. Unowned service keys have no identity to route to, so they are never indexed and the canonical gateway does not route them. Run `backfillAuthFnCredentialPlacements` from `@authfn/multi-region` to index keys issued before the cell opted in; it also leaves the hash of every unexpired revoked key, and of every key whose owner was deleted, retired, so a stale write cannot index it again.

## Errors

| Code | When |
| --- | --- |
| `AUTHFN_VALIDATION_ERROR` | Invalid name, metadata or expiresAt, an update without a field or with one that cannot change, `scopes` that is present but not an array of strings, `null` included (`details.field` is `scopes`), or a scope outside the registry (`details.unknownScopes`). Also an invalid `limit` or `cursor` when listing keys, a malformed body when verifying one, a rate limit that is malformed or outside the bounds, or any rate limit or quota call for a root key by its owner. |
| `AUTHFN_INSUFFICIENT_SCOPE` | `requireScopes` found a needed scope the session does not grant (`details.missingScopes`). |
| `AUTHFN_UNAUTHENTICATED` | Caller is not signed in (key creation requires a session), or `POST /auth/api-keys/verify`, a `usage` route or a `managed` rate limit or quota route was called without a root key that may act. |
| `AUTHFN_API_KEY_REVOKED` | Key was used after revocation. |
| `AUTHFN_CONFLICT` | Changing, disabling or enabling a revoked key, or setting its rate limit, moving a key's expiry later on a cell with credential placement, or rotating a key that is not active or already has a replacement. |
| `AUTHFN_REAUTHENTICATION_REQUIRED` | Creating, updating, enabling or rotating a key, or setting its rate limit, without the recent sign-in `recentAuthenticationSeconds` asks for. |
| `AUTHFN_INTERNAL_ERROR` | The database refused to store a key or a change of it, or failed while a key or its owner was looked up to authenticate or verify it, or while its rate limit or the status of it was read (as when the table or the ORM model lacks the two columns), or `apiKeyAdmission` failed or did not answer in time, also when [settling](#counting-the-usage): repeat that call. Also when a [quota](#reading-the-quota) cannot be read, because BillFn failed or answered something malformed, or the key has no subject. The message is fixed; the adapter's error text, which can hold the key's row, is dropped. The error's class and code are its `cause`, and are in the `authfn.request.failed` event, not in the response. |
| `AUTHFN_CONFIG_INVALID` | Disabling or enabling a key while the ORM model has no `enabled` column. Setting a rate limit without `apiKeyRateLimit`, an invalid `apiKeyRateLimit`, reading the status of a limit without a step that has `readStatus`, a quota without one that has `readQuota`, or settling a reservation of the quota step without a step that has `settle`. |
| `AUTHFN_NOT_FOUND` | Reading, changing, rotating or revoking a key that does not exist or belongs to someone else, a rate limit or quota call with a root key that does not cover the key, or issuing a root key for a scope that is not the caller's. |
| `AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE` | On a cell with credential placement, the index failed: no key was issued, or the key was revoked but its entry is not yet retired. Retry. |

## Events

The cookie-session HTTP routes emit these events:

- `authfn.api_key.created`
- `authfn.api_key.updated`
- `authfn.api_key.disabled`
- `authfn.api_key.enabled`
- `authfn.api_key.rotated`
- `authfn.api_key.revoked`

`verifyApiKey` emits `authfn.api_key.verified`, also when `POST /auth/api-keys/verify` calls it. With the [verification cache](#verification-cache) on, any check of a key, a request made with it included, emits `authfn.api_key.last_used_failed` when the key cannot be marked as used. `setApiKeyRateLimit` emits `authfn.api_key.rate_limit_updated`, also when a route calls it. The other trusted persistence helpers emit no event; direct service-key lifecycle auditing is the application's responsibility.

## Quick UI: list and revoke keys

```ts
let cursor: string | undefined;
do {
  const page = await client.listApiKeys({ cursor });
  if (!page.ok) throw new Error(page.error.message);
  page.data.keys.forEach(({ id, name, status, lastUsedAt, scopes }) => render({ id, name, status, lastUsedAt, scopes }));
  cursor = page.data.nextCursor ?? undefined;
} while (cursor);

// On user clicks "revoke":
await client.revokeApiKey({ keyId });
```

The Svelte and Swift SDKs ship out-of-the-box list/create/revoke views; see [SDKs → Svelte](../sdk/svelte) and [Examples → account-settings](../examples/account-settings).

## Related

- [Concepts → Sessions](../core-concepts/sessions) — API key sessions.
- [Recipes → CLI authentication](../recipes/cli-auth) — issuing keys for command-line tools.
