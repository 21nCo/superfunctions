# Changelog

## 0.0.17

- Update the UIfn dependency pins for stricter theme validation.

## 0.0.16

- Write an elevation shadow token whose value is `none` as `0 0 transparent` in generated and mounted CSS variables, so a `box-shadow` list that uses it keeps its other shadows and focus rings.

## 0.0.15

- Reject theme token names, token values and scope selectors that could add declarations or rules to the generated stylesheet. `themeToCSS` and `mountTheme` throw `UIFnThemeError` with `UIFN_THEME_VAR_NAME_INVALID`, `UIFN_THEME_VAR_VALUE_INVALID` or `UIFN_THEME_SCOPE_INVALID` before anything is mounted.

## 0.0.14

- Supply decorative tone steps and body-copy-safe subtle text in first-party and brand themes.

## 0.0.13

- Apply optional coarse-pointer control dimensions in theme CSS and runtime mounts.

## 0.0.12

- Keep stale appearance profile changes in memory when storage contains a newer snapshot.

## 0.0.11

- Report whether the configured storage adapter accepted the last appearance profile change.

## 0.0.10

- Apply a resolved appearance and select saved profiles before first paint.

## 0.0.9

- Add named appearance profiles and a repairable versioned JSON format.

## 0.0.8

- Update the exact tokens dependency for contrast validation.

## 0.0.7

- Generate light and dark themes from supplied brand colors and validate text contrast.

## 0.0.6

- Add per-product appearance policies: `definePolicy` fixes or limits each appearance setting, `resolveAppearance` applies a policy to a saved appearance, and `editableAxes` lists the settings users may change.

## 0.0.5

- Expose scrim, focus ring and info colors in first-party and brand themes.

## 0.0.4

- Resolve token aliases when emitting CSS variables. Invalid aliases now raise the corresponding token reference error.
- Update exact UIfn package versions for the token import.

## 0.0.3

- Add an appearance controller for theme schemes, contrast, shape, typography, size, density, and direction.

## 0.0.2

- Update runtime dependencies to `@uifn/tokens` 0.0.2.
