# Changelog

## 0.0.58

- Update the exact pins for `@uifn/adapter-kit`, `@uifn/core`, `@uifn/dom`.

## 0.0.57

- Update the UIfn dependency pins for stricter theme validation.

## 0.0.56

- Update exact UIfn dependency pins for the wrapped text and hover colours of buttons and badges.

## 0.0.55

- Update exact UIfn pins for `@uifn/core` 0.0.54; no code changes.

## 0.0.54

- Update the exact Core, DOM, and adapter-kit dependencies.

## 0.0.53

- Update exact UIfn dependency pins for this release.

## 0.0.52

- Every rendered part carries `data-scope` (the primitive, such as `tabs` or `date-picker`) and `data-part` (the part, such as `trigger` or `hidden-input`), so an app can style it from any CSS.
- `container` accepts a selector, a shadow root or a function as well as an element, on portaled parts and on `Portal`.
- Popover, Tooltip, Combobox and the other popups without a Portal part now mount in the `container` given to their Positioner or Content, instead of ignoring it. React owns that portal, so clicks and other React events work in a container outside the React root. As with Select and Menu, such a popup is not in the server's HTML, and a `container` on a Content nested in a Positioner throws.
- A Root's `environment` can set a default container for its portaled parts through the `portalContainer` capability. Without one, they use the default of the document's shared DOM scope, as in the Svelte and Solid adapters.
- In an app that already sets a shadow root as the container, popups now open there, and styled ones need the UIfn stylesheet (`@uifn/components/styles.css`) inside it. In development, the environment's `warn` reports a shadow root that lacks it as `UIFN_PORTAL_STYLESHEET_MISSING`.
- `Menu.Item`, `ContextMenu.Item` and `Menubar.Item` accept `onSelect`. It receives the menu's select event once each time the item is chosen by click, Enter or Space, before the root's `onItemSelect`; `event.preventDefault()` keeps the menu open. It used to listen for the DOM event of the same name, which reports selected text.
- `closeOnSelect` is a declared input of the Menu, ContextMenu and Menubar roots.
- `Switch.Root` accepts `readOnly`: the switch shows its value and ignores changes by the user.
- Parts without a modal no longer bundle the modal manager.
- Update exact UIfn dependency pins for this release.

## 0.0.51

- The scroll area's scrollbars appear when its content overflows and follow scrolling. Drag a thumb to scroll. Styled replacement bars also scroll when you press the track or wheel over them.
- Update exact UIfn dependency pins for the scroll-area scrollbars.

## 0.0.50

- Update UIfn dependencies for the selection item ID and typeahead fixes.

## 0.0.49

- Update dependency pins for the arrow-key focus fixes in @uifn/core.

## 0.0.48

- Update exact UIfn pins for the Switch accessible name fix.

## 0.0.47

- Update exact UIfn dependency pins for the touch text size of fields.

## 0.0.46

- Keep long ContextMenu lists built with `render` or `asChild` reachable in a short viewport, with their nested flyouts visible and clickable. Menus that fit keep their own layout.
- Update exact UIfn dependency pins for the version step of the composed Svelte form controls.

## 0.0.45

- Update exact UIfn pins for `@uifn/core` 0.0.44; no code changes.

## 0.0.44

- Update dependency pins for the controlled Toast list in @uifn/core.
- Update dependency pins for the scroll-area thumb fix in @uifn/core.
- Update exact UIfn pins for the styled card state fixes.

## 0.0.43

- Update exact UIfn dependency pins for the switched-off elevation shadow fix.

## 0.0.42

- Table roots carry the rendered header height as `--uifn-table-header-rendered-size`, so styled scroll padding clears a tall sticky header.
- Update exact UIfn pins for the styled table accessibility fixes.

## 0.0.41

- Menu, ContextMenu and Menubar accept `onItemSelect` and `closeOnSelect`; see `@uifn/core` 0.0.40.
- Accept `sideOffset`, `alignOffset` and `collisionPadding` as Popover, HoverCard and Tooltip inputs.
- Update the exact UIfn pins.

## 0.0.39

- Update exact UIfn dependency pins for theme stylesheet validation.

## 0.0.38

- Select and Listbox: typing moves the highlight to the item whose text starts with what was typed. Repeating a character cycles through the matches, disabled items are skipped, and a closed Select stays closed.
- A container selector that matches nothing falls back to the document body instead of failing the mount.
- Toolbar: Tab enters the toolbar on one button, and the arrow keys, Home and End move between its enabled, visible buttons.

