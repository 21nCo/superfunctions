# @iconfn/core

<!-- region:usage -->
Load an IconFn JSON configuration and resolve icon data from locally installed Iconify packages.

```sh
npm install @iconfn/core @iconify-json/lucide
```

```ts
import { loadConfig, resolveIcon } from "@iconfn/core";

const { config, configDir } = loadConfig("./iconfn.config.json");
const house = resolveIcon("lucide:house", { cwd: configDir });
```

Resolve relative output paths against `configDir`. If the config file is a symlink, `configDir` is the directory containing the file it points to.

Install the icon sets you use, for example `npm install @iconify-json/lucide`.
<!-- endregion:usage -->

For the shell examples below, install the CLI using the [CLI installation guide](../cli/README.md).

<!-- region:pipeline -->
## Configuration and generation

Put `iconfn.config.json` beside the icon sources and generated directories. The
[configuration schema](./schema/iconfn.config.schema.json) describes each field.

| Field | Meaning |
| --- | --- |
| `$schema` | Optional schema URL for editor validation and completion. |
| `icons` | Exact references in `prefix:name` form, named icons with `icon` and `name`, style families with `name`, `default`, and `variants`, or logical names with only `name`. |
| `iconSets` | App-defined artwork `mappings`, a `selected` set, a `default` set, and optional per-icon `overrides`. |
| `targets` | One or more output targets. Each has a `framework` (`react`, `svelte`, `svg`, or `sprite`) and an `outDir` inside the config directory. Optional `importPath` names the index import to check in source. |
| `check` | Source scan options. `include` provides project-relative globs, and `stringProps` names attributes holding icon references. |
| `spriteUrl` | Same-origin URL serving the generated sprite. Omit the fragment so IconFn can append each symbol name. |
| `allowLicenses` | Additional exact SPDX identifiers or expressions your project allows, subject to the policy below. |
| `custom` | Local sets keyed by prefix. Each set has a `dir`, `license`, and `author`, plus optional `monochrome` conversion. |

Run `npx @iconfn/cli generate` after editing the config. Commit the config, lockfile,
generated files and attribution notices. In CI, run `npx @iconfn/cli generate --check`
to detect stale files and `npx @iconfn/cli check` to spot missing icon references.
Use `--config` to select a different file, `--help` for command syntax and
`--version` for the installed CLI version.

Standalone SVGs and components rewrite references to IDs inside each icon.
Unresolved local fragments keep their names so the host document can supply the
definitions. The sprite keeps unresolved fragments isolated within its symbols.

## License policy

| License metadata | Generation policy |
| --- | --- |
| MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, CC0-1.0, Unlicense | Allowed by default. |
| CC-BY-3.0, CC-BY-4.0, OFL-1.1 | Allowed by default with attribution recorded. |
| CC-BY-SA, GPL, LGPL, MPL-2.0 and other declared terms | Require an exact `allowLicenses` entry. Compound expressions are matched as published. |
| Missing license identifiers, `NONE`, `NOASSERTION`, `unknown`, `unlicensed`, and non-commercial terms | Always refused. |
| Declared `LicenseRef-*` on a local set | Accepted with the declared author and attribution recorded. |

Each output directory contains `iconfn-licenses.json`, with one entry per icon
and its set, package, version, SPDX identifier, author, license links and
`attributionRequired` flag. `ICON-NOTICES.txt` lists the sets requiring
attribution. Generated artwork files also identify their source in comments.
When redistributing icons, include the license text and notices required by the
upstream terms. IconFn reports license metadata as published by each set. It
does not provide legal advice.

IconFn can recognize some published license titles and individual terms in a
compound SPDX value for diagnostics. Confirm a title with the set maintainer
and use the published SPDX identifier. Approval for a compound value uses the
full published value in `allowLicenses`.

## Pick icons from installed sets

```sh
npx @iconfn/cli search arrow --set lucide --limit 10
npx @iconfn/cli add lucide:arrow-left lucide:arrow-right
npx @iconfn/cli add lucide:arrow-up --name ScrollToTop --generate
npx @iconfn/cli list --json
```

