---
title: "Theming"
description: "Change UIFn's colours, radius and density, follow dark mode, and override the default styles."
---

The styled packages get their look from one stylesheet, `@uifn/components/styles.css`. It is
built so you can restyle it without fighting specificity:

- every rule is wrapped in `:where()`, so your own selectors win over its normal declarations;
- the rules sit in three cascade layers, `uifn.reset`, `uifn.components` and
  `uifn.preferences`, which come before any unlayered CSS of yours;
- colours, radius, spacing and control sizes come from CSS custom properties.

The one exception is hiding: closed overlays, closed accordion content and elements with the
`hidden` attribute use `display: none !important`, so a closed part stays hidden even if your CSS
sets `display` on it (including with `forceMount`).

## Set your colours

Each component reads `--uifn-component-*` variables, and those fall back to the semantic
`--uifn-color-*` tokens. Set the semantic tokens once, on `:root` or any wrapper, and every
component picks them up:

```css
:root {
  --uifn-color-accent-solid: #0f766e;
  --uifn-color-accent-contrast: #ffffff;
  --uifn-color-surface-raised: #ffffff;
  --uifn-color-surface-sunken: #f4f4f5;
  --uifn-color-text-primary: #18181b;
  --uifn-color-text-secondary: #52525b;
  --uifn-color-border-default: #d4d4d8;
  --uifn-color-border-strong: #a1a1aa;
  --uifn-color-danger-solid: #b42318;
  --uifn-radius-sm: 4px;
  --uifn-radius-md: 6px;
}
```

To change one component only, set its `--uifn-component-*` variables on that component, for
example `--uifn-component-accent` or `--uifn-component-radius-md`.

## Dark mode

When a token is not set, the surface, text and border defaults use the browser's system colours
(`Canvas` and `CanvasText`), so they follow the page's `color-scheme`. The accent and danger
defaults are fixed colours (a blue `#1d4ed8` and a red `#b42318`) that stay the same in both
schemes, so set `--uifn-color-accent-solid` and `--uifn-color-danger-solid` per theme if you want
them to change. Set `color-scheme: light dark`
on `:root` to follow the operating system, or set the tokens yourself per theme:

```css
:root {
  color-scheme: light;
}
[data-theme="dark"] {
  color-scheme: dark;
  --uifn-color-surface-raised: #18181b;
  --uifn-color-surface-sunken: #09090b;
  --uifn-color-text-primary: #fafafa;
  --uifn-color-text-secondary: #a1a1aa;
  --uifn-color-border-default: #3f3f46;
}
```

## Density

Pass `density` to a styled part to change its control height, gaps and padding. The values are
`compact`, `comfortable` and `spacious`:

```svelte
<Button density="compact">Save</Button>
```

Setting `data-uifn-density` on a wrapper element, so that every control inside it follows, needs
a `@uifn/components` stylesheet newer than 0.0.1, which is not published yet. With 0.0.1, set
`density` on each part.

## Per-part classes and variants

Styled parts accept:

| Prop | Description |
| --- | --- |
| `class` (`className` in React) | Extra classes on that part. |
| `variant` | `default`, `primary`, `secondary`, `outline`, `ghost`, `danger`, `danger-outline`, `success` or `link`, where the component uses variants. Badge also has `destructive`. |
| `size` | `sm`, `md`, `lg`, or `icon-sm`, `icon-md`, `icon-lg` for icon-only buttons. |
| `density` | `compact`, `comfortable` or `spacious` for this part. |
| `unstyled` | Drops UIFn's classes from this part while keeping its behaviour and attributes. |

## Target states from CSS

Parts carry data attributes for their anatomy and state: `data-uifn-component` and
`data-uifn-part` name the component and part, and state attributes such as `data-state="open"`,
`data-disabled` or `data-highlighted` change as the user interacts. Style against those rather
than against class names:

```css
[data-uifn-component="accordion"][data-uifn-part="trigger"][data-state="open"] {
  font-weight: 600;
}
```

## Built in

The stylesheet also handles right-to-left layouts (`dir="rtl"`), `prefers-reduced-motion`
(animations are cut to near zero) and Windows high-contrast mode (`forced-colors`).
