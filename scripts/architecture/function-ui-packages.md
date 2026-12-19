# Function UI packages

How a Superfunction ships end-user screens (sign-in, API keys, billing and the like). Owner decision, Dec 19, 2026. The short rules are in the repository `AGENTS.md`; this page has the details.

## One package per framework

A function ships one package per framework, for example `@authfn/svelte`. There are no separate "screens" packages. Ready-made screens live under the `./ui` subpath of that same package (`@authfn/svelte/ui`).

UIfn is an **optional peer dependency**, and it loads only through `./ui`. An app that imports only the client wrappers (`@authfn/svelte`) installs and bundles no UI code.

## Three layers

1. **Headless client and stores.** The function's client package and its framework wrappers (`@authfn/client`, `@authfn/svelte`). No markup, no UIfn.
2. **Framework-neutral screen logic.** State, actions and validation for each screen, in the function's client or core package. Any UI can use it, including an app's own components.
3. **Styled screens.** Components under `<fn>/<framework>/src/ui/`, built on UIfn components and exported as `./ui`.

Screens read their look only from UIfn semantic tokens and CSS variables (`--uifn-*` for colour, shape, typography and space). They never hard-code a colour or size where a `--uifn-*` token exists, so each app's UIfn theme carries over. An app that does not use UIfn sets the variables itself, or uses layer 2 with its own components. React and Solid screens build on the UIfn React and Solid component packages.

## While UIfn is 0.x

- Peer ranges are explicit (for example `"@uifn/components-svelte": ">=0.0.33 <0.1.0"`), not `*`.
- `./ui` is marked experimental in the package README and the function's docs until the UIfn proof gate (21N-19) passes.
- Reuse the `@uifn/sf` contracts for function-backed patterns instead of defining new ones.

## Example layout

```json
{
  "name": "@authfn/svelte",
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
    "@uifn/components-svelte": "0.0.33"
  }
}
```

- `dependencies` never lists any `@uifn/*` package.
- Every import of `@uifn/*` sits under `src/ui/`; the root entry never reaches it.
- Tests and stories may use UIfn as a dev dependency.
