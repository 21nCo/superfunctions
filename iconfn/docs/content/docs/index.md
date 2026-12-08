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

## Install

```sh
npm install --save-dev @iconfn/cli @iconify-json/lucide
```

## Pages

- [@iconfn/core](/docs/core)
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
- [@iconfn/cli](/docs/cli)

Source: [iconfn on GitHub](https://github.com/21nCo/superfunctions/tree/dev/iconfn).
