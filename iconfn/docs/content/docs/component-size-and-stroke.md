---
title: "Component size and stroke"
description: "React and Svelte icons, including the sprite Icon components, accept size=\"sm\", size=\"md\", or size=\"lg\"."
---

React and Svelte icons, including the sprite `Icon` components, accept `size="sm"`,
`size="md"`, or `size="lg"`. These use the `--uifn-icon-size-*` CSS properties
with fallbacks of `0.875rem`, `1rem`, and `1.25rem`. Numeric sizes and CSS lengths
still work, the default is `1em`, and explicit `width` and `height` take precedence.

Icons with a `currentColor` stroke also accept `stroke="regular"` or `stroke="strong"`.
These use `--uifn-icon-stroke-regular` and `--uifn-icon-stroke-strong`, with fallbacks
of `1.75` and `2.25`. Stroke tokens override literal stroke widths in eligible icons.
Icons without a `currentColor` stroke ignore the tokens. Width expressions such
as `calc()` keep their authored values. The fallbacks work without installing UIfn.
Stroke tokens consider artwork visible by default, including standalone references
to host-provided shapes. A `display="none"` element does not enable a stroke token
when host styles or animations reveal it later.
