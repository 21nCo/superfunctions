# Changelog

## 0.0.58

- Update the exact pins for `@uifn/registry`, `@uifn/components`, `@uifn/components-react`, `@uifn/components-solid`, `@uifn/components-svelte`.

## 0.0.57

- Update the UIfn dependency pins for stricter theme validation.

## 0.0.56

- Update exact UIfn dependency pins for the wrapped text and hover colours of buttons and badges.

## 0.0.55

- `buildCompatibilityPanel` no longer returns `generatorSha256`: the signed registry catalog does not record that fingerprint.
- Update the exact `@uifn/registry` pin.

## 0.0.54

- Update the exact registry dependency to 0.0.53.

## 0.0.53

- Update exact UIfn dependency pins for this release.

## 0.0.52

- Update exact UIfn dependency pins for this release.

## 0.0.51

- Update exact UIfn dependency pins for the scroll-area scrollbars.

## 0.0.50

- Update UIfn dependencies for the selection item ID and typeahead fixes.

## 0.0.49

- Update dependency pins for the arrow-key focus fixes in @uifn/core.

## 0.0.48

- Update generated stories for the refreshed registry catalog.

## 0.0.47

- Update exact UIfn dependency pins for the touch text size of fields.

## 0.0.46

- Update exact UIfn pins for the React context menu viewport update.
- Update exact UIfn dependency pins for the version step of the composed Svelte form controls.

## 0.0.45

- Update the exact `@uifn/registry` pin for the contained rollback of failed project writes.

## 0.0.44

- Update dependency pins for the controlled Toast list in @uifn/core.
- Update dependency pins for the scroll-area thumb fix in @uifn/core.
- Update exact UIfn pins for the styled card state fixes.

## 0.0.43

- Update the theme and registry pins and regenerated stories for the switched-off elevation shadow fix.

## 0.0.42

- Update exact UIfn pins for the styled table accessibility fixes.

## 0.0.41

- Use the registry catalog with the form control, menu selection, overlay offset, forced-colors and selector changes.

## 0.0.39

- Update generated stories for the refreshed registry catalog.

## 0.0.38

- Use the registry catalog for Toolbar keyboard navigation and for Select and Listbox typeahead.

## 0.0.37

- Use the registry catalog for the Svelte popup style fix.

## 0.0.36

- Update generated stories for the refreshed registry catalog.

## 0.0.35

- Use the registry catalog for the shared core primitive runtime.

## 0.0.34

- Align exact UIfn dependencies with the @uifn/core editable selection fixes and the @uifn/adapter-kit shared event translation.

## 0.0.33

- Align exact UIfn dependencies with the @uifn/core 0.0.32 and @uifn/components 0.0.23 Command and Combobox keyboard fixes.

## 0.0.32

- Align exact UIfn dependencies with the @uifn/core 0.0.31 locale matcher fix.

## 0.0.31

- Align exact UIfn dependencies with the composed Svelte components release.

## 0.0.30

- Align exact UIfn dependencies with the popup fixes.

## 0.0.29

- Align exact UIfn dependencies with the styled data display release.

## 0.0.28

- Align exact UIfn dependencies with the Combobox filter fix.

## 0.0.27

- Align exact UIfn dependencies with the styled selection follow-ups.

## 0.0.26

- Align exact UIfn dependencies with the styled selection and navigation update.

## 0.0.25

- Align exact UIfn dependencies with the styled overlay update.

## 0.0.24

- Update exact UIfn package versions for the styled controls.

## 0.0.23

- Update exact UIfn package versions for the new theme color roles.

## 0.0.22

- Update exact UIfn package versions for the Toast button fix.

## 0.0.21

- Update exact UIfn package versions for `Select.Native`.

## 0.0.20

- Update exact UIfn package versions for the coarse-pointer control size tokens.

## 0.0.19

- Update exact UIfn package versions for the profile storage conflict protection.

## 0.0.18

- Update exact UIfn package versions for the profile persistence change.

## 0.0.17

- Update exact UIfn package versions for shape-aware styled components.

## 0.0.16

- Update exact UIfn package versions for the appearance boot and apply APIs.

## 0.0.15

- Update exact UIfn package versions for saved appearance profiles.

## 0.0.14

- Update exact UIfn package versions for token and registry hardening.

## 0.0.13

- Update exact UIfn package versions for the Field control change (UIF-117).

## 0.0.12

- Update exact UIfn package versions for the `@uifn/svelte` ARIA reference fix.

## 0.0.11

- Update exact UIfn package versions for brand palette support.

## 0.0.10

- Update `@uifn/theme` to 0.0.6 and `@uifn/registry` to 0.0.9, and regenerate the story metadata for the new Registry catalog.

## 0.0.9

- Update exact UIfn package versions for the public color roles.

## 0.0.8

- Update exact UIfn package versions for the token import.

## 0.0.7

- Update the exact workspace dependencies to @uifn/registry 0.0.6, @uifn/theme 0.0.3.

## 0.0.6

- Update runtime dependencies to `@uifn/theme` 0.0.2 and `@uifn/registry` 0.0.5.

## 0.0.5 - 2026-12-01

- The compatibility panel imports `buildRegistry` from the `@uifn/registry` package it depends on instead of bundling registry source, so the release build no longer needs registry's own dependencies. 0.0.4 was never published: its release build failed on that bundle. No other changes.

## 0.0.4 - 2026-11-30

- Depends on `@uifn/registry` 0.0.4. It bundles `@uifn/registry` 0.0.4, whose `uifn` command adds `--version` and refuses to run when the `uifn` front door expects another version, and regenerated the story inventory and workbench stories for its new catalog hash. No other changes.

## 0.0.3

- Depends on `@uifn/registry` 0.0.3, and regenerated the story inventory and workbench stories for its new catalog hash. No other changes.

## 0.0.2

- Bundles `@uifn/registry` 0.0.2, so the compatibility panel verifies the registry catalog with the schema-v2 signature envelope against the AWS KMS trust root (key id `a72cc93c0e85e7af79cf582c`). Schema-v1 signatures are no longer accepted.
