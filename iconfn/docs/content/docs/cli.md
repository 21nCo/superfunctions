---
title: "@iconfn/cli"
description: "Run the command-line interface for the IconFn build-time icon pipeline."
---

Run the command-line interface for the IconFn build-time icon pipeline. The examples use
the Lucide set, so install its `@iconify-json/lucide` package too.

```sh
npm install --save-dev @iconfn/cli @iconify-json/lucide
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
