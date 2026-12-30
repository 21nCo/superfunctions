---
title: UIFn
description: Accessible headless and styled UI components for React, Svelte, and Solid.
---

UIFn is a frontend component system for React, Svelte, and Solid built on one shared behavior and accessibility core. Each framework ships both a headless package (keyboard handling, ARIA, and no CSS) and a styled package backed by semantic CSS variables and one shared stylesheet. Check the [function directory](/docs/functions) for its release status.

## When to use it

- You want accessible compound components (dialogs, menus, selects, tabs, accordions, buttons) across React, Svelte 5, or Solid.
- You want a default stylesheet you can restyle through CSS variables, or headless primitives for your own design system.
- You need server rendering that produces semantic HTML without mismatched IDs.

## When not to use it

- You only need static icons without interactive widgets. Use [IconFn](/docs/functions/iconfn) instead.
- You need a full backend application framework or server runtime.

## Server pattern

UIFn does not follow [the common pattern](/docs/common-pattern). It is a frontend UI component and theming library with no server and no database tables.

## Install

Install the styled package for your framework alongside the shared stylesheet package (React shown here; use `@uifn/components-svelte` or `@uifn/components-solid` for Svelte or Solid):

```sh
npm install @uifn/components-react @uifn/components
```

For headless components without default CSS, install `@uifn/react`, `@uifn/svelte`, or `@uifn/solid` with `@uifn/core`, `@uifn/dom`, and `@uifn/adapter-kit`.

## Smallest example

Import the shared stylesheet once at your app root and compose compound component parts from their subpath:

```tsx skip-check: the stylesheet import needs the CSS types of a bundler
import { Button } from "@uifn/components-react/button";
import "@uifn/components/styles.css";

export function SaveButton() {
  return (
    <Button.Root variant="primary">
      <Button.Label>Save</Button.Label>
    </Button.Root>
  );
}
```

## What it works with

- React 18.3 or 19, Svelte 5, and Solid, including SvelteKit and Next.js server rendering.
- Tailwind CSS through `@uifn/theme-tailwind` and semantic token packages (`@uifn/tokens`, `@uifn/theme`).
- [IconFn](/docs/functions/iconfn) for build-time SVG icons inside buttons, menus, and navigation controls.

## Full documentation

Read the [UIFn documentation](https://uifn.dev/docs) for component props, theming, headless usage, and package details, or return to [Functions](/docs/functions).
