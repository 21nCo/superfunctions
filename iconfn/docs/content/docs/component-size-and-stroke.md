---
title: "Component size and stroke"
description: "Size and stroke tokens for generated React and Svelte icons."
---

React and Svelte icons, including the sprite `Icon` components, accept `size="sm"`,
`size="md"`, or `size="lg"`. These use the `--uifn-icon-size-*` CSS properties
with fallbacks of `0.875rem`, `1rem`, and `1.25rem`. Numeric sizes and CSS lengths
still work, the default is `1em`, and explicit `width` and `height` take precedence.

Icons with a `currentColor` stroke also accept `stroke="regular"` or `stroke="strong"`.
These use `--uifn-icon-stroke-regular` and `--uifn-icon-stroke-strong`, with fallbacks
of `1.75` and `2.25`. Stroke tokens override literal stroke widths in eligible icons.
In single-artwork icons, a root width that you set with `strokeWidth` in React or
`stroke-width` in Svelte takes precedence over the token. Every path that inherits
its width from the root uses your value, including paths revealed by host CSS.
Literal widths authored on individual paths still follow the token. When a visible
path already uses the token, this includes literal widths on fixed-colour paths in
the same icon. In style variants and sprites, the token takes precedence over a
root width.
Icons without a `currentColor` stroke ignore the tokens. Width expressions such
as `calc()` keep their authored values. The fallbacks work without installing UIfn.
Single-artwork React and Svelte icons can apply tokens to eligible
`currentColor` strokes through nested local `use` references. This includes
geometry revealed by host CSS and display animations that target their own
element. Fixed-colour copies, mask geometry, and inherited width expressions
keep their widths. A caller-supplied `style` disables the revealed stroke token.
One case has no token support. When no `currentColor` stroke in an icon is visible
and two or more stroked shapes in it inherit their width, a literal width on a
`currentColor` path reached through a nested reference, such as a `use` of a group
that holds its own `use`, stays as authored. `stroke="regular"` and `stroke="strong"`
do not change it. The count includes fixed-colour shapes and each `use` copy.
Style variants and sprites determine token eligibility from visible artwork.
