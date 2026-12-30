---
title: IconFn
description: Generate typed React or Svelte icon components, SVG files, or sprites at build time from Iconify sets.
---

IconFn is a build-time icon pipeline built on installed Iconify icon sets. You declare the icons your app uses in `iconfn.config.json`, and IconFn generates typed React or Svelte components, plain SVG files, or a single sprite while recording license notices and checking for stale outputs in CI. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You want only the exact icons your app references committed as typed components, SVGs, or a sprite, with no runtime icon fetch.
- You need automatic license tracking and CI drift checks (`generate --check` and `check`).
- You want programmatic access to Iconify SVG geometry through `@iconfn/core`.

## When not to use it

- You need to load arbitrary user-chosen icon names dynamically at runtime from a remote CDN.
- You need interactive UI widgets rather than SVG icons. Use [UIFn](/docs/functions/uifn).

## Server pattern

IconFn does not follow [the common pattern](/docs/common-pattern). It is a build-time CLI and icon-resolution library with no server and no database tables.

## Install

Install the CLI and an Iconify JSON set for build-time generation, or `@iconfn/core` and the set for programmatic resolution, as in the example below:

```sh
npm install --save-dev @iconfn/cli @iconify-json/lucide
npm install @iconfn/core @iconify-json/lucide
```

## Smallest example

Resolve an icon from an installed Iconify set in Node.js:

```js
import { resolveIcon } from "@iconfn/core";

const house = resolveIcon("lucide:house", { cwd: process.cwd() });
console.log(house.width, house.height, house.body.startsWith("<"));
```

To generate component files instead, list `"icons"` and `"targets"` in `iconfn.config.json` and run `npx @iconfn/cli generate`.

## What it works with

- Any installed `@iconify-json/*` open-license icon set.
- React, Svelte 5, plain HTML/SVG targets, and [UIFn](/docs/functions/uifn) components.
- Browser extension builds with [ExtFn](/docs/functions/extfn) and web frameworks such as SvelteKit and Next.js.

## Full documentation

Read the [IconFn documentation](https://iconfn.com/docs) for config targets, sizing, license policy, and CLI commands, or return to [Functions](/docs/functions).
