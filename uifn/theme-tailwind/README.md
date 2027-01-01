# @uifn/theme-tailwind

Tailwind preset and plugin generation for `uifn` semantic tokens, runtime themes, and typed recipes.

## Utility manifest

`createUtilityManifest()` describes the utilities available for a UIfn theme. Tools that also read app-authored Tailwind themes can accept the shared, read-only `VersionedUtilityManifest` and use `VersionedUtilityManifestEntry` for individual entries. Colour roles can be absent from the shared manifest's utility and prefix maps. An entry carries a `cssVariable` when its source declares one.

## Tailwind v4 token utilities

Generate a top-level `@theme inline` block with `themeToTailwind4Css` during your CSS build:

```ts
import { getTheme } from '@uifn/theme';
import { themeToTailwind4Css } from '@uifn/theme-tailwind';

const css = themeToTailwind4Css(getTheme('uifn-light'));
```

Write `css` to a stylesheet and import it alongside `@import "tailwindcss";`
before Tailwind compiles the app. The block creates aliases for the supplied
theme's public colors, font sizes, radii, spacing, shadows, and font families.
For example, `bg-uifn-surface-raised`, `text-uifn-md`, `rounded-uifn-md`,
`p-uifn-4`, `shadow-uifn-sm`, and `font-uifn-sans` all read UIfn variables.
Mount the UIfn theme or include its CSS from `themeToCSS` to define those
variables. The same compiled utilities follow runtime theme changes when the
active theme provides the referenced tokens.

Tailwind combines elevation and rings in one `box-shadow` list. UIfn themes
write a shadow token of `none` as `0 0 transparent` so the list stays valid.
When setting the CSS variable by hand, use `0 0 transparent` to turn off
the shadow and keep the ring visible.

## Recipe preset

The preset emits statically discoverable recipe utilities such as `uifn-button`, `uifn-surface`, and `uifn-hover--stripe`; dynamic class fragments are rejected.

`createTailwindPreset()` returns directly executable Tailwind plugin objects.
The `utilities` field remains available as inspectable build metadata, while
Tailwind invokes each plugin's `handler` to register the same static utilities.

For Tailwind 4, use `createTailwindPreset({ themeSelectors: [] })`. Tailwind 4
requires class selectors in `addUtilities`, and the default theme selectors
are attribute selectors.

If your Tailwind 4 stylesheet uses `prefix(tw)`, pass the same prefix to the
preset with `createTailwindPreset({ themeSelectors: [], prefix: 'tw' })` so
the layout defaults match classes such as `tw:uifn-button--sm`.

In Tailwind 3, configure the prefix on the preset to safelist the matching
prefixed class names. For example, use `createTailwindPreset({ prefix: 'tw-' })`
when the prefixed classes are outside the content scan.

## Button sizes

Use `uifn-button--sm`, `uifn-button--md`, or `uifn-button--lg` to apply the
theme's minimum block size and padding to a standalone button or an unstyled
UIFn component. Styled UIFn components get their geometry from their component
stylesheet and `size` prop. Tailwind padding utilities such as `px-6` and
`py-3` can override either axis.

```html
<button type="button" class="uifn-button uifn-button--sm px-6">Save</button>
```

Keep a size class in markup to enable automatic layout. You can add a
responsive size variant alongside it to change the values at a breakpoint.
`@apply` exposes `--uifn-tailwind-button-block-size`,
`--uifn-tailwind-button-padding-block`, and `--uifn-tailwind-button-padding-inline`
for use in custom layout rules.

Status: `beta`.