Search looks at icon and alias names, categories and tags in local Iconify
packages. It ranks exact names first, followed by prefixes, substrings and
category or tag matches. Within each rank, names sort alphabetically. The
default limit is 20.

Add checks the icon and its license, sorts the configured icons by reference
and skips duplicates. It only generates files when you pass `--generate`.
Use `--name` with one icon to set its component name. All three commands
accept `--config path` to resolve sets and configured icons from that project.
When the config path is a symlink, `add` updates the file it points to.

The [CLI output schema](./schema/cli-output.schema.json) describes the JSON
contract for `search --json` and `list --json`. Search returns `results` with
each icon's reference, set name and license category. List returns `sets`
with each installed set's version, count of primary icons and license, and
`configuredIcons` with each configured reference and component name. Missing
license metadata is represented by `null`.

## Pin and compare installed sets

Commit `iconfn.lock.json` alongside your config. The first `iconfn generate`
creates it with each configured set's package and exact version, plus a
SHA-256 hash of each configured icon's normalized SVG body and its viewBox
dimensions. Configs in the same directory share the file, with a snapshot
under each config's filename. Local SVG sets use a `local:<prefix>` package
label and a `local` version. Their body hashes
still track changes to the artwork.

After upgrading an installed set, preview the changes and regenerate:

```sh
npx @iconfn/cli diff
npx @iconfn/cli diff --json
npx @iconfn/cli generate --update-lock
```

Diff reports added, removed and changed configured icons. Remove or replace a
configured icon if its new set version no longer contains it. A version-only
change with identical bodies and dimensions reports no icon changes. Diff leaves files
untouched and accepts `--config path`. The JSON output uses the CLI schema
and returns the sorted `added`, `removed` and `changed` reference lists.

Plain generation and `iconfn generate --check` fail with exit code 2 if a
configured set differs from its pin. In CI, `--check` also reports stale
output or a missing or outdated lock without writing files. Pass
`--update-lock` on its own to accept a new version after checking the diff.

IconFn records an update as pending in the lock until it finishes writing the
outputs. If generation stops, `diff` reports the pending update on stderr.
Retry `generate` to finish it. If a write failure restored the previous pins
and the installed sets still differ, check the diff and rerun
`generate --update-lock`.

A local SVG is validated and imported from the same file snapshot.

## Check icon usage in source files

Run `iconfn check` in CI to find missing icons. Set each target's `importPath`
to the exact module specifier used to import from its generated index, such
as `"$lib/icons"`. The check compares that specifier as written in the app.

```json
{
  "icons": ["lucide:house", "lucide:arrow-right"],
  "targets": [
    { "framework": "svelte", "outDir": "src/lib/icons", "importPath": "$lib/icons" },
    { "framework": "sprite", "outDir": "static/icons" }
  ],
  "check": {
    "include": ["src/**/*.{ts,tsx,js,jsx,svelte}"],
    "stringProps": ["icon"]
  }
}
```

By default, the check scans `src/**/*.{ts,tsx,js,jsx,svelte}`. Use project-relative
`check.include` globs with forward slashes to select other files. For Svelte
sources, use the Svelte compiler installed in the project. The check recognises
named index imports and re-exports, direct named CommonJS accesses and destructuring for static string specifiers,
and sprite `Icon` names such as `name="lucide-house"`
or `name={'lucide-house'}`, and references such as `icon="lucide:house"`
when their prop names are in `check.stringProps`. When `name` is a configured
string prop, a `prefix:name` literal uses that check, and a kebab-case name on
`<Icon>` still uses the sprite check. Import the sprite wrapper via its
relative path, or via the configured sprite directory alias followed by
`/Icon`, `/Icon.js`, `/Icon.jsx`, `/Icon.tsx`, or `/Icon.svelte`. When
`importPath` names an explicit index filename,
the wrapper is its sibling. An extensionless `/index` can identify either
the directory or the index. Relative wrapper paths are matched from the
source file to the configured output directory. The check follows the local name of these imports,
ignores an `Icon` imported from another module, and reports a usage in a
shadowing scope as unknown. Comments and strings outside the
supported usages are ignored. A dynamic import of a configured specifier is
unknown, including a specifier formed from string literals. A TypeScript
`import icons = require(...)` is unknown for a configured specifier in executable TypeScript.
Imports in ambient declarations are ignored.
A spread can
be unknown when another tag using the same component binding in the same file
explicitly supplies one of the configured icon props.

