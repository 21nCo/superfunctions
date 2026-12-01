# uifn

<!-- include ../README.md#intro -->

## Install

```bash
npm install uifn
npx uifn list
```

`import ... from "uifn"` gives uifn's framework-agnostic behavior controllers (`@uifn/core`). The `uifn` command runs
uifn's registry CLI, which installs components into your project as source, at exactly this package's version: the copy
installed in the project when there is one, or else one npm fetches the first time, as `npx` would. Installing `uifn`
as a library installs only the controllers, not the CLI. The controllers support Node 20 to 24; the `uifn` command
needs Node 20 to 22 (`@uifn/registry` on its own runs on Node 18 to 22).

To render a controller, add the headless adapter for your framework (`@uifn/react`, `@uifn/svelte` or `@uifn/solid`),
or a styled `@uifn/components-*` package. The controllers' subpaths, such as `@uifn/core/primitives/select`, come from
`@uifn/core` itself: to import them, add `@uifn/core` next to `uifn` at the same version.

## Quick start

<!-- include ../core/README.md#usage -->

## Command line

<!-- include ../registry/README.md#commands -->

## Upgrading from uifn 0.0.1

`uifn` 0.0.1 shipped uifn's earlier behavior API under the bare name. From 0.0.4, `uifn` re-exports `@uifn/core` at the
same version, whose controller contract replaced that API without compatibility shims:

- Most `createX` constructors became controller factories, for example `createSelect` became
  `createSelectController`; `createAvatar` and `createSeparator` became the `AvatarContract` and `SeparatorContract`
  contracts. The [migration guide](../core/MIGRATION.md) lists every replacement.
- The `uifn/primitives/*` and `uifn/utils/*` subpaths are gone. Import from `uifn`, or add `@uifn/core` at the same
  version for its own subpaths.
- `uifn` is now ESM-only. From CommonJS, use a dynamic `import("uifn")` inside an async function, or add
  `@uifn/core` at the same version as a direct dependency and `require("@uifn/core")`.
- To stay on the old API, pin `npm install uifn@0.0.1`.

## Documentation

- [uifn overview, package graph and verification](../README.md)
- [Controllers and overlay contracts](../core/README.md)
- [Registry, trust root and source installs](../registry/README.md)

## Packages

`uifn` is the front door; the scoped packages remain for installing one part.

| Package | What it is |
| --- | --- |
| `uifn` | The behavior controllers as `import "uifn"`, and the `uifn` command |
| `@uifn/core` | The framework-agnostic controllers that `uifn` re-exports, at the same version |
| `@uifn/registry` | The signed registry and source installer that `npx uifn` runs, at the same version |
| `@uifn/dom` | The owned browser-service layer |
| `@uifn/adapter-kit` | The shared binding and conformance contract for adapters |
| `@uifn/react`, `@uifn/svelte`, `@uifn/solid` | Headless framework adapters |
| `@uifn/tokens`, `@uifn/theme`, `@uifn/recipes`, `@uifn/theme-tailwind` | Tokens, themes, part recipes and the Tailwind integration |
| `@uifn/components` | Framework-neutral styled contracts, CSS, recipes and metadata |
| `@uifn/components-react`, `@uifn/components-svelte`, `@uifn/components-solid` | Styled framework components |
| `@uifn/storybook` | Storybook integration and documentation tooling |

## License

MIT
