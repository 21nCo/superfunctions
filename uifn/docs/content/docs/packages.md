---
title: "Packages"
description: "Which UIFn package to install for each framework, and what the shared packages do."
---

Install one headless package or one styled package per framework. The shared packages come in as
dependencies; you rarely install them by hand.

## Per framework

| Framework | Headless | Styled | Framework version |
| --- | --- | --- | --- |
| Svelte | `@uifn/svelte` | `@uifn/components-svelte` | Svelte 5.20 or later, below 6 |
| React | `@uifn/react` | `@uifn/components-react` | React 18.3 or 19 |
| Solid | `@uifn/solid` | `@uifn/components-solid` | Solid 1.9 or later, below 2 |

Each component also has its own subpath, such as `@uifn/svelte/accordion` or
`@uifn/components-react/button`, so you can import only what you use.

## Shared

| Package | What it is |
| --- | --- |
| `@uifn/components` | The default stylesheet (`@uifn/components/styles.css`) used by the styled packages. |
| `@uifn/core` | Framework-free component state and behaviour (controllers) that every adapter uses. |
| `@uifn/dom` | Browser behaviour shared by the adapters: focus, layers, portals, positioning. |
| `@uifn/adapter-kit` | Helpers the framework adapters are built on. |

## Experimental

| Package | What it is |
| --- | --- |
| `@uifn/patterns` | Composed patterns built on the primitives. Install with `@experimental`; see [Versions and status](/docs/versioning). |
