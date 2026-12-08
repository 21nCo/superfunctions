---
title: "Runnable examples"
description: "The examples cover named React and Svelte imports, plain SVG assets, and the sprite wrappers."
---

The [examples](https://github.com/21nCo/superfunctions/blob/dev/iconfn/typescript/examples/README.md) cover named React and Svelte imports,
plain SVG assets, and the sprite wrappers. Import named components from the React
or Svelte output's `index.ts`. Serve the SVG files as assets or import their markup
from the SVG index. React components forward `ref` to the SVG element. Icons
with internal IDs need React 18 or later for `useId()`. Svelte requires 5.20 or later.

Components accept ordinary SVG attributes and support React `className` and
Svelte `class`. The component owns its SVG body and title. Provide a `title`
to name the icon and set `role="img"`. Without `title`, the component forces
`aria-hidden="true"` and `focusable="false"` and omits the tab index, even when
the caller supplies `aria-label` or requests a tab stop.

The [specification](https://github.com/21nCo/superfunctions/blob/dev/iconfn/SPEC.md) describes supported inputs, generated files and
command exit codes. Bundler plugins, Vue and other framework targets, icon fonts,
a catalog page, a Python port and a Super Console integration are later work.
