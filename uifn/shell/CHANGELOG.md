# Changelog

## 0.1.0-experimental.20

- Update the exact pins for `@uifn/core`.

## 0.1.0-experimental.19

- Update exact dependencies to `@uifn/core` 0.0.56 and `@uifn/theme` 0.0.17.

## 0.1.0-experimental.18

- Update exact UIfn dependency pins for the wrapped text and hover colours of buttons and badges.

## 0.1.0-experimental.17

- Update exact UIfn pins for `@uifn/core` 0.0.54; no code changes.

## 0.1.0-experimental.16

- Update UIfn dependencies for the selection item ID and typeahead fixes.
- Update exact UIfn dependency pins for this release.

## 0.1.0-experimental.15

- Update dependency pins for the arrow-key focus fixes in @uifn/core.

## 0.1.0-experimental.14

- Update exact UIfn dependency pins for the ContextMenu viewport release.
- Update exact UIfn dependency pins for the version step of the composed Svelte form controls.

## 0.1.0-experimental.13

- Update exact UIfn pins for `@uifn/core` 0.0.44; no code changes.

## 0.1.0-experimental.12

- Update dependency pins for the scroll-area thumb fix in @uifn/core.

## 0.1.0-experimental.11

- Update the exact UIfn pins.

## 0.1.0-experimental.9

- Align exact UIfn dependencies with the `@uifn/core` release that requires an ID source; no code changes.

## 0.1.0-experimental.8

- Add `createSearch()` to the command registry: a search session of its own, whose searches, snapshot and subscribers are independent of other sessions and of the registry's shared one.
- Add `hasRightPanel`, which says whether the layout was created with the `rightPanel` option.
- Command search matches accented labels and keywords from an unaccented query (`reg` finds `Réglages`) through @uifn/core 0.0.31.
- A command registered after a search joins that session's results at once when it matches the last query and context, including while search sources are still loading.
- A command registered from another command's `when` while a search is matching joins that search's results. A command re-registered that way under an id already checked joins too. Each registration is checked once per search, and commands registered by those late commands wait for the next search, so a `when` that keeps disposing and re-registering commands still lets the search finish.
- A command search session's shutdown and a destroyed shortcut registry no longer notify a subscriber that unsubscribed meanwhile; a destroyed shortcut registry tells its remaining subscribers once, so a `ShortcutHint` that outlives it stops showing its label.

## 0.1.0-experimental.7

- Align exact UIfn dependencies with the composed Svelte components release.

## 0.1.0-experimental.6

- Align exact UIfn dependencies with the popup fixes.

## 0.1.0-experimental.5

- Use the current UIfn core.

## 0.1.0-experimental.4

- Use the current UIfn core.

## 0.1.0-experimental.3

- Use the current UIfn core.

## 0.1.0-experimental.2

- Use the current UIfn core.

## 0.1.0-experimental.1

- Add a shell layout controller with a resizable sidebar, an optional right panel, a configurable top bar, and storage-backed layout preferences.
- Add scoped keyboard shortcuts, timed chords, conflict reporting, and platform labels.
- Add ranked commands with recent use, optional search sources, and error reporting.
