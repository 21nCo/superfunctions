---
title: "IconFn"
description: "Generate typed icon components from installed Iconify sets."
---

IconFn is a build-time icon pipeline built on Iconify's open icon data. Pick icons from the sets you have installed and generate typed React or Svelte components, plain SVG files, or a sprite. IconFn records each icon's license and catches stale generated files in CI.

**Status:** pre-1.0. `@iconfn/cli` 0.1.0 and `@iconfn/core` 0.1.0 are on npm; minor releases can change the config and commands. Run the CLI as `npx @iconfn/cli`: there is no unscoped `iconfn` package yet.

```sh
npm install --save-dev @iconfn/cli @iconify-json/lucide
```

Start with [Getting started](/docs/getting-started). The full [specification](https://github.com/21nCo/superfunctions/blob/dev/iconfn/SPEC.md) is on GitHub.
