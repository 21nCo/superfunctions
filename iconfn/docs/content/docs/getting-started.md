---
title: "Getting started"
description: "Install the CLI and an icon set, list your icons, generate components and use them."
---

## Install

Install the CLI and the Iconify sets you want to use. This guide uses Lucide:

```sh
npm install --save-dev @iconfn/cli @iconify-json/lucide
```

## List your icons

Create `iconfn.config.json` in your project. Each icon is a `prefix:name` reference from an installed set, and each target says what to generate and where:

```json
{
  "icons": ["lucide:house", "lucide:arrow-right"],
  "targets": [{ "framework": "react", "outDir": "src/icons", "importPath": "./icons/index.js" }]
}
```

Use `"framework": "svelte"` for Svelte 5.20 or later, `"svg"` for plain SVG files, or `"sprite"` for one SVG sprite. To find icon names, run `npx @iconfn/cli search arrow --set lucide`. To add one to the config, run `npx @iconfn/cli add lucide:arrow-left`.

## Generate

```sh
npx @iconfn/cli generate
```

This writes one typed component per icon to `src/icons`, with an `index.ts` that exports them all. It also writes `iconfn.lock.json` beside the config, and an `iconfn-licenses.json` file in the output directory that records each icon's set, version and license. IconFn refuses icons whose license is missing or non-commercial; see [License policy](/docs/license-policy).

Commit the config, the lockfile and the generated files.

## Use the components

Each reference becomes a PascalCase component named after its set and icon, so `lucide:house` becomes `LucideHouse`:

```tsx
import { LucideArrowRight, LucideHouse } from "./icons/index.js";

export function Nav() {
  return (
    <a href="/">
      <LucideHouse title="Home" size="md" />
      Home <LucideArrowRight size={20} />
    </a>
  );
}
```

`size` takes `"sm"`, `"md"`, `"lg"`, a number or a CSS length. Without a `title`, the icon is hidden from screen readers. See [Component size and stroke](/docs/component-size-and-stroke).

## Keep it in sync

In CI, fail the build when the generated files are stale or an icon used in your source isn't in the config:

```sh
npx @iconfn/cli generate --check
npx @iconfn/cli check
```

## Use it from code

`@iconfn/core` loads the same config and resolves icon data without generating files:

```sh
npm install @iconfn/core
```

```ts
import { loadConfig, resolveIcon } from "@iconfn/core";

const { config, configDir } = loadConfig("./iconfn.config.json");
const house = resolveIcon("lucide:house", { cwd: configDir });
// house.body is the SVG content; house.width and house.height give the viewBox size.
```

See [@iconfn/core](/docs/core) for the full API.
