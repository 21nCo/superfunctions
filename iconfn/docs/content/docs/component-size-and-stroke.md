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

Some icons get no stroke token at all. This happens when all of the following
are true:

- No `currentColor` stroke is visible before host CSS reveals one.
- Two or more stroked shapes inherit their width. Fixed-colour shapes count, and
  so does each `use` copy of a shape.
- A `use` reaches its path through a group, a symbol or another `use`, instead of
  referencing the path directly.

Every width in such an icon stays as authored, and `stroke="regular"` and
`stroke="strong"` do not change it.

Style variants and sprites determine token eligibility from visible artwork.
