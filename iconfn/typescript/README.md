# @iconfn/core

Load an IconFn JSON configuration and resolve icon data from locally installed Iconify packages.

```ts
import { loadConfig, resolveIcon } from "@iconfn/core";

const { config, configDir } = loadConfig("./iconfn.config.json");
const house = resolveIcon("lucide:house", { cwd: configDir });
```

Resolve relative output paths against `configDir`. If the config file is a symlink, `configDir` is the directory containing the file it points to.

Install the icon sets you use, for example `npm install @iconify-json/lucide`. The CLI reports the installed version with `iconfn --version`.

The license manifest records each icon set's published metadata, and the attribution notices use the set's author and license links when available. When redistributing icons, include any license text and notice files required by the upstream terms.

## Svelte target

Set a target's `framework` to `"svelte"` to generate typed Svelte components. The
Svelte target requires Svelte 5.20 or later. Icon components with SVG IDs use
Svelte's `$props.id()` to keep their references consistent between server output
and hydration.

Instances within one Svelte root get distinct IDs automatically. If you combine
independently server-rendered roots in one document, pass a distinct `idNamespace`
prop to the icons with SVG IDs in each root. Use the same value on the server and
client, for example `idNamespace="sidebar"` for icons in the sidebar root.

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
filenames such as `wordmark.svg` and `small-mark.svg`. IconFn lowercases names
and reports filenames that need renaming. It reports and skips symlinks,
subdirectories and other file types. If an SVG stylesheet and an inline style
set the same property, generation stops and names the file and property. Use
one declaration form for that property. SVG stylesheets support plain type,
class and ID selectors, combinations such as `path.icon`, descendant selectors
such as `g .icon`, and comma-separated lists of those selectors. Inline the
styles when generation reports an unsupported selector. Generation also reports
CSS escapes, `all` resets and `!important` declarations before writing output.

Declare a license for each set. Use `LicenseRef-*` for your own license terms.
The generated license manifest records the declared license and author. Set
`"monochrome": true` to use `currentColor` for a single opaque paint colour.
Multi-colour icons and gradients retain their colours.
