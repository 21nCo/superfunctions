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
Single-artwork React and Svelte icons whose visible artwork has no `currentColor`
stroke also support stroke tokens on direct `currentColor` geometry and simple
local `use` instances revealed by host CSS or display animations, as long as the
icon has no `style` prop. In that scoped mode, fixed-colour siblings and inherited
width expressions keep their widths. Icons whose visible strokes already enable
the token, icons given a `style` prop, icons with style variants, sprites and
complex reference graphs use artwork visible by default to determine token
eligibility.
