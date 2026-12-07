# @iconfn/core

Load an IconFn JSON configuration and resolve icon data from locally installed Iconify packages.

```ts
import { loadConfig, resolveIcon } from "@iconfn/core";

const config = loadConfig("./iconfn.config.json");
const house = resolveIcon("lucide:house", { cwd: process.cwd() });
```

Install the icon sets you use, for example `npm install @iconify-json/lucide`. The CLI reports the installed version with `iconfn --version`.
