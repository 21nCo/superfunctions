---
title: "IconFn"
description: "Generate typed icon components from installed Iconify sets."
---

IconFn is a build-time icon pipeline built on Iconify's open icon data.
Choose icons from your installed sets and generate typed React or Svelte components,
plain SVG files, or a sprite. IconFn records licenses and detects stale generated files.

Install the CLI and the icon sets you plan to use.

```sh
npm install --save-dev @iconfn/cli @iconify-json/lucide
```

Add an `iconfn.config.json` listing icon references and output targets. Run
`npx @iconfn/cli generate` to write the output, then commit the config, lockfile,
generated icons and notices. Run `npx @iconfn/cli generate --check` in CI to detect
drift, and `npx @iconfn/cli check` to find missing icon references in source files.

For programmatic configuration and icon resolution, install and import
`@iconfn/core`.

- [Configuration, commands and license policy](https://github.com/21nCo/superfunctions/blob/dev/iconfn/typescript/README.md)
- [CLI reference](https://github.com/21nCo/superfunctions/blob/dev/iconfn/cli/README.md)
- [Runnable examples](https://github.com/21nCo/superfunctions/blob/dev/iconfn/typescript/examples/README.md)
- [Technical specification](https://github.com/21nCo/superfunctions/blob/dev/iconfn/SPEC.md)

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

For the shell examples below, install the CLI using the [CLI installation guide](https://github.com/21nCo/superfunctions/blob/dev/iconfn/cli/README.md).

Run the command-line interface for the IconFn build-time icon pipeline.

```sh
npm install --save-dev @iconfn/cli
npx @iconfn/cli --help
```

Use [`@iconfn/core`](https://www.npmjs.com/package/@iconfn/core) to load
configuration and resolve icons from JavaScript or TypeScript.

Run these commands in the project that holds `iconfn.config.json` and its icon sets.

```sh
npx @iconfn/cli generate
npx @iconfn/cli generate --check
npx @iconfn/cli add lucide:arrow-right
npx @iconfn/cli search arrow --set lucide
npx @iconfn/cli list
npx @iconfn/cli diff
npx @iconfn/cli check
npx @iconfn/cli --version
```

Use `--config path` to select a configuration. `generate --check` compares the
committed output with the configuration and installed sets. `check` reports
missing and unused icon references in your source files.

See the [configuration and command reference](https://github.com/21nCo/superfunctions/blob/dev/iconfn/typescript/README.md)
for all options and the license policy.

## Install

```sh
npm install @iconfn/core @iconify-json/lucide
```

## Pages

- [Configuration and generation](/docs/configuration-and-generation)
- [License policy](/docs/license-policy)
- [Pick icons from installed sets](/docs/pick-icons-from-installed-sets)
- [Pin and compare installed sets](/docs/pin-and-compare-installed-sets)
- [Check icon usage in source files](/docs/check-icon-usage-in-source-files)
- [Component size and stroke](/docs/component-size-and-stroke)
- [Svelte target](/docs/svelte-target)
- [SVG sprites](/docs/svg-sprites)
- [Local SVG sets](/docs/local-svg-sets)
- [Runnable examples](/docs/runnable-examples)

Source: [iconfn on GitHub](https://github.com/21nCo/superfunctions/tree/dev/iconfn).
