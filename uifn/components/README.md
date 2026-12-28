# @uifn/components

Framework-neutral styled component contracts, CSS, recipes, and catalog metadata for uifn.

This package has no UI-framework dependency or peer. Framework-native styled compounds live in `@uifn/components-react`, `@uifn/components-svelte`, and `@uifn/components-solid`.

This is the only package in the stable release lane that owns uifn's public visual defaults. It
never owns component behavior. `@uifn/core` remains permanently unstyled and
the React, Svelte, and Solid adapters remain permanently headless.

The neutral layer consumes semantic tokens from `@uifn/tokens`, runtime theme contracts from `@uifn/theme`, and typed recipes from `@uifn/recipes`.

Import `@uifn/components/styles.css` once to install the framework-neutral CSS layers. The stylesheet targets anatomy parts and headless state attributes, supports density and RTL, and includes forced-colors and reduced-motion fallbacks. Consumer CSS can override it through normal cascade layers and custom properties.

On devices whose main pointer is a finger, the text in fields is at least 16px in every size, because iOS zooms the page when a focused field has smaller text. A theme with larger text sizes keeps them.

Set `data-uifn-shape` to `square`, `soft`, or `round` on a themed ancestor to apply the control, panel, and tab radii. Use the same themed scope for portaled overlays. Nested panels inside card, dialog, and fieldset content use the parent radius minus its padding, floored at zero.

Status: `beta`.
