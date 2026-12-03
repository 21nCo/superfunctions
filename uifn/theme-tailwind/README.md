# @uifn/theme-tailwind

Tailwind preset and plugin generation for `uifn` semantic tokens, runtime themes, and typed recipes.

Tailwind v3/v4 integration is optional and generated from the CSS-variable token contract. It is not the runtime source of truth.

The preset emits statically discoverable recipe utilities such as `uifn-button`, `uifn-surface`, and `uifn-hover--stripe`; dynamic class fragments are rejected.

`createTailwindPreset()` returns directly executable Tailwind plugin objects.
The `utilities` field remains available as inspectable build metadata, while
Tailwind invokes each plugin's `handler` to register the same static utilities.

For Tailwind 4, use `createTailwindPreset({ themeSelectors: [] })`. Tailwind 4
requires class selectors in `addUtilities`, and the default theme selectors
are attribute selectors.

## Button sizes

Use `uifn-button--sm`, `uifn-button--md`, or `uifn-button--lg` to apply the
theme's minimum block size and padding to a standalone button or an unstyled
UIFn component. Styled UIFn components get their geometry from their component
stylesheet and `size` prop. Tailwind padding utilities such as `px-6` and
`py-3` can override either axis.

```html
<button type="button" class="uifn-button uifn-button--sm px-6">Save</button>
```

The size utilities also expose `--uifn-tailwind-button-block-size`,
`--uifn-tailwind-button-padding-block`, and `--uifn-tailwind-button-padding-inline`
for apps that use these values in custom CSS.

Status: `ga-candidate`.
