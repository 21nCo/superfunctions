# @uifn/tokens

Semantic design token schema, validation, token transforms, and OKLCH utilities for `uifn`.

This package is the source of truth for public token names and theme token validation. Runtime mounting lives in `@uifn/theme`, Tailwind integration lives in `@uifn/theme-tailwind`, and recipes live in `@uifn/recipes`.

Public tokens are semantic W3C Design Tokens-style entries such as `color.surface.canvas`, `color.text.primary`, `color.accent.solid`, `radius.md`, and `motion.easing.standard`. Cryptic public aliases and incomplete required semantic groups are rejected by validation.

`color.text.subtle` and the accent roles `hover`, `hover-contrast`, and `text` are optional. Subtle text supports body copy and must reach 4.5:1 against the canvas. `color.accent.text` labels `color.accent.subtle`. `color.accent.hover-contrast` labels `color.accent.hover`. When `color.accent.hover-contrast` is absent, `color.accent.contrast` labels the hover fill. The optional text pairings must reach 4.5:1 even when a token in the pair carries `decorativeOnly`.

Accent, danger, warning, success, info, and custom tones can supply optional `emphasis` and `border` colors for decorative fills and tinted borders. To declare a tone border as a control edge, set its `$extensions.uifn.contrastAgainst` to `color.surface.raised`. That pairing must reach 3:1, including when a theme retains the default `decorativeOnly` metadata.

Set `$extensions.uifn.decorativeOnly` to `false` on a tone step to include it in declared text contrast pairings. Those pairings must reach 4.5:1.

Status: `ga-candidate`.

## Import design tokens

