# Function UI packages

How a Superfunction ships end-user screens (sign-in, API keys, billing and the like). Owner decision, Dec 19, 2026. The short rules are in the repository `AGENTS.md`; this page has the details.

## One package per framework

A function ships one package per framework, for example `@authfn/svelte`. There are no separate "screens" packages. Ready-made screens live under the `./ui` subpath of that same package (`@authfn/svelte/ui`).

UIfn is an **optional peer dependency**, and it loads only through `./ui`. An app that imports only the client wrappers (`@authfn/svelte`) needs no UIfn install and bundles no UI code: the published tarball carries the screen files, but the root entry never imports them.

The rule covers a function's end-user screens (sign-in, API keys, billing and the like). A package that already ships screens another way, such as mdfn's `components-*` packages, keeps its layout until a named issue migrates it.

## Three layers

1. **Headless client and stores.** The function's client package and its framework wrappers (`@authfn/client`, `@authfn/svelte`). No markup, no UIfn.
2. **Framework-neutral screen logic.** State, actions and validation for each screen, in the function's client or core package. Any UI can use it, including an app's own components.
3. **Styled screens.** Components under `<fn>/<framework>/src/ui/`, built on UIfn components and exported as `./ui`.

Screens read their look only from UIfn semantic tokens and CSS variables (`--uifn-*` for colour, shape, typography and space). They never hard-code a colour, shape, typography or space value that a `--uifn-*` token covers; a value with no token is a named local constant. Each app's UIfn theme therefore carries over. The variables are theme overrides, not a replacement for the components: an app that adds `./ui` installs every optional UIfn peer the screens import (each within its documented range) and `@uifn/components` directly (at the version the UIfn component peer requires) (so the stylesheet resolves under pnpm's isolated layout) and imports the UIfn stylesheet (`@uifn/components/styles.css`). An app that does not use UIfn uses layer 2 with its own components instead. React and Solid screens build on the UIfn React and Solid component packages.

## While UIfn is 0.x

- Peer ranges are explicit (for example `"@uifn/components-svelte": ">=0.0.33 <0.1.0"`), not `*`.
- `./ui` is marked experimental in the package README and the function's docs until the UIfn proof gate (21N-19) passes.
- Reuse the `@uifn/sf` contracts for function-backed patterns instead of defining new ones. Every `@uifn/*` package a screen imports directly, `@uifn/sf` included, is both an optional peer with an explicit range (a prerelease-compatible one for `@uifn/sf`, which is `0.1.0-experimental.x`) and a dev dependency, like `@uifn/components-svelte` in the example.

## Example layout

The layout is illustrative: `@authfn/svelte` does not ship `./ui` yet, and the names show the target shape. The JSON shows the fields to merge into an existing manifest. Keep its `version` and `type` (the release tooling compares `version` with the tag), and keep `files` limited to published output, adding an exclusion for test files under `dist` when the build copies them (see the build bullet below).

```json
{
  "name": "@authfn/svelte",
  "scripts": {
    "build": "svelte-package -i src -o dist",
    "typecheck": "svelte-check --tsconfig ./tsconfig.json"
  },
  "exports": {
    ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
    "./ui": { "types": "./dist/ui/index.d.ts", "svelte": "./dist/ui/index.js", "default": "./dist/ui/index.js" }
  },
  "peerDependencies": {
    "@authfn/client": "0.6.2",
    "svelte": "^5.0.0",
    "@uifn/components-svelte": ">=0.0.33 <0.1.0"
  },
  "peerDependenciesMeta": {
    "@uifn/components-svelte": { "optional": true }
  },
  "devDependencies": {
    "@sveltejs/package": "^2.5.8",
    "svelte-check": "4.7.6",
    "@uifn/components-svelte": "0.0.33"
  }
}
```

- A Svelte package that gains `./ui` switches its build from `tsc` to `svelte-package` and its typecheck to `svelte-check`, as `@uifn/components-svelte` does, because `tsc` neither compiles nor copies `.svelte` files. Add `@sveltejs/package` and `svelte-check` as dev dependencies with the switch, and keep tests and stories out of the published package, because `svelte-package` processes the whole input tree: either exclude their `dist` paths in `files` (for example `"!dist/**/__tests__/**"`), or move them and update the test runner's discovery to match.
- UIfn's Svelte components need Svelte `>=5.20 <6`. Keep the package's existing `svelte` peer range for headless consumers and document the higher minimum for `./ui`.
- `dependencies` never lists any `@uifn/*` package.
- Every import of `@uifn/*` in published code sits under `src/ui/`; the root entry never reaches it.
- Tests and stories may use UIfn as a dev dependency.

<!-- Temporary line for a check test. This branch is never merged. -->
