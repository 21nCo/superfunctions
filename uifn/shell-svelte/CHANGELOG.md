# Changelog

## 0.1.0-experimental.14

- Update the exact pins for `@uifn/components-svelte`, `@uifn/dom`, `@uifn/shell`, `@uifn/svelte`.

## 0.1.0-experimental.13

- Update the exact `@uifn/shell` dependency to 0.1.0-experimental.19 and refresh the exact framework and theme pins.

## 0.1.0-experimental.12

- Update exact UIfn dependency pins for the wrapped text and hover colours of buttons and badges.

## 0.1.0-experimental.11

- Update exact UIfn pins for `@uifn/core` 0.0.54; no code changes.

## 0.1.0-experimental.10

- Update UIfn dependencies for the selection item ID and typeahead fixes.
- `SidebarItem` and `SidebarSection` also work outside `AppShell`: labels stay visible, and lists can be nested.
- Update exact UIfn dependency pins for this release.

## 0.1.0-experimental.9

- Update dependency pins for the arrow-key focus fixes in @uifn/core.

## 0.1.0-experimental.8

- Update exact UIfn dependency pins for the ContextMenu viewport release.
- Update the @uifn/components-svelte pin for the composed Checkbox, RadioGroup and FileUpload.

## 0.1.0-experimental.7

- Update exact UIfn pins for `@uifn/core` 0.0.44; no code changes.

## 0.1.0-experimental.6

- Update dependency pins for the scroll-area thumb fix in @uifn/core.

## 0.1.0-experimental.5

- Update the exact UIfn pins.

## 0.1.0-experimental.3

- Update exact UIfn pins for Toolbar keyboard navigation, Select and Listbox typeahead, portal containers and the required ID source in `@uifn/core`.

## 0.1.0-experimental.2

- Fix the Svelte shell build against the published `@uifn/components-svelte` types while preserving component recipe defaults.

## 0.1.0-experimental.1

- Add `AppShell`, `Sidebar`, `SidebarSection`, `SidebarItem`, `SidebarToggle`, `TopBar` and `PanelToggle` for Svelte, driven by the `@uifn/shell` layout controller.
- Add `CommandPalette` (opens on `Mod+K`, grouped and ranked commands with icons and shortcut hints, `>` command mode, app search sources, focus return), `ShortcutHint` and `useShortcuts`, and re-export `createCommands` and `createShortcuts`.
- Add `SettingsLayout` (section list beside the section on wide screens, list then section on narrow screens) and `AppearanceSettings` (mode, paired light and dark colour schemes grouped by family with swatches, shape, typeface, interface size and density, showing only the axes an appearance policy makes editable, with live changes, saving through a store and a reset to the policy defaults).
- Add `AppearanceProfiles`: save the current appearance as a named profile, see each profile's colour scheme, shape, typeface and size, and apply, rename or delete it (with confirmation; deleting the active profile keeps the current appearance unsaved), on a `@uifn/theme` profile store.
- Align exact UIfn dependencies with @uifn/core 0.0.31, whose locale matcher lets the command palette match accented labels from an unaccented query.
- Narrow-screen overlays: Tab orders frames like other stops (inside open shadow roots, by tabindex scope); focus removed inside a component's open shadow root returns to the overlay; removing the `panel` snippet closes its sheet; focus moves to `main` when the sidebar holding it is removed; the sidebar overlay and `<SidebarToggle>` on narrow screens need a rendered `<Sidebar>` (the shell context adds `sidebarMounted` and `sidebarOverlayOpen`). `SidebarItem` keeps a caller's `aria-label` and `title`, and `SidebarSection` a caller's `role` and `aria-labelledby`, where the computed ones don't apply. The README lists the remaining limits (keys inside frames, focus in closed shadow roots, constrained containers).
- The command palette relies on @uifn/core 0.0.32 for Space, the initial selection and the active row, and drops its own workarounds for them.
- A palette shortcut bound to a key the palette also handles (Escape, or `Mod+Enter`) runs one action per keystroke, and a shortcut that cannot be registered (a duplicate id or unparsable keys) is reported with `console.error` instead of throwing from the component.
- The palette's close button gets the shell's ghost icon-button hover and pressed styles.
- Settings screens: a `SettingsLayout` nested in a section keeps its own focus when the outer layout updates, and replacing the shown section's `content` moves focus to its heading. `AppearanceSettings` reports a store that throws, returns `false`, or whose `save` promise rejects or resolves to `false` through `onerror` (or the console) instead of an unhandled error, keeps a default label for an `undefined` label map entry, and freezes the nested default label maps (`FrozenLabels`). `AppearanceProfiles` shows its appearance-save note when an asynchronous `appearanceStore` rejects or resolves to `false`.
- `AppearanceProfiles` with profiles changed elsewhere through the same store: an open rename draft closes once its profile is removed, replaced or renamed, instead of renaming a replacement with the same id; Apply, Rename, Delete and a cancelled rename on a stale row refresh the list and keep focus on the row or the name field; focus after a delete goes to the next profile the store still holds. A new profile saves the `policy` defaults the screen shows for choices never made, and the policy default in place of a choice the policy does not allow. The summary names a theme the policy fixes by its family among every registered theme, and in light or dark mode names the theme that mode shows rather than the paired picker's family when the policy fixes that side.
- A `<Sidebar>` replaced by another (`{#key}`, or `{#if}` between two) while the narrow-screen overlay is open keeps the overlay's focus return when an update lands between the two: the shell keeps the opener while the layout still has the overlay open, the replacement takes it back when it reopens the overlay, and focus goes to the new button of the same `<SidebarToggle>` or `<PanelToggle>` when that toggle rendered it again in between (toggles carry a `data-uifn-shell-opener` instance token). Focus no longer returns to the opener when an overlay has opened again before the return runs; that overlay returns it when it closes.
- The replacement takes the kept opener back only while focus is lost or still on the element the shell itself moved it to after the `<Sidebar>` went away. When the app has moved focus elsewhere since (for example to `main` on navigation, after focus returned to an opener that stayed mounted), Escape on the reopened overlay returns focus there, and a control outside the shell that was focused before the `<Sidebar>` went away gets focus back when it brings it back. The focus return queued when an overlay closes leaves focus the app moved in the meantime (to a reachable element outside the closed overlay, such as `main` from a page mounted in the same update).
- The `AppearanceProfiles` summary names a theme by a family that lists it only on its other side only when users can pick that side: a light theme the policy fixes to a dark theme reads as its own family (`Light · High contrast`) whichever family is selected, so changing the unused dark theme no longer changes the light-mode name.
- A palette mounted in another document (a frame's) marks the Escape that closes it on that document, where its dialog listens, instead of the top document, so its own shortcut, when bound to Escape, no longer reopens it there.
