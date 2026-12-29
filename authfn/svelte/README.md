# AuthFn for Svelte

Import the AuthFn stores and Svelte context helpers from `@authfn/svelte`.
This entry uses `@authfn/client` and Svelte and works without UIfn.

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
