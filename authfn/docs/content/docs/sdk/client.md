---
title: "@authfn/client"
description: The TypeScript client — works in browsers, Node, Bun, Deno; cookie or bearer; with an automatic CSRF, region-aware routing, and a typed surface for every kernel route.
---

# @authfn/client

`@authfn/client` is the cross-runtime TypeScript client. Use it in:

- Browsers (cookie or bearer mode).
- Node, Bun, Deno (typically bearer mode).
- Service workers, edge functions.

```bash
npm install @authfn/client
```

## Quick start

```ts
import { createAuthFnClient } from '@authfn/client';

const client = createAuthFnClient({
  baseUrl: 'https://api.example.com/auth',
});

const session = await client.signInWithPassword({
  email: 'ada@example.com',
  password: 'correct horse battery staple',
});

if (session.ok) {
  console.log('signed in as', session.data.session?.primaryEmail);
} else {
  console.error(session.error.code, session.error.message);
}
```

## `createAuthFnClient(options)`

```ts
interface AuthFnClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  bearerToken?: string | (() => string | undefined | null | Promise<string | undefined | null>);
  cookieAccessor?: () => string | undefined;
  cookiePrefix?: string;
  credentials?: RequestCredentials;
  sessionReuse?: { maxAgeMs: number };
  onRequestMetric?(metric: AuthFnClientRequestMetric): void;
}
```

