# IconFn pipeline specification

IconFn is a build-time generator over installed Iconify data and local SVG sets.
It emits the requested icons as source files or SVG assets. The generated
components render embedded SVG markup. Sprite components reference a same-origin
asset served by the consuming application.

## Packages and inputs

The `iconfn` package exports the configuration and resolution SDK and launches the
matching CLI. The scoped SDK and CLI have the same version. Install the icon sets
the project uses, such as `@iconify-json/lucide`. IconFn looks for dedicated
`@iconify-json/<prefix>` packages and the aggregate `@iconify/json` package from
the project. It resolves icon names and aliases from the installed data.

Configuration is JSON and follows the [published schema](typescript/schema/iconfn.config.schema.json).
`icons` selects `prefix:name` references and can set explicit PascalCase names.
`targets` selects the framework and output directory. Output paths resolve within
the config file's directory. The `custom` map declares SVG folders with their
license and author. Install the optional Iconify SVG tools when generating local
sets. Local SVG styles must be on the elements that use them.

## Generation and verification

1. Read and validate the configuration, then resolve each requested icon and its
   set metadata from the project.
2. Check the license policy and validate SVG bodies before generating any target.
   Generated references use scoped SVG IDs where needed. External references and
   unsupported SVG elements or properties are rejected.
3. Generate target files, per-icon license entries and attribution notices.
   Record the exact resolved sets and per-icon hashes in `iconfn.lock.json`.
4. Compare generated files and pins in `generate --check`. After a deliberate
   upgrade, use `diff` and then `generate --update-lock` to accept the new sets.

Different configurations in one directory have separate lock snapshots. Inputs
and generated directories have distinct paths. `check` scans configured source
globs, comparing named imports, literal sprite names and configured string props
with the configured icons. Dynamic references report as unknown.

## Targets

| Target | Output | Usage |
| --- | --- | --- |
| `react` | Typed components and a named index | Import individual components in React and bundle the generated source with the application. |
| `svelte` | Svelte 5 components and a named index | Import individual components. Svelte 5.20 or later keeps internal SVG IDs consistent across rendering and hydration. |
| `svg` | One standalone SVG per icon and a named index of SVG strings | Serve the SVG files as assets or import the markup from the index. |
| `sprite` | `sprite.svg`, a named symbol index and React and Svelte wrappers | Serve the sprite from a same-origin URL and pass a generated symbol name to `Icon`. |

Component size defaults to `1em` and accepts numeric sizes, CSS lengths and UIfn
size tokens. Eligible stroke icons accept UIfn stroke tokens with CSS fallbacks.
Explicit dimensions and native SVG props remain available. A title gives the
icon a name and image role. An icon without a title is decorative.

## Licensing and command results

The [license policy](typescript/README.md#license-policy) determines whether an
icon may be generated and when attribution is recorded. Each target includes
`iconfn-licenses.json` and `ICON-NOTICES.txt`. IconFn reports published license
metadata. It does not provide legal advice.

Exit code `0` means the command succeeded. Exit code `1` means generated files
are stale, required source icons are missing, or `check --unused-fail` found
unused icons. Exit code `2` means the command or input could not be processed.
The [CLI output schema](typescript/schema/cli-output.schema.json) defines the
machine-readable output for `search`, `list`, `diff` and `check`.

The [examples](typescript/examples/README.md) show the four supported targets.
