---
title: Changelog
description: Release history of authfn and @authfn/* packages.
---

# Changelog

The canonical source for changes is the [GitHub Releases page](https://github.com/21nCo/superfunctions/releases?q=authfn).

The Node kernel package is **`authfn`**. Plugin packages (`@authfn/password`, `@authfn/email-otp`, `@authfn/social-oauth`, `@authfn/api-keys`, `@authfn/two-factor`, `@authfn/multi-region`, `@authfn/native-handoff`) and client packages (`@authfn/client`, `@authfn/svelte`, `@authfn/admin`) release independently.

The Python kernel keeps a package changelog at `authfn/python/CHANGELOG.md`.

## Unreleased

- API keys can carry an owner-scoped `externalIdentity` (a customer, organization or tenant), store a public `displayPrefix` that never authenticates, and have an `enabled` flag; a key stored with `enabled: false` fails authentication in the TypeScript kernel (the Python kernel does not read the flag yet). `listApiKeysForUser` and `GET /auth/api-keys` return the three fields. See [API keys](../plugins/api-keys#schema).
- `GET /auth/api-keys` returns at most 100 keys per page, oldest first, with a `nextCursor`; before, it returned every key. An owner with more keys needs `limit` and `cursor`, which `client.listApiKeys({ limit, cursor })` also takes. The new `GET /auth/api-keys/:keyId` returns one of the caller's keys. Both return each key's `status` and never its secret or hash. Trusted server code has `listApiKeys` and `getApiKey` with an owner or operator scope. The Python kernel still returns every key and has no detail route. See [Listing and reading keys](../plugins/api-keys#listing-and-reading-keys).
- The two-factor plugin takes an optional `pluginRuntime.twoFactor.authorizeEnrollment` callback that decides which signed-in users may enroll an authenticator. It runs on `/2fa/enroll` and `/2fa/confirm`; anything but `true`, including an error, refuses the request with the new error code `AUTHFN_2FA_ENROLLMENT_FORBIDDEN` (403). Sign-in, recovery codes and disabling two-factor are not affected, and without the callback nothing changes. See [Restricting enrollment](../plugins/two-factor#restricting-enrollment).
- `POST /2fa/confirm` checks the submitted code on every call, also when the enrollment is already confirmed. A wrong code is refused with `AUTHFN_2FA_INVALID_CODE`, counts as a failed attempt and does not add `two-factor` to the session's methods; each code works once, so a repeated request needs a new code. A right code gets the same answer as before, and `confirmedAt` keeps its first value.
- The password plugin adds `POST /password/change`: a signed-in user confirms the current password and stores a new one. The other sessions and unfinished two-factor sign-ins end in the same transaction; the current session stays. It needs a database adapter with transactions and answers `AUTHFN_NOT_IMPLEMENTED` (501) without them. Attempts count under the `password` rate limit, together with password sign-ins. With the Prisma adapter, a sign-in that runs beside a password change is not verified yet. See [Password change](../plugins/password#password-change).
- `POST /sign-in/password` and `POST /2fa/challenge` wait for an open password change of the same user before they answer. Password sign-in can answer a retryable 503 when the database cannot confirm the stored password. A two-factor challenge that a password change or reset removed answers `AUTHFN_NOT_FOUND` (404).
- With query debugging on, the `@superfunctions/db` adapters log model names, field names and operators, and no record or filter values.
- Every request the built-in rate limiter refuses now emits one `authfn.rate_limited` event with the route category, the limit that refused it (`ip` or `identifier`) and a hashed key, never the raw IP or identifier. See [Rate limiting](../core-concepts/rate-limiting#observability).
- When a direct multi-region password sign-up fails, it uses the lookup store's `compareAndSet` to undo only its own write. If a social sign-up rolls back before its region profile is created, it can expire a lookup entry only when the entry names its user. An indeterminate claim now returns `AUTHFN_REGION_LOOKUP_UNAVAILABLE` (503). With `compareAndSet`, a retry in the same region can take over an abandoned claim. Without it, a failed sign-up can leave a claim that an operator must remove before the next sign-up. Upgrade `authfn` and `@authfn/multi-region` together. See [Conflicts and races](../plugins/multi-region#conflicts-and-races).
- The TypeScript canonical gateway can pass the caller it verified to a backend. When the identity resolver returns a `verifiedCaller`, the gateway sends `x-authfn-caller-identity`, plus `x-authfn-caller-key-id` when the caller used an API key and `x-authfn-caller-scopes` when it has scopes, but only to the regions named in the new `callerIdentity.trustedRegionIds` option. The default is to forward nowhere: without the option, no backend receives these headers. **This changes earlier unreleased builds**, which sent them on every dispatch as soon as the resolver returned a `verifiedCaller`; name the trusted regions to keep receiving them. An invalid or unknown region is refused with `AuthFnConfigError` when the gateway is created. See [Trusted backends](../recipes/canonical-gateway-multi-region#trusted-backends).
- A backend that can be reached without the gateway can tell the caller headers the gateway sent from forged ones. `createAuthFnVerifiedCallerReader` in `@authfn/multi-region` returns the verified caller only when the routing assertion is valid for the request and the headers are the ones the gateway signed; it refuses everything else with a typed reason and never throws for a request. The TypeScript gateway adds the field `callerSha256` to the assertion when it sends caller headers. Every earlier TypeScript and Python cell ignores the field, so deployed cells keep working. Upgrade the gateways before backends use the reader: it refuses caller headers that are not signed. See [Direct backend access](../recipes/canonical-gateway-multi-region#direct-backend-access).
- The Python cell keeps a used routing assertion's nonce claimed until `expiresAt` plus the clock skew plus one second, as the TypeScript cell does, so cells of both languages can share a replay store without a gap at the end of the window. It also refuses an assertion whose window closed while the replay store answered.

### Migration

1. Every host of `@authfn/api-keys` adds three nullable columns to `api_keys` before deploying the release: `external_identity` (at most 255 characters), `display_prefix` (text) and `enabled` (boolean; an integer on SQLite and D1), and the index `idx_authfn_api_keys_external_identity_created_at` on `(external_identity, created_at)`. Regenerate the schema with `@superfunctions/cli generate-schema`, then generate and apply the migration with your migration tool. The AuthFn schema version is now 5. `superfunctions generate-migration` can leave plugin tables out and still record version 5, after which it reports the schema as up to date. Do not apply its output unless it adds the three columns; use your own migration tool instead. Existing keys need no backfill: they count as enabled and keep authenticating.
2. A custom `schema` passed to `authFnApiKeyPlugin` gets the three columns added where it has none. Add the index to it yourself.

## authfn 0.13.0, @authfn/multi-region 0.4.0, @authfn/api-keys 0.3.4 and @authfn/oauth-provider 0.6.0

- `@authfn/oauth-provider` cells that opt in to credential placement must set `credentialPlacement.indexId`. Grant revocations and disconnects record the rotated refresh tokens they retire, so a retry after a timeout skips them.
- On a cell with credential placement, `@authfn/oauth-provider` account deletion retires each of the user's OAuth token entries before it deletes the token row. A row whose retirement is not confirmed within a second stays, though the cell refuses its token, until a repeated `eraseOAuthUserData` or `backfillAuthFnCredentialPlacements` retires the entry and removes the row (also once the token has expired).
- `@authfn/oauth-provider` records durable, redacted lifecycle events (`oauth.consent.granted`, `oauth.consent.revoked`, `oauth.refresh.rotated`, `oauth.refresh.reuse_detected`, `oauth.token.revoked`) with their transitions in the new table `oauth_provider_events`. Hosts read them with `readOAuthLifecycleEvents` and acknowledge delivered ones with `acknowledgeOAuthLifecycleEvents`.
- On a cell with credential placement, issuing an API key or OAuth tokens fails with the retryable placement error when the index does not answer within three seconds, instead of waiting on it.
- The canonical gateway binds each forwarded request to its routing assertion with a keyed MAC over the method, path, query and body (`bindingVersion: 2`). The assertion no longer carries the path, the query string or an unkeyed hash of the body, so someone who captures the assertion header can no longer test password guesses against it or read reset tokens from a query string. Gateways send the keyed binding by default and send the earlier binding with `requestBinding: 'legacy'`. Cells accept both while `routing.cell.acceptLegacyRequestBinding` is `true`, the default. The gateway's `authfn.routing.forwarded` event and the cell's `authfn.routing.placement_lookup` event with `outcome: 'validated'` record which binding a request used. See [Request binding](../recipes/canonical-gateway-multi-region#request-binding).
- `@authfn/multi-region`'s `POST /auth/regions/lookup`, which needs no sign-in, no longer returns the user id of a registered email, so callers cannot learn which user an email belongs to. Outside canonical gateway mode, an account of the answering region that this server serves gets the same answer as an unknown identifier, and an account the server does not serve that way carries `ownedElsewhere: true`. In canonical gateway mode the lookup gives every identifier the same answer, as before. The sign-up check in `@authfn/client` 0.6.1 and earlier treats a lookup as an existing account only when it names a user or says `continueLocally: false`. Against this release it no longer flags an account the answering server serves itself or an account another region owns behind the same authority, so `prepareEmailAuth` reports no existing account for them and the server's own sign-up rules decide what happens next.

### Migration

1. Every host of `@authfn/oauth-provider`, opted in to credential placement or not, adds the nullable column `placement_retired_index_id` (at most 255 characters) to `oauth_provider_tokens` before deploying the release; generated ORM models select every declared column, so token reads fail without it. Regenerate the schema with `@superfunctions/cli generate-schema`, generate the migration with your migration tool (for Drizzle, `drizzle-kit generate`) and apply it, or run `ALTER TABLE authfn_oauth_provider_tokens ADD COLUMN placement_retired_index_id VARCHAR(255) NULL;` on Postgres and MySQL, or `ALTER TABLE authfn_oauth_provider_tokens ADD COLUMN placement_retired_index_id TEXT;` on SQLite and D1 (also for `STRICT` tables) (`authfn_` is the default namespace prefix). The AuthFn schema version is now 4. Do not rely on `superfunctions generate-migration` for this column: it refuses the v3-to-v4 AuthFn upgrade on MySQL, and on PostgreSQL while the config declares a plugin it cannot resolve, such as `oauthProvider(...)` (see [AuthFn v4 token-table upgrades](../adapters/database/drizzle#authfn-v4-token-table-upgrades-on-mysql)); elsewhere it does not load plugins from the config, so a version 4 it records leaves the column out. Add the column with your migration tool (Wrangler for D1) or the SQL above. Existing rows need no backfill. See [Database schema](./schema#oauth-provider-plugin).
2. Every host of `@authfn/oauth-provider` creates the table `oauth_provider_events` before deploying the release that declares it: regenerate the schema with `@superfunctions/cli generate-schema` and generate and apply the migration with your migration tool. See the [package README](https://github.com/21nCo/superfunctions/blob/dev/authfn/oauth-provider/README.md).
3. On a cell with the OAuth provider and `credentialPlacement`, set `credentialPlacement.indexId` to a stable identity of the placement index (1 to 255 characters, without U+0000), and change it whenever the index changes. Startup fails with `AuthFnConfigError` without it.
4. Canonical gateway deployments upgrade every regional cell to `authfn` 0.13.0 before upgrading the gateway. A cell from an earlier release refuses the keyed request binding with `AUTHFN_ROUTING_ASSERTION_INVALID` before any handler runs. To upgrade the gateway first, or while cells are still rolling out, set `requestBinding: 'legacy'` on the gateway and remove it once every cell runs 0.13.0. After every gateway sends the keyed binding, set `routing.cell.acceptLegacyRequestBinding: false` on the cells. Python cells have no released version that accepts the keyed binding yet (see `authfn/python/CHANGELOG.md`), so keep `requestBinding: 'legacy'` on any gateway that routes to a Python cell. Roll back in the reverse order. See [Request binding](../recipes/canonical-gateway-multi-region#request-binding).

## authfn 0.12.1 and @authfn/password 0.3.3

- Set `allowLegacyLongPasswords: true` on the TypeScript password plugin to verify existing supported hashes when the sign-in password exceeds 1,024 UTF-8 bytes. Core sign-in caps these passwords at 65,536 UTF-8 bytes. The router’s 64 KiB limit includes the surrounding JSON, so HTTP sign-in accepts fewer password bytes. Verification leaves the stored hash intact.

## authfn 0.12.0

- New password hashes use scrypt N=16384, r=8, p=5. Hashes written at the earlier cost (p=1) are still verified, and a successful sign-in tries to rewrite them at the new cost; if that write fails, the user still signs in and AuthFn emits `authfn.password.hash_upgrade_failed`. Password sign-in performs one scrypt derivation at each supported cost for an unknown account, an account with no password set, and a wrong password. The new events `authfn.password.hash_invalid` and `authfn.password.hash_upgrade_failed` report a stored hash AuthFn cannot read and a failed upgrade. Password-plugin users get this with `@authfn/password` 0.3.3, which depends on `authfn` 0.12.1, and its option `passwordHashCost: 'legacy' | 'current'` (default `'current'`).

### Migration

1. If `password_credentials.password_hash` is a column with a length limit, widen it to at least 160 characters (or use `TEXT`) before any server runs with `passwordHashCost: 'current'`: an upgraded hash is 149 characters.
2. During a rolling deploy, run `authFnPasswordPlugin({ passwordHashCost: 'legacy' })` until every server that reads or writes password credentials runs the new version, then switch it to `'current'` or remove it. Servers on earlier releases cannot verify a new-cost hash, so once one is written, roll back only to a version that can verify it. See [Rolling deployments](../plugins/password#rolling-deployments).

## authfn 0.10.0

- AuthFn's TypeScript router and canonical gateway reject bodies over 64 KiB with HTTP 413, including streams without `Content-Length`. Bodies that take more than five seconds to arrive return HTTP 408. Gateways serving OAuth client registration or device authorization can list those operations in `oauthBodyErrorOperations` to return OAuth errors for bodies rejected at ingress. The configured OAuth endpoints apply their own body limits.
- Passwords over 1,024 UTF-8 bytes are rejected before scrypt. Password hashing and verification share a limit of four active and sixteen queued operations. Requests above that limit receive a retryable HTTP 429. Existing passwords above the limit need a reset before the user can sign in again; authfn 0.12.1 adds an option to verify them.
- Password sign-in returns `AUTHFN_EMAIL_NOT_VERIFIED` only after the password matches. An unknown account, an account with no password set, and a wrong password all perform one scrypt derivation and return `AUTHFN_INVALID_CREDENTIALS` with no account id.
- An inbound `X-Request-Id` is reused only when it is 1–128 printable ASCII characters with no spaces. Any other value is replaced with a generated id in both success and error envelopes. The id is cached on the request.

## Release cadence

Packages are released independently. The version of `authfn` is the canonical Node kernel version. The client, Svelte, Python, and Swift SDKs track the kernel's wire format (envelopes, error codes), not its TypeScript surface — so they release on a slower cadence.

## Stability commitment

- **Wire format**: stable across minor versions. We add new operations, new error codes, new event types; we don't rename or change the shape of existing ones without a major bump.
- **Envelope shape**: stable across all versions of v0.x.
- **Error codes**: only added — never removed or renamed in a minor.
- **Database schema**: additive in minors. Removals or renames require a major + a generated migration script.
- **Plugin authoring API**: still 0.x — small breaking changes are possible. Watch `authfn` package releases (including the `authfn/plugin-types` surface) for changes.

## Migration notes

When a release requires action, you'll find a numbered "Migration" section in the GitHub release notes.

## Subscribing

Watch the `21nCo/superfunctions` repo on GitHub with **Releases only** to be notified.
