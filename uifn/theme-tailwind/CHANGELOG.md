# Changelog

## 0.0.24

- Update the UIfn dependency pins for stricter theme validation.
- Export `VersionedUtilityManifest` and `VersionedUtilityManifestEntry` so lint tools can share a type for UIfn and app-authored Tailwind themes. Lint packs can set per-finding default severities, with project configuration taking precedence (UIF-339).

## 0.0.23

- Update exact UIfn dependency pins for this release.

## 0.0.22

- Add `themeToTailwind4Css` to expose UIfn tokens as Tailwind v4 utilities backed by runtime CSS variables.

## 0.0.21

- Update exact UIfn dependency pins for the switched-off elevation shadow fix.

## 0.0.20

- Export `createUtilityManifest()` for lint tools that need token-backed utility names, resolved values, color role permissions, and recipe classes.
- Add the button recipe's `uifn-button--outline` class to the preset, with a transparent surface and a strong border.

## 0.0.19

- Update exact UIfn dependency pins for theme stylesheet validation.

## 0.0.18

- Align the exact dependency on @uifn/recipes.

## 0.0.17

- Update exact UIfn package versions for the new theme color roles.

## 0.0.16

- Update exact UIfn package versions for `Select.Native`.

## 0.0.15

- Update exact UIfn package versions for the coarse-pointer control size tokens.

## 0.0.14

- Update exact UIfn package versions for the profile storage conflict protection.

## 0.0.13

- Update exact UIfn package versions for the profile persistence change.

## 0.0.12

- Update exact UIfn package versions for the appearance boot and apply APIs.

## 0.0.11

- Update exact UIfn package versions for saved appearance profiles.

## 0.0.10

- Update exact UIfn package versions for token and registry hardening.

## 0.0.9

- Update exact UIfn package versions for brand palette support.

## 0.0.8

- Update `@uifn/theme` to 0.0.6, `@uifn/recipes` to 0.0.6.

## 0.0.7

- Expose scrim, focus ring and info color utilities, with an accent fallback for the focus ring.

## 0.0.6

- Update exact UIfn package versions for the token import.

## 0.0.5

- Update the exact workspace dependencies to `@uifn/recipes` 0.0.3 and `@uifn/theme` 0.0.3.

## 0.0.4

- Apply token-backed sizing to standalone and unstyled buttons with a size
  class in markup. Authored Tailwind padding utilities override the defaults.

## 0.0.3

- Update the tokens, recipes, and theme runtime dependencies to 0.0.2.

## 0.0.2

- Expose theme-backed block size and padding custom properties on the small,
  medium and large button utilities. Apps can consume these values in their CSS.
