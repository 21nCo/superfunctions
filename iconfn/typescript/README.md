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
