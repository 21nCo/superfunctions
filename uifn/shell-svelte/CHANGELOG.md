# Changelog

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
