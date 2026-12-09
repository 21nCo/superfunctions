---
title: "@iconfn/core"
description: "Load an IconFn JSON configuration and resolve icon data from locally installed Iconify packages."
---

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

To run the CLI commands in these pages, see [@iconfn/cli](/docs/cli).
