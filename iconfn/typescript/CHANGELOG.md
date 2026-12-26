# Changelog

## 0.2.0

`@iconfn/core` and `@iconfn/cli` 0.2.0.

### Migration

- Existing configuration files keep working without edits. An entry in `IconFnConfig.icons` can now be an icon with styles, which has no `icon` field. TypeScript code that reads `entry.icon` must check for the field first (ICON-2).

  ```ts
  declare const entry: IconFnConfig["icons"][number];
  if (typeof entry !== "string" && "icon" in entry) console.log(entry.icon);
  ```

- Run `iconfn generate` once after upgrading. Sprite generation writes the size table in `index.ts` and the variant table in `variants.ts` on one line each, and `iconfn generate --check` reports the older layout as stale (ICON-48).

### Added

- Configure named style families with typed `variant` props in React, Svelte and sprite wrappers. The standalone SVG target exports the default style, while pin and license manifests include every style (ICON-2).
- Set `hoverVariant` and `activeVariant` on icons in native buttons to swap artwork on hover, keyboard focus and press. Load the generated `iconfn-interaction.css` to enable these states (ICON-3).
- Use logical icon names with ordered overrides, selected sets and default sets through `iconSets`. The CLI tracks these bindings in the lockfile and reports changes in `diff`. `list` shows the resolved artwork and `add` preserves logical declarations. The SDK exposes `loadDeclaredConfig` for reading the declared names and mappings (ICON-4).
- Set `--iconfn-secondary-color` to recolor the secondary layer in supported Phosphor and Solar duotone artwork, including same-origin sprites (ICON-5).
- Use `extensionlessImports: true` on React targets for Next.js Turbopack. The default still emits `.js` specifiers for Node-compatible builds (ICON-36).
- Use `defineIconTarget` and the strict target types from `@iconfn/core` to check framework-specific options in TypeScript (ICON-37).

### Changed

- `iconfn check` recognizes named re-exports and static CommonJS access, treats dynamic imports and executable TypeScript import assignments as unknown, and skips ambient declarations. The `check --json` schema allows family and logical names as well as icon references in `unused` (ICON-2, ICON-4, ICON-32).
- Custom SVG imports preserve authored stroke and display styling, and avoid treating lines and single straight segments as filled shapes (ICON-33).
- Custom SVG imports accept root-level stylesheets with supported `fill` and `stroke` rules, including simple compound selectors. Inline unsupported styles directly on the SVG elements (ICON-29).
- The supported CLI invocation is `npx @iconfn/cli`. The package drops the version check used by the unscoped package shim (SFNS-419).

### Fixed

- In generated single-artwork React and Svelte components, a root stroke width (`strokeWidth` in React, `stroke-width` in Svelte) now takes precedence over `stroke="regular"` and `stroke="strong"` (ICON-35). Previously the token replaced it. After regenerating, paths that inherit their width use the root value, and literal widths authored on individual paths still follow the token. Remove the root width to keep using the token.
- A literal width on a `currentColor` definition now follows the stroke token when hidden local `use` elements reveal it (ICON-30, ICON-34, ICON-35). When an icon's own markup displays no `currentColor` stroke and two or more of its stroked shapes inherit their width, this works only if each `use` points directly at a shape in `defs`. If a `use` in such an icon reaches its shape through a group, a symbol or another `use`, the whole icon keeps its authored widths. Fixed-colour copies keep the authored width, even when they share the definition.