Missing uses fail with exit code 1. Unused configured icons are reported by
reference, or by family name for a style family. Unused icons also fail with
`--unused-fail`. When a name cannot be resolved
statically, the check reports an unknown usage and avoids claiming icons are
unused. Pass `--config path` to select a config. `--json` returns `missing`,
`unused` and `unknown` using the published CLI schema. Missing and unknown
entries include the project-relative file, one-based line and usage kind.

## Component size and stroke

React and Svelte icons, including the sprite `Icon` components, accept `size="sm"`,
`size="md"`, or `size="lg"`. These use the `--uifn-icon-size-*` CSS properties
with fallbacks of `0.875rem`, `1rem`, and `1.25rem`. Numeric sizes and CSS lengths
still work, the default is `1em`, and explicit `width` and `height` take precedence.

Icons with a `currentColor` stroke also accept `stroke="regular"` or `stroke="strong"`.
These use `--uifn-icon-stroke-regular` and `--uifn-icon-stroke-strong`, with fallbacks
of `1.75` and `2.25`. Stroke tokens override literal stroke widths in eligible icons.
In single-artwork icons, a root width that you set with `strokeWidth` in React or
`stroke-width` in Svelte takes precedence over the token. Every path that inherits
its width from the root uses your value, including paths revealed by host CSS.
Literal widths authored on individual paths still follow the token. When a visible
path already uses the token, this includes literal widths on fixed-colour paths in
the same icon. In style variants and sprites, the token takes precedence over a
root width.
Icons without a `currentColor` stroke ignore the tokens. Width expressions such
as `calc()` keep their authored values. The fallbacks work without installing UIfn.
Single-artwork React and Svelte icons can apply tokens to eligible
`currentColor` strokes through nested local `use` references. This includes
geometry revealed by host CSS and display animations that target their own
element. Fixed-colour copies, mask geometry, and inherited width expressions
keep their widths. A caller-supplied `style` disables the revealed stroke token.

Some icons get no stroke token at all. Every width stays as authored, and
`stroke="regular"` and `stroke="strong"` do not change it. This happens when the
SVG's own markup displays no `currentColor` stroke, two or more stroked shapes
inherit their width, and the artwork has any of these:

- A `use` that does not point directly at a shape in `defs`, such as one that
  reaches its shape through a group, a symbol or another `use`.
- A mask, clip path, gradient or symbol.
- A group inside `defs`.

Other complex artwork can also lose the token. For this check, a stroke is hidden
only by `display: none` in the SVG itself, as an attribute or an inline style.
`visibility`, `opacity` and host CSS do not hide it. A `currentColor` `use` of an
ID that is not in the SVG counts as displayed. Hidden shapes and fixed-colour
shapes count towards the two, and so does each `use` copy of a shape. Shapes
inside masks or clip paths, and unused definitions, do not count.

Style variants and sprites determine token eligibility from visible artwork.

## React imports in Next.js

Set `extensionlessImports` to `true` on the React target in `iconfn.config.json`
if your app builds the generated TypeScript source with Next.js Turbopack.

```json
{
  "icons": ["lucide:house"],
  "targets": [{ "framework": "react", "outDir": "src/icons", "importPath": "./icons", "extensionlessImports": true }]
}
```

Rerun `iconfn generate`, then use named imports from the generated barrel, such
as `import { LucideHouse } from "./icons"` inside `src`. Set `importPath` to the
specifier your app uses so `iconfn check` counts these imports. With
`extensionlessImports` omitted or `false`, IconFn emits `.js` specifiers for
TypeScript projects that compile the generated files to Node-compatible
JavaScript.

## Svelte target

Set a target's `framework` to `"svelte"` to generate typed Svelte components. The
Svelte target requires Svelte 5.20 or later. Icon components with SVG IDs use
Svelte's `$props.id()` to keep their references consistent between server output
and hydration.

