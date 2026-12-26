# Changelog

## Unreleased

- In generated single-artwork React and Svelte components, a root stroke width (`strokeWidth` in React, `stroke-width` in Svelte) now takes precedence over `stroke="regular"` and `stroke="strong"` (ICON-35). Previously the token replaced it. Regenerating changes the rendered width in apps that set both: paths that inherit their width use the root value, and literal widths authored on individual paths still follow the token. Remove the root width to keep using the token. Style variants, sprites and plain SVG output are unchanged.
- A literal width on a `currentColor` definition now follows the stroke token when hidden local `use` elements reveal it (ICON-35). In icons with two or more inherited widths and no visible `currentColor` stroke, this works only when each `use` references its path directly. If a `use` reaches a path through a group, a symbol or another `use`, the whole icon keeps its authored widths. Fixed-colour copies keep the authored width, even when they share the definition.
