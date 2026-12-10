---
title: "UIFn"
description: "Accessible UI components for React, Svelte and Solid: use them headless or with the default styles."
---

UIFn gives you accessible components (accordion, dialog, menu, select, tabs, date picker and
about 60 more) for React, Svelte and Solid. Each framework has two packages:

- a **headless** package (`@uifn/react`, `@uifn/svelte`, `@uifn/solid`) with behaviour,
  keyboard handling and ARIA, and no CSS. Use it to build your own design system.
- a **styled** package (`@uifn/components-react`, `@uifn/components-svelte`,
  `@uifn/components-solid`) that wraps the headless parts and works with one shared stylesheet,
  `@uifn/components/styles.css`.

**Status:** early (0.0.x). The component API can still change between releases; pin exact
versions and read the release notes before upgrading. See [Versions and status](/docs/versioning).

## Start here

- [Getting started](/docs/getting-started): install, add the styles and render a first component.
- [Accordion](/docs/components/accordion): a full component page, with props for the root and each part.
- [Theming](/docs/theming): colours, radius, density, dark mode and overriding the defaults.
- [Packages](/docs/packages): what each package is for and which version is on npm.