Instances within one Svelte root get distinct IDs automatically. If you combine
independently server-rendered roots in one document, pass a distinct `idNamespace`
prop to the icons with SVG IDs in each root. Use the same value on the server and
client, for example `idNamespace="sidebar"` for icons in the sidebar root.

## App icon names

Use a name-only entry to keep the same component import or sprite name when
changing sets. IconFn looks up the name in `overrides`, then the `selected`
set, then the `default` set. Both sets must be declared in `mappings`.
Each mapping supplies an exact reference or a style family with `default`
and `variants`. A winning entry supplies the entire icon or family.

```json
{
  "icons": [{ "name": "Bookmark" }, "lucide:house"],
  "iconSets": {
    "selected": "solar",
    "default": "lucide",
    "mappings": {
      "lucide": { "Bookmark": "lucide:bookmark" },
      "solar": { "Bookmark": "solar:bookmark-outline" }
    }
  },
  "targets": [{ "framework": "react", "outDir": "src/icons" }]
}
```

Change `selected` and rerun `iconfn generate` to update the artwork, lock and
license files. Exact entries such as `lucide:house` keep their configured
references. If a logical name has no mapping, generation reports the name
and its position in `icons`.

In the SDK, `loadConfig` exposes resolved entries through the existing
`IconFnConfig` type. Use `loadDeclaredConfig` to read the original names and
set mappings as `DeclaredIconFnConfig`.

## Style families

Name a family once and map each supported style to its exact local icon ID.
The default must be a key in `variants`.

```json
{
  "name": "Bookmark",
  "default": "outline",
  "variants": {
    "outline": "ph:bookmark",
    "solid": "ph:bookmark-fill",
    "duotone": "ph:bookmark-duotone"
  }
}
```

React and Svelte generate one `Bookmark` component that accepts the family's
typed `variant` prop. Use `<Bookmark variant="solid" />` for the filled artwork
or omit `variant` for the default. The sprite wrappers accept the same variant
with `<Icon name="bookmark" variant="solid" />`. All variants share one sheet.

For an icon directly inside a native `button`, set `hoverVariant` to preview
artwork on mouse hover or keyboard focus. Set `activeVariant` for a held press
or `aria-pressed="true"` on the button. The active artwork takes precedence, and
the base artwork is used at rest. React, Svelte, and both sprite wrappers use
the same props. Load the generated `iconfn-interaction.css` once from any of
these targets, for example by importing it in the app entry point. The CSS
swaps states immediately, keeps the button's existing accessible name, and
shares the same generated sprite.
If the app defines a CSS layer order, list `iconfn-layout` before any layers
that set icon widths, heights, or aspect ratios.

The default symbol keeps the plain ID `bookmark`. Other symbols use IDs such
as `bookmark--solid`, with the viewBox taken from that variant's artwork.
The standalone SVG target exports the default artwork. Every variant is
included in the pin and license manifests.

## Duotone secondary color

For supported Phosphor duotone and Solar bold/line duotone artwork, set
`--iconfn-secondary-color` on an icon or an ancestor to change only its
secondary layer. The fallback follows the icon's existing paint, and the artwork
keeps its original opacity. This works on exact entries and style families, including
same-origin external sprites. Artwork outside the supported set structures
keeps its authored paint.

## SVG sprites

Generate one SVG with a symbol for every configured icon and companions for
React and Svelte 5.

```json
{
  "icons": ["lucide:arrow-right", "ph:heart-fill"],
  "targets": [{ "framework": "sprite", "outDir": "./generated/sprite" }],
  "spriteUrl": "/assets/icons.svg"
}
```

Serve the generated `sprite.svg` at `spriteUrl`. Use a relative path or an
absolute HTTP(S) URL on the same origin as your app. The default `./sprite.svg`
resolves relative to the page. Omit the fragment from `spriteUrl` so the component
can append the symbol fragment.