## 0.0.37

- Update exact UIfn pins for the Svelte popup style fix.

## 0.0.36

- Update exact UIfn pins for the styled Svelte string-style update.

## 0.0.35

- Update dependency pins for the shared core primitive runtime.

## 0.0.34

- Align exact UIfn dependencies with the @uifn/core editable selection fixes and the @uifn/adapter-kit shared event translation.

## 0.0.33

- Align exact UIfn dependencies with the @uifn/core 0.0.32 and @uifn/components 0.0.23 Command and Combobox keyboard fixes.
- Part events pass the key's `keyCode` on to core, so the Enter that confirms a WebKit IME composition (key code 229) is left to the IME.

## 0.0.32

- Align exact UIfn dependencies with the @uifn/core 0.0.31 locale matcher fix.

## 0.0.31

- Align exact UIfn dependencies with the composed Svelte components release.

## 0.0.30

- Keep React-portalled popup size and density in sync with committed ancestor attributes.

## 0.0.29

- Use @uifn/core 0.0.28 with the matching adapter kit and DOM bindings.

## 0.0.28

- Combobox honours its `filter` prop through @uifn/core 0.0.27, and re-filters when only `filter` changes (an inline filter that gives the same result re-renders nothing); the unimplemented `virtualization` prop is removed.

## 0.0.27

- Keep the keyboard-highlighted Select, Combobox and Autocomplete option in view through @uifn/dom, and carry the root size and nearest density onto the Select, Menu and ContextMenu popups React portals itself.

## 0.0.26

- Use the current UIfn core, DOM and adapter-kit packages.

## 0.0.25

- Align exact UIfn dependencies with the styled overlay update.

## 0.0.24

- Update exact UIfn package versions for the styled controls.

## 0.0.23

- Update exact UIfn package versions for the new theme color roles.

## 0.0.22

- Update exact UIfn package versions for the Toast button fix.
- `asChild` children keep their own props, such as `role` and `tabIndex`, wherever a part leaves that prop unset. A part that asks for `type="button"` on an element without a `type` attribute (a `<span>`) gives it `role="button"` instead. A custom element (a tag with a hyphen, or a customized built-in with `is`) keeps `type="button"`, since it may forward it to a button it renders.

## 0.0.21

- Add `Select.Native`, a native `<select>` part for system pickers.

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

- Update `@uifn/core` to 0.0.9, `@uifn/dom` to 0.0.8, `@uifn/adapter-kit` to 0.0.8.

## 0.0.9

- Update exact UIfn package versions for the public color roles.

## 0.0.8

- Update exact UIfn package versions for the token import.

## 0.0.7

- Update the exact workspace dependencies to @uifn/adapter-kit 0.0.5, @uifn/core 0.0.6, @uifn/dom 0.0.5.

## 0.0.6

- Update @uifn/core to 0.0.5 and @uifn/adapter-kit and @uifn/dom to 0.0.4.

## 0.0.5 - 2026-11-30

- Depends on `@uifn/adapter-kit` 0.0.3, `@uifn/core` 0.0.4 and `@uifn/dom` 0.0.3. No other changes.

## 0.0.4 - 2026-11-03

- Imports `@uifn/core` types from the subpath that owns them (`controller`, `environment`, `parts`, `primitives`) instead of the root entry.
- An app that imports one primitive no longer bundles unrelated primitives such as the QR-code generator (Tabs fixture: 72,307 to 37,327 gzip bytes).
- Each primitive's definition lists the shared `@uifn/dom` adapter installers it uses (overlay, menu, popup, navigation menu, roving focus or range gesture) with its own parts and state keys, so a Tabs-only app bundles neither the Dialog, Select, Menu or Slider bindings nor any other primitive's roving-focus, gesture or popup parts, and only primitives that position a popup bundle floating-ui.
- Depends on `@uifn/core` 0.0.3, `@uifn/dom` 0.0.2 and `@uifn/adapter-kit` 0.0.2.

## 0.0.1 - 2026-03-20

- Marked `@uifn/react` as GA in the initial release contract.
- Aligned React peer range with the supported compatibility matrix.
- Added package release-hygiene metadata and typecheck script entry.
- Documented deterministic Avatar fallback and adapter-only `VirtualizedList` overscan/render contract.
