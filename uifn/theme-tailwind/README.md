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

## Button size values

The `uifn-button--sm`, `uifn-button--md`, and `uifn-button--lg` utilities expose
theme-backed size and padding values. To apply them, add a size utility to the
button and read the custom properties in your app's CSS.

```html
<button type="button" class="app-button uifn-button uifn-button--sm">Save</button>
```

```css
.app-button {
  min-block-size: var(--uifn-tailwind-button-block-size);
  padding-block: var(--uifn-tailwind-button-padding-block);
  padding-inline: var(--uifn-tailwind-button-padding-inline);
}
```

Place the consuming rule in your app's cascade so any authored or responsive
spacing overrides have the intended precedence.

Status: `ga-candidate`.