In React, import `{ Icon }` from `./generated/sprite/Icon`. In Svelte, import the
default component from `./generated/sprite/Icon.svelte`. Both use the names in
the `IconName` type exported by `./generated/sprite/index`. In a Svelte-only
project with a broad TypeScript include, add `generated/sprite/Icon.tsx` to the
`tsconfig.json` excludes. Svelte uses `class` when both `class` and `className`
are provided.

```ts
import { createElement } from "react";
import { Icon } from "./generated/sprite/Icon";

const next = createElement(Icon, { name: "lucide-arrow-right", size: 24, title: "Next" });
```

Names use the kebab-case form of each configured component name. Each symbol
keeps its own viewBox and scope for internal fragment references. A custom
component `viewBox` controls framing and clipping while preserving the
symbol's dimensions. Pass a title for a named icon or omit it for a decorative icon. `iconfn generate --check` checks the
sprite, component files and license manifest.

## Local SVG sets

Install `@iconify/tools` 5.0.14 or later in the 5.x series to generate icons from a
local folder. IconFn loads it when the configuration defines a custom set.

```json
{
  "icons": ["brand:wordmark"],
  "custom": {
    "brand": {
      "dir": "./icons/brand",
      "license": "LicenseRef-ExampleBrand",
      "author": "Example Brand"
    }
  },
  "targets": [{ "framework": "svg", "outDir": "./generated/icons" }]
}
```

Choose a prefix that is unused by your installed `@iconify-json` sets and
`@iconify/json`. Keep regular SVG files directly in a folder inside the config
directory. Use a separate folder for generated output. Icon names come from
filenames such as `wordmark.svg` and `small-mark.svg`. IconFn lowercases names.
An invalid SVG filename stops generation and reports a suggested name. It skips symlinks,
subdirectories and other file types. Use inline styles on the SVG elements.
A root-level `<style>` can set `fill` and `stroke` using a single type, class,
or ID selector or a compound such as `path.mark.highlight`. Rules honor
specificity and source order. Inline declarations take precedence. Use
named colors, hex colors, `currentColor`, `inherit`, or `none`. Inline any
stylesheet using combinators, attribute selectors, selector lists, at-rules,
or other unsupported CSS before importing.
Comments inside an overlapping inline paint declaration are unsupported.
IconFn accepts declarations that the importer can preserve
as supported SVG attributes on that element, such as `fill`,
`stroke` and `opacity`. For properties such as `paint-order`, use the SVG
attribute directly. CSS escapes, `all` resets and `!important` declarations
are unsupported, as are inline CSS characters that change length when lowercased.
Use default root viewport fitting (`xMidYMid meet`). Adjust the source viewBox and
geometry if the original uses a different fit. Keep dimensions and metadata on the root and put presentation
attributes such as `paint-order` and `transform-origin` on the elements they
affect. When the root has direct definitions such as a mask, put all paint
declarations on the affected elements so they keep their colours during import.

Declare a license for each set. Use `LicenseRef-*` for your own license terms.
The generated license manifest records the declared license and author. Set
`"monochrome": true` to use `currentColor` for a single opaque paint colour.
Multi-colour icons and gradients retain their colours. A line, a local reference
to a line, or a path made of one straight segment can have a stroke without
painting a fill. Open paths that enclose an area still contribute their fill.

## Runnable examples

The [examples](./examples/README.md) cover named React and Svelte imports,
plain SVG assets, and the sprite wrappers. Import named components from the React
or Svelte output's `index.ts`. Serve the SVG files as assets or import their markup
from the SVG index. React components forward `ref` to the SVG element. Icons
with internal IDs need React 18 or later for `useId()`. Svelte requires 5.20 or later.

Components accept ordinary SVG attributes and support React `className` and
Svelte `class`. The component owns its SVG body and title. Provide a `title`
to name the icon and set `role="img"`. Without `title`, the component forces
`aria-hidden="true"` and `focusable="false"` and omits the tab index, even when
the caller supplies `aria-label` or requests a tab stop.

The [specification](../SPEC.md) describes supported inputs, generated files and
command exit codes. Bundler plugins, Vue and other framework targets, icon fonts,
a catalog page, a Python port and a Super Console integration are later work.
<!-- endregion:pipeline -->
