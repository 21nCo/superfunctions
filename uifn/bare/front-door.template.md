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
as a library installs only the controllers, not the CLI.

To render a controller, add the headless adapter for your framework (`@uifn/react`, `@uifn/svelte` or `@uifn/solid`),
or a styled `@uifn/components-*` package. The controllers' subpaths, such as `@uifn/core/primitives/select`, come from
`@uifn/core` itself: to import them, add `@uifn/core` next to `uifn` at the same version.

## Quick start

<!-- include ../core/README.md#usage -->

## Command line

<!-- include ../registry/README.md#commands -->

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
