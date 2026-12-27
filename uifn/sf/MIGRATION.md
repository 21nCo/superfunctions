# Moving the AuthFn and BillFn prototypes to the real clients

The AuthFn and BillFn contracts in `@uifn/sf` are experimental prototypes. Their screens move to each
function's own packages. [`fixtures/client-mapping.ts`](fixtures/client-mapping.ts) is the map: every supported
call with its request and success envelope, screen errors, the real calls behind each prototype method and field,
and what the clients do not support. Treat it, not the prototype interfaces, as the source for requests and errors.

## Old and destination paths

| Prototype (old path) | Screen logic with no framework | Client wrappers and stores | Styled screens |
| --- | --- | --- | --- |
| `uifn/sf/src/authfn/index.ts`, `uifn/sf/fixtures/authfn-*`, `uifn/sf/stories/authfn-*` | `authfn/client/src/` (`@authfn/client`) | `authfn/svelte/src/` (`@authfn/svelte`) | `authfn/svelte/src/ui/` (`@authfn/svelte/ui`) |
| `uifn/sf/src/billfn/index.ts`, `uifn/sf/fixtures/billfn-*`, `uifn/sf/stories/billfn-*` | `billfn/client/src/` (`@billfn/client`) | `billfn/svelte/src/` (`@billfn/svelte`) | `billfn/svelte/src/ui/` (`@billfn/svelte/ui`) |

The layers and the optional UIfn peer follow "Function UI packages" in [AGENTS.md](../../AGENTS.md); importing a
package root needs no UIfn.

## Retirement

Retire each AuthFn and BillFn prototype contract, with its fixtures, stories and mock client, after its replacement
stories reach parity. Until then they stay and keep resolving. The FileFn and PlugFn stories stay available.

## What the replacement screens need to know

`variantFixtures` and `errorFixtures` in the map hold the other answers and the failures, with the calls that return
them.

### AuthFn

- Envelopes are `{ ok, data | error, requestId }`.
- A pending second factor is an `AUTHFN_2FA_REQUIRED` error with `details.challengeId`, not a success.
  `completeTwoFactorChallenge` sets session cookies and returns no bearer token.
- Social sign-in with a `returnTo` ends in a redirect, not a client response, unless `callbackMode` is `'json'`. For
  a redirect, the host must list that target in the provider's `allowlistedReturnTo`, empty by default. The return URL
  carries a second factor as `authfnCode=AUTHFN_2FA_REQUIRED`, `challengeId` and `primaryMethod`, and a failure as
  `auth_error`, `auth_error_code`, `auth_provider` and `auth_request_id`. In the handoff-code flow
  (`handoffMode: 'session-token'` with a `handoffChallenge`) its fragment carries `token` and `handoff=code`; pass that
  token as `code` to `exchangeSocialHandoff`.
- The client rewrites `exchangeSocialHandoff` errors: a fixed message, and `details` keeps `status` and a few safe
  fields per code (`resetAt` for a rate limit, `field` for validation, the region and redirect fields of
  `AUTHFN_REGION_MISMATCH`, `redirectTo` when navigation is required).
- Password reset is `startPasswordReset`, then `completePasswordReset` with the code and new password. Do not call
  `verifyOtp` first: it spends the code. Completion ends existing sessions and returns none.
- To verify the signed-in user's own email, send `purpose: 'verify-email'` with `requireAccountHolder: true`. Without
  it, a code entered after the session expired is treated as a mailbox claim and can remove the password just set.
- When the host enables `accountLinking.passwordForAuthenticatedUser`, `signUpWithPassword` also adds a first
  password to the signed-in account with the same email. That email must be verified unless the host sets
  `requireExistingEmailVerified: false`.
- `listSessions`, `revokeSession`, `signOut`, the API key calls, `disconnectSocialAccount` and two-factor enroll,
  confirm and disable need a cookie session. Those that write also need the CSRF cookie, which the client reads with
  `cookieAccessor` and `cookiePrefix`. A bearer-only `signOut` answers `ok: true` with `revoked: false`.
- Revoking the current session (`currentSessionId`) signs this device out.
- `disconnectSocialAccount` takes only the provider, not an `oauthAccounts[].id`. The server also allows disconnecting
  the only way to sign in, which locks the user out: offer it only when `getAccountDetails` shows another one in
  `methods` (`password`, `emailOtp` or a second provider).
- `listApiKeys` also returns revoked and expired keys; check `revokedAt` and `expiresAt`. The `createApiKey` secret
  is shown once.
- The display name is `user.metadata.displayName` when set, else try `oauthAccounts[].profile.name`; both are
  optional. `user.metadata` holds what the app sent as the sign-up `profile`.

### BillFn

- Envelopes are `{ ok, data | error, meta }`.
- The router needs `auth.resolveSubject` for the subject-less calls in the map, or `auth.allowClientSubject` for
  trusted callers that send a subject.
- Select a plan by `priceId`: a plan can have several prices, so show each one's `currency`, `amount` (in minor
  units) and `interval`. `changeSubscription` accepts only a price of the subscription's provider. Features are the
  keys of `features` whose value is `true`.
- Mark a plan current from `entitlements.planKey` only while `entitlements.status` is not `inactive`. A grant
  (`entitlements.grant`) can supply a plan with no paid subscription.
- `getEntitlements` returns `subscription: null` for a new account and after a subscription ends (`canceled`,
  `expired` or `failed`). Its statuses also include `pending`, `grace` and `paused`, which the prototype lacks.
- A subscription canceled at period end has `autoRenew: false` and ends at `currentPeriodEnd` (`cancelAt` may be
  absent). Show `currentPeriodEnd` as a renewal date only while `autoRenew` is true.
- Pass the shown `subscription.id` as `subscriptionId` to change, cancel and resume. Without it BillFn acts on the
  account's most recently updated live subscription, which may not be the one on screen.
- For an Apple subscription, change and resume answer `requires_action` with a `manage-subscription` action, and so
  does cancel unless the host enables Advanced Commerce. Open Apple's subscription management.
- Change, cancel and resume can return `operationStatus: 'requires_action'` with a `clientAction` to carry out. A
  `redirect` may have no `url`; then read `metadata.action`. `contact-support` is a refused Dodo resume.
  `replacement-checkout` (a Dodo change) means the current subscription is set to cancel at `currentPeriodEnd` and the
  new plan needs its own checkout, which starts at once. When `metadata.effectiveAt` is `immediate`, start it now. When
  it is `next_renewal`, start it only after `currentPeriodEnd`, or two subscriptions run side by side.
- `verifyCheckout` can answer `ok: true` with `checkoutSession.status: 'failed'`. Check the status before showing
  success.
- A signed-out plans page calls only `getCatalog`; `getEntitlements` needs a subject.
- The server uses `createCheckout`'s `customer` only when it enables `checkout.allowClientCustomer`, and it checks
  return URLs against its origin policy.

Not screen actions, so not mapped: transport auth, region lookup, native and web handoff, the regional client, and
BillFn refund, sync and reconciliation.