`parseDtcgTokens(json, options?)` accepts JSON text or a decoded object. It imports
color, dimension, font family, duration, number and cubic Bézier tokens from the
[DTCG 2025.10 format](https://www.designtokens.org/TR/2025.10/format/). It picks up
`$type` from the nearest group when the token omits it.
Color objects support `srgb`, `srgb-linear`, `display-p3`, and `oklch`.

```ts
import { parseDtcgTokens } from '@uifn/tokens';

const tokens = parseDtcgTokens(brandJson, {
  mode: 'color.ui.light',
  map: { 'color.ui.light.accent': 'color.accent.solid' },
});
```

Use `mode` to pick a group. Without a map, the returned paths are relative to
that group. A map imports only the named tokens and uses their full source paths.
Aliases follow the new paths and must target another token in the same import.
Use an explicit map without a mode to import aliases and shared targets from different groups.
An alias without an explicit type takes its target's type. The importer reports
unsupported constructs such as `$extends`, `$root` and `$ref` at their source paths.
Group descriptions and extensions travel with the group. Use `flattenTokens`
to iterate its token leaves without treating metadata entries as tokens.

UIfn's theme validator requires a complete set of public roles, an explicit `$extensions.uifn.fallbackValue`
on each alias and a reduced-motion value for each motion duration. Contrast-checked
roles should use opaque hex, OKLCH, `color(srgb …)` or `color(srgb-linear …)` values.

## Swift tokens

`generateSwiftTokens(themes, { name })` turns a uifn theme into one Swift source file for the `UIFnSwiftUI` library. The file declares `UIFnTheme.<name>` with colors, spacing, radius, type and motion tokens. The `uifn-swift-tokens` command does the same from theme JSON files:

```sh
npx uifn-swift-tokens --name brand \
  --light brand-light.json --dark brand-dark.json \
  [--high-contrast-light brand-hc-light.json] [--high-contrast-dark brand-hc-dark.json] \
  --import UIFnSwiftUI --out Sources/App/UIFnTheme+Brand.swift
```

- Only the light theme is required. Missing appearances fall back: dark and high-contrast light use the light theme, and high-contrast dark uses the dark theme if there is one, otherwise high-contrast light. Each theme's `mode`, when set, must match its slot.
- Each theme is checked with `validateTokenTheme`, and token references are resolved. Any spacing, typography or other foundation token a theme omits takes its value from `createFoundationalTokens()`; tokens the theme supplies are kept. Swift fills each omitted token individually, so a theme that defines only `typography.size.md` keeps that size and takes every other typography token from the foundations. The web theme provider fills whole top-level groups instead: a theme that supplies any `typography` token replaces the entire foundation `typography` group on the web.
- Spacing, radius, type size, line height, font weight and motion tokens must have the same value in Swift in every appearance. They are compared after conversion, so `6px` matches `0.375rem` and `120ms` matches `0.12s`. Every appearance must define the same colors that Swift emits. Web-only tokens such as font families, shadows, scrim, focus ring, info, subtle text, and tone emphasis and border may differ.
- Swift populates `UIFnColors.custom` when the theme supplies a custom `solid`, `subtle`, or `contrast` color. Each `UIFnCustomColors` member is optional.
- A theme `validateTokenTheme` accepts generates unless a value has no Swift equivalent. The generator rejects, with the token path: colors in formats outside the opaque formats listed above; dimensions other than non-negative `px` or `rem`; durations, including reduced-motion values, other than non-negative `ms` or `s`; easings other than `cubic-bezier()` with x values in 0...1; negative line heights; font weights outside 1...1000; and numbers that are not finite, such as `1e400`. Amounts use CSS number syntax, so `+4px`, `4e0px` and `1.2e2ms` are the same as `4px`, `4px` and `120ms`.
- The generator checks contrast pairs between emitted colors on the sRGB and Display P3 values written to Swift. The pairs include the text and tone defaults, the `contrastAgainst` path, and any paths in `additionalContrastAgainst`. Decorative-only tokens are skipped. A pair below 4.5:1 fails with `UIFN_CONTRAST_BUDGET`, naming the appearance, both token paths and the gamut. The comparison uses the exact ratio and the reported ratio is rounded down. `validateTokenTheme` clips out-of-gamut channels while the generator lowers chroma. For example, `oklch(73% 0.4 275)` against white measures 4.53:1 after clipping and 2.52:1 in emitted sRGB.
- Colors are converted through OKLCH to both Display P3 and sRGB. Each is gamut-mapped into its own gamut with the CSS Color 4 algorithm, which lowers chroma instead of clipping channels. In Swift, each color is a dynamic platform color that switches on light or dark and increased contrast. On UIKit, sRGB displays get the gamut-mapped sRGB value. AppKit colors cannot see the screen they draw on, so on macOS the choice comes from the destination you pass: `nsColor(for: view.window?.screen)`, `nsColor(displayGamut:)` and, in SwiftUI, `color(displayGamut:)` with the `uifnDisplayGamut` environment value that `uifnDisplayGamutFromWindow()` keeps in step with the window's screen. An sRGB destination gets the gamut-mapped sRGB value and any other destination Display P3. `nsColor` and `color` without a destination are always Display P3, which AppKit color-matches with ColorSync on an sRGB screen.
- Dimensions in `px` or `rem` become points (1rem = 16pt). Each type size also maps to the Dynamic Type text style with the nearest default size (ties go to the larger style), so it scales with the user's text size. In Swift, `UIFnTypeSize.font(weight:dynamicTypeSize:)` and the `uifnFont(_:weight:)` view modifier render the theme's points at the default text size and scale them with the text styles: a size equal to a style's default scales exactly like it, and a size between two styles interpolates between them, so the type scale keeps its order at every text size; macOS has no Dynamic Type, so there fonts keep the theme's points.
- `--name` must be a Swift identifier other than `_`, `Type` or `Protocol`. The generated property is backticked, so keywords such as `default` work.
- `--check` exits 1 without writing when the file is out of date. Use it in CI to catch generated files that no longer match their themes.

Inside this repository, `node uifn/swift/scripts/generate-tokens.mjs` regenerates the default theme's committed `UIFnTheme.uifn` file and the consumer test fixture. CI fails if that leaves a diff.
