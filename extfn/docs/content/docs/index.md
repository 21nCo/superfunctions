---
title: ExtFn
description: Code-first browser extension development for Chromium and Firefox.
---

ExtFn provides code-first configuration, runtime helpers, a Vite build pipeline, a CLI, and a thin Svelte adapter for browser extensions. It supports Chromium MV3 and Firefox MV3 targets, Chromium background service workers, Firefox background scripts, popup and options pages, Chromium side panels, and multiple anchored content modules.

The [getting-started guide](/docs/getting-started) walks through a config and the CLI. Read [runtime](/docs/runtime) for browser APIs and messaging, [content and background](/docs/content-and-background) for handler discovery and mounts, and [scan and package](/docs/scan-and-package) before distributing an extension.

**Status:** pre-1.0. `@extfn/core` 0.1.1, `@extfn/vite` 0.1.3, `@extfn/cli` 0.1.1 and `@extfn/svelte` 0.1.1 are on npm; minor releases can change the API. The CLI installs as `@extfn/cli`; there is no unscoped `extfn` package yet.

```sh
npm install @extfn/core @extfn/vite @extfn/cli
```

`@extfn/cli` needs Node `^18.17.0 || >=20.5.0`. `extfn dev` and `extfn build` run the Vite 5 that `@extfn/cli` installs, so the CLI workflow needs no Vite of your own. If you use the `@extfn/vite` plugin in your own Vite config instead, it works with Vite 5, 6 or 7 (Vite 7 needs Node `^20.19.0 || >=22.12.0`).

For DataFn sync in an extension, add `@datafn/extfn`; see [integrations](/docs/integrations).