| Option | Default | Notes |
| --- | --- | --- |
| `baseUrl` | `''` | Origin + base path. |
| `fetch` | global `fetch` | Inject for tests / instrumentation. |
| `bearerToken` | unset | Pass a token (string or async getter) to enable bearer mode. |
| `cookieAccessor` | DOM `document.cookie` | For non-browser cookie environments. |
| `cookiePrefix` | `'authfn'` | Match the kernel's `cookie.prefix`. |
| `credentials` | `'include'` | Browser fetch credentials policy. |
| `sessionReuse` | unset | Share and reuse `getSession` answers. See [Reusing a recent session check](#reusing-a-recent-session-check). |
| `onRequestMetric` | unset | Per-request observability hook. |

## Returned client

```ts
interface AuthFnClient {
  // Sessions
  getSession(input?: { signal?: AbortSignal; fresh?: boolean }): Promise<AuthFnSessionEnvelope | AuthFnErrorEnvelope>;
  listSessions(): Promise<AuthFnListSessionsEnvelope | AuthFnErrorEnvelope>;
  revokeSession(input: { sessionId: string }): Promise<…>;
  signOut(input?: { allSessions?: boolean }): Promise<…>;

  // Account
  getAccountDetails(): Promise<AuthFnAccountDetailsEnvelope | AuthFnErrorEnvelope>;
  deleteAccount(): Promise<AuthFnDeleteAccountEnvelope | AuthFnErrorEnvelope>;

  // Password
  signUpWithPassword(input): Promise<AuthFnSessionEnvelope | AuthFnErrorEnvelope>;
  signInWithPassword(input): Promise<AuthFnSessionEnvelope | AuthFnErrorEnvelope>;
  startPasswordReset(input: { email: string }): Promise<AuthFnOtpEnvelope | …>;
  completePasswordReset(input): Promise<… | AuthFnErrorEnvelope>;
  changePassword?(input: { currentPassword; newPassword }): Promise<… | AuthFnErrorEnvelope>; // both create functions provide it

  // Email OTP
  sendOtp(input: { purpose; email; metadata? }): Promise<AuthFnOtpEnvelope | …>;
  verifyOtp(input: { purpose; email; code; profile?; sessionMode? }): Promise<…>;

  // Social OAuth
  startSocialSignIn(input: { provider; returnTo?; callbackMode?; handoffMode? }): Promise<…>;
  disconnectSocialAccount(input: { provider }): Promise<…>;

  // Native handoff
  startNativeHandoff(): Promise<…>;
  startWebHandoff(input?: { returnTo? }): Promise<…>;

  // API keys
  createApiKey(input): Promise<…>;
  listApiKeys(input?: { limit?; cursor? }): Promise<…>;
  revokeApiKey(input: { keyId }): Promise<…>;

  // Two-factor
  enableTwoFactor(): Promise<…>;
  confirmTwoFactor(input: { code }): Promise<…>;
  completeTwoFactorChallenge(input: { challengeId; code }): Promise<…>;
  disableTwoFactor(input: { code }): Promise<…>;

  // Multi-region
  lookupRegion(input: { identifier }): Promise<…>;
  getEnvironment(): Promise<…>;
}

// Both create functions return this too. It is not part of AuthFnClient, so
// your own implementations and test doubles do not need it.
interface AuthFnSessionReuseClient {
  invalidateSession(): void;
}
```

Every method returns a discriminated union: `{ ok: true, data, requestId }` on success, `{ ok: false, error, requestId }` on failure. No throws by default; check `ok` before using `data`.

## Cookie mode (default in browsers)

```ts
const client = createAuthFnClient({ baseUrl: 'https://api.example.com/auth' });
```

The client:

- Sends `credentials: 'include'` so cookies travel.
- Reads the CSRF cookie (default name: `authfn.csrf`) and echoes it as `X-CSRF-Token` on mutating routes.
- Updates the cached CSRF token on every response that rotates cookies.

## Bearer mode

```ts
const client = createAuthFnClient({
  baseUrl: 'https://api.example.com/auth',
  bearerToken: () => credentialStore.getToken(),
});
```

Pass `bearerToken` as either a string or an async getter. The client:

- Sets `Authorization: Bearer <token>` automatically.
- Sends `credentials: 'omit'`.
- Skips CSRF entirely (bearer mode is not subject to CSRF).
- After successful sign-in / sign-up, set `sessionMode: 'bearer'` in the request body — the kernel will return the bearer token in `data.token`. Hand it to your credential store.

```ts
const result = await client.signInWithPassword({
  email,
  password,
  sessionMode: 'bearer',
});
if (result.ok && result.data.token) {
  credentialStore.setToken(result.data.token);
}
```

## Reusing a recent session check

By default every `getSession` call sends a request. An app that checks the session in several places can turn on reuse:

```ts
const client = createAuthFnClient({
  baseUrl: 'https://api.example.com/auth',
  sessionReuse: { maxAgeMs: 60_000 },
});

await client.getSession();                // may use a recent answer
await client.getSession({ fresh: true }); // always sends a request
client.invalidateSession();               // the next call sends a request
```

- **Sharing.** Calls made while a check is in flight wait for that check. Each caller gets its own copy of the answer. A caller whose `signal` aborts settles at once; the shared request goes on, and reports one metric. Later calls skip a check that is still pending after a caller aborts, while callers without a signal wait as long as their check takes and can start a separate check with `fresh: true` or by calling `invalidateSession()` before retrying.
- **Reuse.** A signed-in answer is used again until `maxAgeMs` after its request started, or until the session's `expiresAt` if that is sooner. "Signed out" answers and errors are never kept. `maxAgeMs` must be a finite number of 0 or more, or creating the client throws a `TypeError`; with `0`, only checks in flight are shared. The answer stays in the memory of this client: it is not stored or sent to other tabs.
- **Account changes.** Every POST or DELETE sent through the client (sign-in, sign-out, code checks and so on, but not a region lookup) drops the answer, whether it succeeds or fails. An answer is also used only with the URL, bearer token and readable CSRF cookie it was asked with, so a `bearerToken` function runs on every `getSession` call and once more when an answer is kept. Pass credentials that change through `bearerToken`; if your own `fetch` changes them, call `invalidateSession()` each time they change, because the client cannot see it. A regional client takes the option in `clientOptions`; an operation in one region drops the answer of any other.
- **A wrapped `fetch`.** Reuse works the same when a monitoring tool wraps the global `fetch`, and with your own `fetch` when `baseUrl` is a full URL. With a relative `baseUrl` (the default `/auth` is one) and your own `fetch`, nothing is shared or kept: only your `fetch` knows where the address leads, so every call sends its own request with the address unchanged. The same goes for a relative `baseUrl` with no page to resolve it against, as on a server.
- **A cookie that changes during a check.** If the readable CSRF cookie differs when the request is handed to `fetch` or when the answer arrives, a signed-in answer goes only to the call that started the check. Calls that joined it ask again, which can send another request. After an operation through the client, `invalidateSession()` or a `fresh` call, the calls already waiting still get the answer.
- **A cookie that changes and changes back.** The CSRF cookie is compared when a caller asks, when the request is handed to `fetch` and when the answer arrives. A `fetch` wrapper or a service worker can hold the request in between. If the cookies become another account's while it is held, and the exact earlier values are back before the answer arrives, the client cannot tell, and it can use the other account's answer for up to `maxAgeMs`. This is very rare. In a tab that starts signed in, every new session gets a random CSRF value, so an ordinary sign-out and sign-in is noticed. A tab that starts signed out has no CSRF cookie, so there it is enough that another tab signs in and signs out again while the request is held. The server still authorizes every request by the cookies it carries. If your app restores saved cookies to switch accounts, or learns of a sign-in or sign-out in another tab, call `invalidateSession()` after each change.
- **Changes the client cannot see.** The session cookie is HttpOnly. If the CSRF cookie cannot be read either (for example, because the auth server is on another domain), a change of account in another tab or through another client instance is noticed only after `maxAgeMs`. Call `invalidateSession()` when your own API answers 401 and when the tab gets focus.

With [`createRestorableSession`](#restorable-session), ask for a fresh check so that it always hears from the server:

```ts
fetchSession: ({ signal }) => client.getSession({ signal, fresh: true }),
```

## Listing API keys

`listApiKeys()` returns the signed-in user's keys. It needs a cookie session; a bearer token gets a 401. `limit` and `cursor` need a TypeScript server with an `@authfn/api-keys` newer than 0.3.4, which returns at most 100 keys per page. Any other server ignores both and returns every key at once, and `nextCursor` is then absent. End a loop over pages when `nextCursor` is `null` or absent:

```ts
let cursor: string | undefined;
do {
  const page = await client.listApiKeys({ limit: 50, ...(cursor ? { cursor } : {}) });
  if (!page.ok) break;
  showKeys(page.data.keys);
  cursor = page.data.nextCursor ?? undefined;
} while (cursor);
```

## Changing the password

`changePassword` needs `@authfn/client` 0.6.3 or later, and on the server the [Password plugin](../plugins/password) of `@authfn/password` 0.3.5 or later with a database adapter that supports transactions. It replaces the password of the signed-in account, which must already have one: without a password the answer is `AUTHFN_INVALID_CREDENTIALS`. The account's other sessions end, this one stays. The regional client sends it to its current region.

```ts
const result = await client.changePassword({ currentPassword, newPassword });

if (result.ok) {
  showSaved();
} else if (result.error.code === 'AUTHFN_INVALID_CREDENTIALS') {
  showWrongCurrentPassword();
} else if (result.error.code === 'AUTHFN_VALIDATION_ERROR') {
  if (result.error.details?.field === 'currentPassword') showCurrentPasswordMissing();
  else showPasswordRefused(result.error.details); // field, minLength, maxBytes, exposureCount
} else if (result.error.code === 'AUTHFN_NETWORK_ERROR' || result.error.code === 'AUTHFN_INTERNAL_ERROR') {
  askToSignInWithTheNewPassword();
}
```

A success holds only `{ passwordUpdated: true }`. Tell errors apart by `code`:

| `error.code` | Meaning | `details` besides `status` |
| --- | --- | --- |
| `AUTHFN_INVALID_CREDENTIALS` | The current password is wrong, it was changed meanwhile, or the account has none. | |
| `AUTHFN_UNAUTHENTICATED`, `AUTHFN_SESSION_EXPIRED`, `AUTHFN_SESSION_REVOKED` | There is no usable session. Sign in again. | |
| `AUTHFN_CSRF_INVALID` | The CSRF token is missing or wrong. | |
| `AUTHFN_VALIDATION_ERROR` | The new password or the input was refused. With `field: 'password'` and `maxBytes`, either password may be the one that is too long. | `field`, `minLength`, `maxBytes`, `exposureCount` |
| `AUTHFN_RATE_LIMITED` | Too many attempts. | `resetAt` |
| `AUTHFN_REGION_MISMATCH` | The account belongs to another region. | `regionId`, `continueLocally` |
| `AUTHFN_NOT_IMPLEMENTED` | The server's database can't do it. See [Password plugin](../plugins/password). | |
| `AUTHFN_INTERNAL_ERROR` | The server failed, or its answer could not be passed on. | `passwordMayHaveChanged` |
| `AUTHFN_NETWORK_ERROR` | No answer was read. | |

- After `AUTHFN_NETWORK_ERROR` or `AUTHFN_INTERNAL_ERROR` the new password may already be active, also without `details.passwordMayHaveChanged`. Let the user sign in with it before you offer another try.
- No text of the server's error is passed on, because it could repeat a password. An error carries no web address either. `regionId` stays only when it is plain letters, digits and `. _ : -`, without `xn--`, and repeats no password, whatever the letter case. The `onRequestMetric` metric follows the same rule for the region.
- A redirect is never followed, so the passwords are not sent on. It is `AUTHFN_REDIRECT_REQUIRES_NAVIGATION`.

## Browser social handoff

`createBrowserHandoff` runs the [handoff code exchange](../plugins/social-oauth#handoff-code-exchange) in a browser app. It keeps the verifier in a store you choose, binds the return to the handoff that started it, and makes the stored state single use.

```ts
import {
  createAuthFnClient,
  createBrowserHandoff,
  createIndexedDbHandoffStore,
} from '@authfn/client';

const client = createAuthFnClient({ baseUrl: 'https://api.example.com/auth' });
const handoff = createBrowserHandoff({
  store: createIndexedDbHandoffStore(),
  allowedOrigins: ['https://app.example.com'],
  exchange: client.exchangeSocialHandoff,
});

// Sign-in button
const begun = await handoff.begin({ returnTo: 'https://app.example.com/post-auth' });
const started = await client.startSocialSignIn({ provider: 'google', ...begun.start });
if (started.ok) location.assign(started.data.redirectTo);

// On /post-auth
const result = await handoff.complete(location.href);
if (result.status !== 'not-callback' && result.cleanUrl) history.replaceState(null, '', result.cleanUrl);
if (result.status === 'completed') credentialStore.setToken(result.handoff.token);
if (result.status === 'two-factor-required') askForSecondFactor(result.challengeId, result.primaryMethod);
```

- `begin` creates a random verifier and a handoff id, stores them for `ttlMs` (default 10 minutes, at most 60), and returns the `/social/start` input. `returnTo` must be an `http(s)` URL on an allowed origin, without a fragment or the callback's own query parameters (`auth_error*`, `authfnCode`, `challengeId`, `primaryMethod`). The id travels in the `returnTo` fragment (`#authfn_handoff=<id>`), so the provider's `allowlistedReturnTo` must list the app's bare origin (`https://app.example.com`), not one exact URL. Use `@authfn/social-oauth` 0.3.0 or later on the server for bound web code handoffs. `begin` needs Web Crypto (`crypto.getRandomValues` and `crypto.subtle`), which browsers provide only in secure contexts (`https`, or `http` on `localhost`); elsewhere it throws before storing anything.
- `complete` accepts only an `http(s)` return without credentials (no `user:password@`) on an allowed origin, on the origin and path the handoff began on, carrying `handoff=code` for that handoff id. In a browser it also requires the page's own origin (`location.origin`) to be the callback's origin, and refuses before reading the store otherwise. A return on another origin than the handoff's changes nothing in the store, even when the handoff has expired, the store cannot claim atomically, or the first read failed and a second read finds it, so the return on the right origin still works. It then claims the stored record, replacing it with a tombstone that no longer holds the verifier, and checks the expiry again before it calls `exchange`. Any return that names a live handoff uses it up, whatever the outcome; start again after a failure.
- Several windows over one store are concurrent participants, and one begun handoff completes at most once, even when a retried `/social/start` minted a second code. The claim must therefore be atomic across windows: the server consumes each code once, not each handoff. `createIndexedDbHandoffStore` keeps records in an IndexedDB database of the origin and claims in one readwrite transaction, which the browser runs one at a time across every tab, popup and renderer process of the origin. Without IndexedDB the store reports `atomic: false`, `begin` throws, and `complete` returns `store-not-atomic` without exchanging; use another sign-in path there.
- Web Storage is not a safe store: a popup gets its own copy of the opener's `sessionStorage`, and `localStorage` reaches other processes asynchronously, so neither can claim atomically, even under `navigator.locks`. A custom store implements `get`, `set`, `delete`, `keys` and a `compareAndSet` that is atomic across all participants, and declares `atomic: true`; a store with any other `atomic` value, or none, is refused like `atomic: false`. `createMemoryHandoffStore` is atomic only within one page and does not survive a reload. Both bundled stores declare `originScoped: true`: they hold records for the page's origin only, so with several allowed origins `begin` throws when `returnTo` is on another origin than the page's (`location.origin`), whose return could never find the record. A custom store shared across origins leaves `originScoped` unset.
- When the user has two-factor authentication, the callback issues no code: it returns `?authfnCode=AUTHFN_2FA_REQUIRED&challengeId=…&primaryMethod=…`. `primaryMethod` is one of `oauth-google`, `oauth-apple` and `oauth-github`; any other return is `malformed-callback`. `complete` retires the handoff and returns `{ status: 'two-factor-required', challengeId, primaryMethod, regionId?, cleanUrl }`; continue with `client.completeTwoFactorChallenge({ challengeId, code })`.
- With the region-aware client, read the region once (`const regionId = regional.getCurrentRegionId()`), pass it to `begin` (a region id is 1 to 255 characters with no control characters and no leading or trailing whitespace, such as `aws:eu-west-1`), and start the sign-in through a client of that region (`createAuthFnClient({ ...clientOptions, baseUrl: resolveBaseUrl(regionId) }).startSocialSignIn(...)`) rather than through `regional`, so a region change while `begin` runs cannot start in one region and exchange in another. Use `exchange: createRegionalHandoffExchange({ regionalClient: regional, resolveBaseUrl, clientOptions })` with the same `resolveBaseUrl` and `clientOptions` you gave `createAuthFnRegionalClient`. The region is stored with the handoff, so the exchange reaches the region that issued the code even though the page after the redirect starts in the default region. Each exchange goes through a client of its own region and does not change which region other calls use while it runs; once the exchange returns a session, `regional` moves to that region. A two-factor result carries the stored `regionId`, because the challenge exists only there: call `regional.setCurrentRegionId(result.regionId)` before `regional.completeTwoFactorChallenge(...)`. The `regionId` in the callback URL is never used for routing.
- Results other than `cleanUrl`, events (`onEvent`) and stored tombstones never contain the verifier or the code. `cleanUrl` removes the handoff's own parameters by name (`authfn_handoff`, `token`, `handoff`, `regionId` in the fragment and the server's callback query parameters) and leaves every other parameter as the URL has it, so a copy under another name stays. Failure messages are fixed text, never the exchange's own message. `client.exchangeSocialHandoff` serializes its body once, before anything is awaited, and reports only an allowlisted shape, because a fetch adapter or proxy can reflect the request into errors, headers or bodies. Its `onRequestMetric` metric holds `method`, `path`, `url`, `status`, `ok` and `durationMs`, plus `requestId` and the account fields only when each matches its expected form (an id, a number, a region or colo name) and shares no run of 8 characters with the code or verifier, as written or percent-decoded (up to three times); `serverTiming` is never reported, and a fetch failure is the fixed `AuthFnTransportError` name and message. An error envelope holds the server's error code when it is an `AUTHFN_…`-style code, the fixed message `AuthFn request failed (<status>)` (or `AuthFn request failed before a response was received`), `details: { status }` and a request id under the same rule (else `authfn-redacted`); no response text, error message, stack or cause. Four codes also keep the details current hosts act on, each only when it has its form and shares no such run with the code or verifier: `AUTHFN_REGION_MISMATCH` keeps `regionId` (a region id), `authority` and `redirectTo` (absolute `http(s)` URLs of at most 2048 characters, without credentials) and `continueLocally` (a boolean); `AUTHFN_REDIRECT_REQUIRES_NAVIGATION` keeps `redirectTo` (such a URL, or a reference relative to the exchange request, such as `/next`, `next`, `../continue` or `?step=2`, with no scheme and no `//` or backslash authority, that resolves against the request URL to such a URL; it is kept as sent, and when the request URL is not absolute such a reference is kept too, since with no scheme and no authority it cannot leave the origin it resolves against); `AUTHFN_RATE_LIMITED` keeps `resetAt` (an ISO-8601 date and time with a zone, on a date that exists); `AUTHFN_VALIDATION_ERROR` keeps `field` when it is `code`, `verifier` or `userId`. A URL detail is also dropped when the URL as `new URL` rebuilds it shares such a run, or when its hostname (lowercased and IDNA-mapped, so upper case, fullwidth letters or a soft hyphen cannot hide a secret) shares one with the lowercased code or verifier. Every other detail is dropped. An error code or `field` that is exactly one of the client's fixed labels (the codes the client builds, such as `AUTHFN_NETWORK_ERROR`, `AUTHFN_INTERNAL_ERROR`, `AUTHFN_REDIRECT_REQUIRES_NAVIGATION` and `AUTHFN_OAUTH_CALLBACK_FAILED`, the codes the exchange documents, and the field names `code`, `verifier` and `userId`) is that label, so it is kept even when the code or verifier contains it. A success envelope is passed on unchanged unless a string anywhere in it, other than its request id, shares such a run with the code or verifier; it then becomes the `AUTHFN_INTERNAL_ERROR` error envelope above. A response whose body cannot be read (for example an aborted stream) is `AUTHFN_NETWORK_ERROR`, retryable, with the fixed transport message and `details: { status }`. Metrics and envelopes of other requests are unchanged, except those of `changePassword`, which has [rules of its own](#changing-the-password).
- Store failures never leak store text: every store call that throws or rejects becomes `AuthFnBrowserHandoffStorageError` with a fixed message and no cause. `begin` throws it (after retiring a write that may have committed), `prune` and `abandon` throw it only when they cannot proceed, and `complete` returns a typed failure instead.
- A record is retired by one rule, in this order of priority: at most one exchange, then no verifier left behind, then a later return still reading `already-used`. The record is replaced by a tombstone with compare-and-set. If the store throws, or the record could not be read, it is read again: a tombstone another window committed is left exactly as it is (this return reports `already-used`), and anything else is replaced with compare-and-set. Only if that re-read or its compare-and-set fails is the tombstone written plainly, and only if that write throws too is the record deleted, and then a later return reads `unknown-handoff`. A window whose claim fails never exchanges. Navigation, removing the callback parameters with `cleanUrl`, and keeping the session token stay with your app.

`complete` returns `{ status: 'completed', session, handoff, requestId, cleanUrl }`, `{ status: 'two-factor-required', … }`, `{ status: 'not-callback' }` for a page without a handoff return, or `{ status: 'failed', reason }`. A failed result has `cleanUrl`, without any credentials, whenever the callback is an `http(s)` URL:

| `reason` | Meaning |
|---|---|
| `origin-mismatch` | The return is not an `http(s)` URL without credentials on an allowed origin (a `blob:` URL of that origin does not count), or not on the one the handoff began on. |
| `flow-mismatch` | The return is not the code-and-verifier return of the handoff it names (another path, no `handoff=code`, or no handoff id). |
| `unknown-handoff` | No handoff with that id is stored here. |
| `expired` | The handoff outlived `ttlMs`. If another window retired it first, the return reports `already-used`. Every stored record carries the time it was written (`issuedAt`), and a record is malformed only by its own content (a lifetime over 60 minutes from `issuedAt`), so a clock that steps back never retires a live handoff. |
| `already-used` | Another window, a reload or a duplicate return already claimed it, or the server reports the code used. |
| `malformed-state` | The stored record could not be read (including a pending record whose origin is not a canonical `http(s)` origin or whose lifetime is not at least 1 ms), or the store failed; the record is retired to a tombstone (deleted only if the store cannot write), and a tombstone another window committed is kept (that return reports `already-used` when the store can tell). |
| `malformed-callback` | The return's parameters are missing or invalid. |
| `provider-error` | The callback redirected with `auth_error`; `error.code` holds the callback's `auth_error_code` (else `AUTHFN_OAUTH_CALLBACK_FAILED`), and `requestId` the callback's `auth_request_id`, each only unless it shares 8 characters with the verifier. |
| `exchange-rejected` | The server refused the code (`error.code` holds its code), or answered with a success that is not a session as the server issues one: a `session` of type `session` with a non-blank `id` and `actorId`, `actorType` `user`, a `subject` with the same `actorId` and `actorType` `user`, `resourceIds` and `methods` arrays of strings, and `scopes`, when present, an array of strings; a `handoff` object of type `session-token` with a non-blank `token`, `sessionId` equal to `session.id`, and `regionId` and `expiresAt` each a string or `null`. A success in which any string but the request id repeats 8 characters of the code or verifier is refused the same way, including from a custom `exchange`. The regional exchange moves the client only for a session `complete` accepts. |
| `exchange-canceled` | The exchange threw, failed before a response, or its response body could not be read. |
| `store-not-atomic` | The store cannot claim atomically across windows; nothing was exchanged, and the handoff is retired where the store can reach it. |

`prune()` retires expired or malformed records and removes expired tombstones (`begin` also prunes); it returns how many it confirmed, and leaves a record the store fails on. It looks only at keys made of its `keyPrefix` and a handoff id, so another instance with a nested prefix (for example `authfn.handoff.admin.`) on the same store keeps its records. `abandon(handoffId)` retires one that the user gave up on.

## Restorable session

`createRestorableSession` restores a session hint at startup, shows it tentatively until the authority confirms it, and drops results that went stale after a sign-out, a sign-in as another account or a regional move.

```ts
import {
  createAuthFnClient,
  createIndexedDbSessionHintStore,
  createRestorableSession,
} from '@authfn/client';

const client = createAuthFnClient({ baseUrl: 'https://api.example.com/auth' });
const session = createRestorableSession({
  authority: 'https://api.example.com/auth',
  store: createIndexedDbSessionHintStore(),
  fetchSession: ({ signal }) => client.getSession({ signal }),
  // Optional: host-approved values kept with the hint.
  persist: (current) => ({ workspace: String(current.metadata?.workspace ?? '') }),
});

session.subscribe((state) => render(state)); // also a Svelte readable
await session.start();

// After the app signs in or out through the client:
const signedIn = await client.signInWithPassword({ email, password });
if (signedIn.ok && signedIn.data.session) await session.signedIn(signedIn.data.session);
if ((await client.signOut()).ok) await session.signedOut();
```

| `status` | Meaning |
|---|---|
| `idle` | Not started. |
| `restoring` | No hint is shown; the authority has not answered yet. |
| `tentative` | A restored `hint`, not yet confirmed by the authority. |
| `unverified` | The authority gave no answer (offline, transport or server error) or a malformed one (`AUTHFN_MALFORMED_SESSION`), or its answer could not be ordered against the store (`AUTHFN_SESSION_STORE_CONFLICT`). `transient` is the error's `retryable`; the `hint`, if any, is still tentative: the hint this tab last held, never one the store has signed out. It is usually the stored one, but it may be held in memory only: when this tab's sign-in lost to, or its authority's answer contradicts, a session another tab stored, or a sign-in the app reported could not be written. A restart restores the stored record, not this hint. Never a sign-out. |
| `authenticated` | The authority answered with `session`; `hint` is what is persisted, unless the answer is held in memory against another tab's session or the store cannot be read or written. |
| `signed-out` | An authoritative sign-out: the authority answered `session: null` (`cause: 'authority'`), the app reported one (`'sign-out'`), or the store records one, written by another tab or found at startup (`'storage'`). A failed revalidation leaves it signed out. |
| `disposed` | `dispose()` was called. |

- **Fencing.** Every refresh reads its authority's record before it asks the authority, and writes the answer only over that revision: a record another tab stored in between is kept and adopted, never replaced by the answer. A record it reads that is newer than the one the session reflects is applied first, even from a store without `subscribe`: a stored sign-out shows `signed-out` (`cause: 'storage'`) and stays through a failed revalidation, and another session is shown as restored if `restore` approves it. Before an `unverified` result is shown the record is read again, so an offline or malformed answer never keeps a hint another tab has since signed out (it shows `signed-out`, `cause: 'storage'`) or replaced (the replacement is restored if `restore` approves it and revalidated once; otherwise no hint is kept); a newer record of a session this tab's authority already answered differently for leaves the hint that authority validated. While a sign-in or sign-out the app reported has no record ordered against it (its write failed), it stays shown, whether a record is read, notified, found by a refused write or found by `start()`, and only a write or answer for its authority that began after it settles it (the acknowledgement of a write sent before it, or for another authority, does not; moving to another authority and back finds it still unsettled): an authority answer is written over a record of the session the transition replaced (or this tab's earlier write), and over any other record the authority is asked once more. Another tab's hint of the held session replaces the held one only if `restore` approves it, also while authenticated. Every `signedIn`, `signedOut`, `setAuthority`, adopted record of another session, restored record replacing the shown session, authoritative change of identity (the authority answering `null` or another session) and `dispose` starts a new `generation` and aborts the refresh in flight, as does an adopted sign-out; a newer `refresh()` supersedes an older one. A refresh result is applied in memory, and written to the store, only while its generation and refresh are still the latest; the store checks that fence inside its atomic write, so a result superseded before its write never lands (IndexedDB checks it again before its transaction commits and rolls the write back). A result is shown only after its write succeeded or a later read shows the record unchanged; it is shown in memory alone only while the store cannot be read, and a record that a failed read missed is applied before anything else and revalidated once. After an answer shown in memory alone, the first record a refresh or `start()` can read is applied like any newer record: a stored sign-out shows `signed-out` (`cause: 'storage'`), and another session is revalidated and never overwritten by a contradicting answer. A host callback (abort or state listener, `subscribe`, `persist` or `restore`) that reports a refresh, transition, authority change or `dispose` wins over the operation that called it; `dispose()` refuses a sign-in or sign-out first reported from its own abort listeners. Every promise `start`, `refresh`, `signedIn`, `signedOut` and `setAuthority` return resolves with the state current when it settles, after a short chain of microtasks queued meanwhile has run (a state listener that queues `signedOut()` or `dispose()` is reflected), never with a snapshot the work took earlier; a later `start()` resolves with the current state too. Something queued later can still run before your code resumes. Fence your own work the same way: keep `state.generation` and check `session.isCurrent(generation)` before acting on its result.
- **Sign-in and sign-out are kept.** A `signedIn` or `signedOut` the app reported is persisted even if a refresh, `setAuthority` or `dispose()` follows; only a later sign-in or sign-out on the same authority replaces it. It is written over the revision the session had seen when the app reported it. A stored record of the session it replaced (the last stored session this tab saw, shown or not, or the one it held), such as another tab's revalidation of it, is written over, as is any write this tab started before the transition, acknowledged or not (recognized by the record's `writeId`, an opaque random id of each write, and `writer`, an opaque random id of the session object); a different sign-in or a sign-out another tab stored since is kept, and the session revalidates to let the authority decide; a sign-out kept this way is shown (`signed-out`, `cause: 'storage'`) until the authority answers, and stays through a failed revalidation. A transition reported before this session read any record of its authority (before or during `start()`'s read, or right after `setAuthority`) replaces the first record it reads afterwards, whoever stored it: a sign-out is always written over it, and a sign-in unless that record already holds exactly the reported hint (a record of the same session with an older hint is replaced too), so neither an online nor an offline restart restores the replaced account.
- **Tabs converge.** A tab that holds an answer and sees another tab's record of a different session (by a notification, a refresh's read or a sign-in that lost to it) shows it as restored and revalidates it. Until one of its authority's answers is ordered against that record, every refresh revalidates it again, so an offline, malformed or superseded revalidation never lets the tab write over it. If its own authority answers with yet another session or a sign-out (for example, tabs with different credentials), it keeps that answer in memory (a sign-out shows `signed-out` with cause `authority`), leaves the other tab's record alone on this and every later refresh and does not revalidate that session again, so the tabs settle instead of overwriting or signing out each other. The tab that stored the record writes the sign-out once its own authority answers one. That hold lasts only until the tab's authority answers for that session (or the tab's answer agrees with a newer record of it, the tab writes its own record, or another record is stored): a later answer, a sign-out included, is then written like any other.
- **Storage contract.** The store keeps one record `{ revision, hint, writer, writeId }` per authority; `hint: null` records an authoritative sign-out, and `writer` and `writeId` are optional (a record without them counts as another writer's). `read(authority)` returns it, and every writer replaces it only through `compareAndSet({ authority, expectedRevision, record: { revision: expectedRevision + 1, hint, writer, writeId }, isCurrent })`, atomically across every tab (revision `0` when nothing readable is stored); the store calls `isCurrent(stored)` in the same atomic step, right before it writes, with the value it holds for the authority (`null` when none), and does not write unless it returns `true`. The fence compares that whole value (every field, including `writeId`, which no two writes share) with the record the writer read, so a store that was reset and reused a revision for another record that carries a `writeId` (every record this session writes does), even an identical sign-out, is never overwritten by a write that read the old one. Two records without `writeId` that have the same revision and hint cannot be told apart, so a store that can be reset and reuse revisions must keep `writeId` or give each record one. `subscribe` reports changes. A tab only reads, adopts and writes the record of its own authority, so tabs on different authorities never overwrite or sign out each other. A store whose revision goes back (it was reset) is reported to `onError`. `createIndexedDbSessionHintStore({ databaseName, key })` compares in one IndexedDB readwrite transaction and announces writes on a `BroadcastChannel` to other tabs and to every session sharing the store instance; give it a database of its own (not the handoff store's). `createMemorySessionHintStore()` serves tests and server rendering.
- **What is persisted.** The hint holds `authority`, `actorId`, `sessionId`, `validatedAt`, `expiresAt` and the `persist` metadata (at most 16 keys of strings up to 256 characters, finite numbers, booleans or `null`); never a token, email, scope or attribute. Hints read from the store are validated; an unreadable record is never a sign-out: it is not restored, and when another tab stores one the session revalidates and writes over it. An authority answer is used only when it is a complete user session whose subject is its actor, with known `methods`, string `scopes` and a parseable `expiresAt` when present, other optional fields absent, `null` or strings, in a success envelope with a string `requestId`; `signedIn` throws a `TypeError` for anything else.
- **Host decisions.** `restore(hint, { authority, now })` decides which hints are shown tentatively (default: validated by the current authority and not expired; `false` never restores). `start()` and `setAuthority(authority)` show what the authority's record says: an approved hint tentatively, or a stored sign-out; once the session holds an answer for that authority (a sign-in or sign-out the app reported, or an authority answer) or a record it already read, `start()` applies a record another tab stored since exactly like `refresh()`, whatever the state shows (including `unverified`). `setAuthority` switches to another regional authority, restores that authority's hint and revalidates there; `restore` also decides whether the previous authority's hint stays shown until the new authority's record or answer replaces it. Returning to an authority whose sign-in or sign-out was never written shows the newest result published there instead: the transition (`signed-out` with cause `sign-out`, or the sign-in's hint as `tentative`) or, once the authority answered after it (even with the answer shown in memory alone because the write failed), that answer (`signed-out` with cause `authority`, or its hint as `tentative`), then `unverified` if the authority does not answer (a sign-out stays `signed-out`). It never shows the previous authority's hint, a record the transition replaced, or a sign-in or sign-out a later answer superseded. Resolving which authority applies, what `unverified` allows offline and when to `start()` stay with the app. A sign-in, sign-out, `setAuthority`, `refresh()` or `dispose()` reported from inside a host callback (`persist`, `restore`, a state listener, an abort listener of `fetchSession` or the store's `subscribe`) wins over the work that called it, which stops without cancelling it. A tentative or unverified hint another tab stores for the same session is shown only if `restore` approves it. Store failures and failures of `persist` or `restore` go to `onError`; while the store cannot be read, the authority's answer still applies in memory.
- `client.getSession({ signal })` aborts when `signal` does; an aborted request, even one still waiting for its `bearerToken`, before or after the response headers arrived (including an abort from `onRequestMetric` on a redirect), settles at the abort as a retryable `AUTHFN_NETWORK_ERROR` and is never dispatched once aborted, even when a custom `fetch` or the response body ignores the signal; a response that arrives after the abort is never returned.

## Region-aware client

```ts
import { createAuthFnRegionalClient } from '@authfn/client';

const regional = createAuthFnRegionalClient({
  defaultRegionId: 'us-east-1',
  resolveBaseUrl(regionId) {
    return regionId === 'eu-west-1'
      ? 'https://api.eu.example.com/auth'
      : 'https://api.us.example.com/auth';
  },
});

const prep = await regional.prepareEmailAuth({
  email: 'ada@eu.com',
  flow: 'sign-in',
});
// prep.data.regionId === 'eu-west-1' → use that region's baseUrl
```

The regional client:

- Caches region lookups in `localStorage` (or your custom `AuthFnRegionStorage`).
- Pre-routes by calling `lookupRegion` before sensitive operations.
- Lets you set the active region with `setCurrentRegionId(regionId)`.
- Calls back via `onRegionChanged` whenever a lookup discovers a new region for an email.

See [Plugins → Multi-region](../plugins/multi-region).

## Per-request metrics

```ts
createAuthFnClient({
  baseUrl,
  onRequestMetric(metric) {
    metrics.observe('authfn_request_duration_ms', metric.durationMs, {
      path: metric.path,
      status: metric.status?.toString() ?? 'error',
      ok: String(metric.ok),
    });
  },
});
```

`metric.serverTiming` carries the kernel's `Server-Timing` header (db, cache, lookup) for a per-request breakdown.

## Type-safe envelopes

The client preserves discriminated-union types:

```ts
const result = await client.getSession();
if (result.ok) {
  result.data.session;        // typed as AuthFnSession | null
} else {
  result.error.code;          // typed as the AuthFnErrorCode union (well, string)
}
```

From `@authfn/client` 0.3.0, `AuthFnSession` has `scopes?: string[]`, the scopes the server checks with `requireScopes`. The client only receives user sessions (`getSession` returns `null` for an API-key credential); servers on `authfn` 0.6.0 and later send them with `['*']`, and older servers omit it.

For convenience, the `AuthFnErrorCode` literal type is available from `authfn/core/errors` if you want to narrow further.

## Errors and retries

The client doesn't auto-retry. If you want retries on `retryable: true` errors, wrap the call:

```ts
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 3; i++) {
    const r = await fn();
    if ((r as any).ok) return r;
    if (!(r as any).error?.retryable) return r;
    await new Promise((r) => setTimeout(r, 250 * 2 ** i));
  }
  return await fn();
}

await withRetry(() => client.sendOtp({ email, purpose: 'sign-in' }));
```

## Related

- [Concepts → Sessions](../core-concepts/sessions) — what the cookie / bearer carries.
- [Plugins](../plugins) — every method on the client maps to one or more plugin routes.
- [Frameworks → SvelteKit](../frameworks/sveltekit) — using the client inside SvelteKit.
- [Frameworks → Next.js](../frameworks/nextjs) — in App Router.
