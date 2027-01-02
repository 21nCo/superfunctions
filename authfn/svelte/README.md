# AuthFn for Svelte

Import the AuthFn stores and Svelte context helpers from `@authfn/svelte`.
This entry uses `@authfn/client` and Svelte and works without UIfn.

## Two-factor enrollment

`createAuthFnTwoFactorEnrollmentStore(client)` runs two-factor enrollment, from
requesting a secret to showing the recovery codes. It renders nothing itself.

- The store value is `{ step, pending, error, mayBeEnabled }`. It never holds
  the secret or the recovery codes.
- `start()` requests a secret, and `confirm(code)` checks a code from the
  authenticator app. `acknowledgeRecoveryCodes()` drops the recovery codes once
  the user has saved them.
- `getSetup()` returns the secret in the `confirm` step, and
  `getRecoveryCodes()` returns the codes in the `recovery-codes` step.
- `mayBeEnabled` means that the server may have turned two-factor on although
  the user may not have the recovery codes. Tell the user to keep the
  authenticator entry.

Call `abandon()` whenever the signed-in account changes, also when another tab
changes it. Until the app does, codes already on the screen for the earlier
account stay there, and codes already requested for it can still appear within
the length of one request.

## Experimental UI entry

`@authfn/svelte/ui` is reserved for AuthFn screens. It currently exports no
components. Svelte apps using this entry should use Svelte `>=5.20.0 <6`
and install `@uifn/components-svelte` within `>=0.0.33 <0.1.0`. Version
`0.0.33` requires Node.js `>=20 <23`.
For styled screens, install the matching `@uifn/components` version directly
and import `@uifn/components/styles.css` in the app.

## Development

Use Node.js 22 to build and test the adapter from source. It satisfies the
requirements of both the Svelte packager's dependency tree and the pinned
UIfn development dependency.
