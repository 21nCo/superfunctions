---
title: ExtFn
description: Build, scan, and package Chromium and Firefox Manifest V3 browser extensions from one code-first config.
---

ExtFn is a code-first browser-extension framework powered by Vite. You describe your extension in one `extfn.config.ts` file and build for Chromium MV3 and Firefox MV3 with background workers, popup/options/sidepanel pages, anchored content scripts, Promise-first browser helpers, static security scanning, and deterministic packaging. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You are building a Manifest V3 browser extension for Chromium, Firefox, or both from a single TypeScript config.
- You want structured background message and port handlers plus anchored content-script mounts.
- You want built-in extension scanning (`extfn scan`) and reproducible `.zip` / `.xpi` packaging (`extfn package`).

## When not to use it

- You are building a standard web application or backend server rather than a browser extension.
- You need a legacy Manifest V2 build target.

## Server pattern

ExtFn does not follow [the common pattern](/docs/common-pattern). It is a browser-extension framework and Vite build toolchain with no server and no database tables.

## Install

Install the scoped packages (no unscoped `extfn` package is published yet):

```sh
npm install @extfn/core @extfn/vite @extfn/cli
```

Add `@extfn/svelte` if you mount Svelte views in popups, side panels, or content scripts.

## Smallest example

Declare a cross-browser Manifest V3 extension in `extfn.config.ts`:

```js
import { defineExtension } from "@extfn/core";

export default defineExtension({
  name: "Example Extension",
  version: "0.1.0",
  targets: ["chromium-mv3", "firefox-mv3"],
  background: { serviceWorker: "./src/background/index.ts" },
  popup: { entry: "./src/popup.html", title: "Example Extension" },
});
```

Add the two files it names. `src/background/index.ts`:

```ts
console.log("Example Extension background started");
```

`src/popup.html`:

```html
<!doctype html>
<html lang="en">
  <body>
    <p>Example Extension</p>
  </body>
</html>
```

With two targets, `dev` needs one of them named. `build`, `scan`, and `package` cover both:

```sh
npx extfn dev --target chromium-mv3
npx extfn build
npx extfn scan
npx extfn package
```

## What it works with

- Vite (`@extfn/vite`) and Svelte (`@extfn/svelte`) for extension views and content mounts.
- [DataFn](https://datafn.dev/docs) via `@datafn/extfn` for offline-first sync across extension contexts.
- [UIFn](/docs/functions/uifn) and [IconFn](/docs/functions/iconfn) for accessible extension UI components and icons.

## Full documentation

Read the [ExtFn documentation](https://extfn.com/docs) for runtime helpers, background handlers, scanning rules, and packaging, or return to [Functions](/docs/functions).
