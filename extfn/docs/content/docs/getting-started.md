---
title: Getting started
description: Install ExtFn, define an extension, then develop, build, scan and package it.
---

Install the packages:

```sh
npm install @extfn/core @extfn/vite @extfn/cli
```

`@extfn/cli` needs Node `^18.17.0 || >=20.5.0`. `extfn dev` and `extfn build` run the Vite 5 that `@extfn/cli` installs, so the CLI workflow needs no Vite of your own. If you use the `@extfn/vite` plugin in your own Vite config instead, it works with Vite 5, 6 or 7 (Vite 7 needs Node `^20.19.0 || >=22.12.0`).

Create `extfn.config.ts` and default-export `defineExtension(...)`. Configure one or more targets and a background service worker. Add page surfaces and content scripts as needed:

```ts
import { defineExtension } from "@extfn/core";

export default defineExtension({
  name: "Example Extension",
  version: "0.1.0",
  targets: ["chromium-mv3", "firefox-mv3"],
  background: { serviceWorker: "./src/background/index.ts" },
  popup: { entry: "./src/popup.html", title: "Example Extension" },
});
```

The CLI is the workflow entry point. Choose one target for `dev` when the config has multiple targets. Production `build` handles all configured targets by default.

```sh
npx extfn dev --config extfn.config.ts --target chromium-mv3 --no-open
npx extfn build --config extfn.config.ts
npx extfn scan --config extfn.config.ts
npx extfn package --config extfn.config.ts
```

Development emits an unpacked extension at `dist/<target>-dev`; production builds emit `dist/<target>`. `package` always rebuilds the selected targets, scans by default, and emits `.zip` for Chromium or `.xpi` for Firefox. Loading an unpacked extension into Firefox remains manual even when `--open` launches `about:debugging`. See [CLI workflow](/docs/cli) and the [vanilla example](https://github.com/21nCo/superfunctions/tree/dev/extfn/examples/vanilla-messaging-demo).
