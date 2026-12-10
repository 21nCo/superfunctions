---
title: "Theming"
description: "Change UIFn's colours, radius and density, follow dark mode, and override the default styles."
---

The styled packages get their look from one stylesheet, `@uifn/components/styles.css`. It is
built so you can restyle it without fighting specificity:

- every rule is wrapped in `:where()`, so your own selectors always win;
- the rules sit in three cascade layers, `uifn.reset`, `uifn.components` and
  `uifn.preferences`, which come before any unlayered CSS of yours;
- colours, radius, spacing and control sizes come from CSS custom properties.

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

When a token is not set, the defaults use the browser's system colours (`Canvas` and
`CanvasText`), so components follow the page's `color-scheme`. Set `color-scheme: light dark`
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

Put `data-uifn-density` on any element to change control height, gaps and padding for
everything inside it. The values are `compact`, `comfortable` and `spacious`:

```html
<section data-uifn-density="compact">…</section>
```

A single part can take the `density` prop instead.

## Per-part classes and variants

Styled parts accept:

| Prop | Description |
| --- | --- |
| `class` (`className` in React) | Extra classes on that part. |
| `variant` | `default`, `primary`, `secondary`, `outline`, `ghost`, `danger`, `danger-outline`, `success` or `link`, where the component uses variants. |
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
