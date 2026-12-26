# Changelog

## Unreleased

- The sprite target writes the size table in `index.ts` and the variant table in `variants.ts` on one line each. After upgrading, rerun `iconfn generate` when `iconfn generate --check` reports the older layout as stale (ICON-48).
- In generated single-artwork React and Svelte components, a root stroke width (`strokeWidth` in React, `stroke-width` in Svelte) now takes precedence over `stroke="regular"` and `stroke="strong"` (ICON-35). Previously the token replaced it. Regenerating changes the rendered width in apps that set both: paths that inherit their width use the root value, and literal widths authored on individual paths still follow the token. Remove the root width to keep using the token. Style variants, sprites and plain SVG output are unchanged.
- A literal width on a `currentColor` definition now follows the stroke token when hidden local `use` elements reveal it (ICON-35). When an icon's own markup displays no `currentColor` stroke and two or more of its stroked shapes inherit their width, this works only if each `use` points directly at a shape in `defs`. If a `use` in such an icon reaches its shape through a group, a symbol or another `use`, the whole icon keeps its authored widths. Fixed-colour copies keep the authored width, even when they share the definition.
