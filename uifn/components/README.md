# @uifn/components

Framework-neutral styled component contracts, CSS, recipes, and catalog metadata for uifn.

This package has no UI-framework dependency or peer. Framework-native styled compounds live in `@uifn/components-react`, `@uifn/components-svelte`, and `@uifn/components-solid`.

This is the only package in the stable release lane that owns uifn's public visual defaults. It
never owns component behavior. `@uifn/core` remains permanently unstyled and
the React, Svelte, and Solid adapters remain permanently headless.

The neutral layer consumes semantic tokens from `@uifn/tokens`, runtime theme contracts from `@uifn/theme`, and typed recipes from `@uifn/recipes`.

Import the complete stylesheet once for all components.

```js
import '@uifn/components/styles.css';
```

For a smaller selection, import the base once and one file for each component you render, including components inside other controls or portals. Use the kebab-case catalog ID for the filename, such as `segment-group.css`.

```js
import '@uifn/components/styles/base.css';
import '@uifn/components/styles/button.css';
import '@uifn/components/styles/input.css';
import '@uifn/components/styles/badge.css';
```

Choose one approach. Load `base.css` first, then load the component stylesheets in any order. Keep them together where you would load the complete stylesheet, especially when other CSS uses the same layers.

The four imports above total about 36 kB (4.5 kB gzipped). Adding `textarea`, `select`, `checkbox`, `dialog`, `menu`, `tooltip`, `switch`, `segment-group` and `file-upload` brings that to about 104 kB. That’s 51% of the complete stylesheet before compression and 38% after gzip at level 9 on the concatenated files.

Both forms target anatomy parts and headless state attributes, support density and RTL, and include forced-colors and reduced-motion fallbacks. Consumer CSS can override them through normal cascade layers and custom properties.

- `--uifn-action-hover-bg` sets the fill of a button or toggle while it is hovered, active, or open. The label keeps its resting colour. With no override, a primary button uses the theme’s `--uifn-color-accent-hover` and `--uifn-color-accent-hover-contrast` when both are available.

On devices whose main pointer is a finger, the text in fields is at least 16px in every size, because iOS zooms the page when a focused field has smaller text. A theme with larger text sizes keeps them.

Set `data-uifn-shape` to `square`, `soft`, or `round` on a themed ancestor to apply the control, panel, and tab radii. Use the same themed scope for portaled overlays. Nested panels inside card, dialog, and fieldset content use the parent radius minus its padding, floored at zero.

Status: `beta`.
