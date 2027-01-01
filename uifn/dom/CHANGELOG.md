# Changelog

## 0.0.56

- Update the exact pins for `@uifn/core`.

## 0.0.55

- Update the UIfn dependency pins for stricter theme validation.

## 0.0.54

- Update exact UIfn dependency pins for the wrapped text and hover colours of buttons and badges.

## 0.0.53

- Update exact UIfn pins for `@uifn/core` 0.0.54; no code changes.

## 0.0.52

- Update the exact Core dependency to 0.0.53.

## 0.0.51

- Update exact UIfn dependency pins for this release.

## 0.0.50

- A placed popup has `data-reference-hidden` and `data-escaped` only while they are true, without a value, like the other state attributes. They used to be `"true"` or `"false"` all the time: select `[data-escaped]` instead of `[data-escaped="true"]`.
- Portals can read their default container from an environment of their own: `createUIFnPortal` takes `environment`, the overlay, popup and menu bindings take `portalEnvironment`, and `resolveUIFnPortalTarget` takes it as a third argument. The adapter bindings pass the `container` of a Positioner or Content part to the portal. An input-only popup stays in place unless it has a container. An environment that sets no default container leaves the scope's in force, and one that sets neither `mode` nor `warn` leaves the warnings to the scope. Adapter bindings that portal a popup say so in `popup`, for an adapter whose framework has to own that portal.
- In development, a shadow root that holds styled popups without the UIfn stylesheet is reported once to the environment's `warn` as `UIFN_PORTAL_STYLESHEET_MISSING`. Headless parts, normal elements and a stylesheet that is still loading are not reported.
- A modal dialog in a shadow root or a nested container makes only its background inert, never its own container, and gives the background back when dialogs close in any order.
- A list, menu or other popup opened from inside a dialog stays usable and can scroll on iOS, wherever it is mounted.
- The menu binding places a menu at `bottom-start`, `bottom-end`, `top-start` or `top-end` and turns it to the other side when there is no room.
- `acquireUIFnDomPlatformForAdapter` gives framework bindings a platform without the modal manager's code. Reading `modals` from such a platform throws until a modal overlay has opened; use `acquireUIFnDomPlatform` for direct access.
- The package no longer reads `import.meta`, so an app bundled as a plain script builds without a warning.
- Update exact UIfn dependency pins for this release.

## 0.0.49

- Add `createUIFnScrollViewportAdapterBinding` so a scroll area's bars take their size from the viewport and follow its scrolling. Drag a thumb or use the scrollbar keys to scroll. Styled replacement bars also scroll when you press the track or wheel over the bars or corner.
- Update exact UIfn dependency pins for the scroll-area scrollbars.

## 0.0.48

- Update UIfn dependencies for the selection item ID and typeahead fixes.

## 0.0.47

- Update dependency pins for the arrow-key focus fixes in @uifn/core.

## 0.0.46

- Update exact UIfn pins for the Switch accessible name fix.

## 0.0.45

- Update exact UIfn dependency pins for the touch text size of fields.

## 0.0.44

- Let context menu content that the application composes scroll while it is taller than the viewport, keep its open flyout outside the scrolling area, and reveal the row a keyboard move highlights without scrolling the page.
- Update exact UIfn dependency pins for the version step of the composed Svelte form controls.

## 0.0.43

- Update exact UIfn pins for `@uifn/core` 0.0.44; no code changes.

## 0.0.42

- Update dependency pins for the controlled Toast list in @uifn/core.
- Dragging a scroll-area thumb keeps the grabbed point under the pointer, also in RTL. The position used to be measured against the moving thumb itself, so it jumped. The thumb stays with the pointer when its track or content changes size during a drag.
- Update dependency pins for the scroll-area thumb fix in @uifn/core.
- Update exact UIfn pins for the styled card state fixes.

## 0.0.41

- Update exact UIfn dependency pins for the switched-off elevation shadow fix.

## 0.0.40

- Add `createUIFnStickyHeaderAdapterBinding`, which publishes a sticky header row's rendered height on the scrolling root.
- The same binding scrolls keyboard focus clear of the sticky header in Firefox, which leaves a control where it is when part of it is already in view. The README shows how a plain HTML table installs it.
- Update exact UIfn pins for the styled table accessibility fixes.

## 0.0.39

- `createUIFnNativeFilePickerCapability`: `pick` takes an optional `signal` that ends an open pick and removes its listeners.
- `createUIFnNativeFilePickerCapability`: a cancel by the person rejects with an `AbortError` instead of `UIFN_FILE_REJECTED`, so a FileUpload that uses it goes back to its earlier state instead of ending in an error. Code that calls `pick` itself and looks for `UIFN_FILE_REJECTED` after a cancel has to look for the `AbortError` now.
- A Menu or ContextMenu no longer moves focus back to the highlighted item while the highlight stays the same and focus is on another control inside the menu. In Svelte, any key press on such a control moved focus away, so a button lost its Space press. A letter that matches an item still moves the highlight and focus.
- The shared overlay binding reads `sideOffset`, `alignOffset` and `collisionPadding` from the controller state and follows later changes, so they reach the positioner (side offset 5 and collision padding 8 by default). This also covers direct `createUIFnOverlayDomBinding` calls: for Popover, HoverCard and Tooltip set the values on the controller, because the options of the same name now apply only to controllers without these fields.
- Treat a malformed selector as matching nothing instead of throwing a raw `SyntaxError`: a tour anchor resolves to no target, and a portal container or environment default container falls back as any unmatched selector does, with one development warning.
- Keep a mounted portal, its options and its dismissable-layer branch when an update is rejected.
- Find menu items by comparing `data-value` exactly, so values with quotes, backslashes or line breaks resolve without building a selector.
- Update the exact UIfn pins.

## 0.0.37

- Update exact UIfn dependency pins for theme stylesheet validation.

## 0.0.36

- Portals accept a default container for the whole environment through the `portalContainer` capability (`UIFN_PORTAL_CONTAINER_CAPABILITY`). A part's own container still comes first. A container selector that matches nothing now falls back to the default, then to the document body, with one development warning instead of an error. A container function is no longer called while the portal is disabled.
- DOM scopes without an ID source name themselves `uifn-dom-<n>`; `createUIFnDomScope({ root })` keeps working with the stricter core environments.
- Mounted Toolbar controls take part in roving keyboard focus. The Tab stop is recalculated when a control is disabled, hidden or shown again.

## 0.0.35

- A Select, Combobox or Autocomplete popup that matches its trigger's width now writes a width that browsers keep exactly when a framework rewrites the style attribute, so an open Svelte popup no longer resizes while the keyboard moves the highlight or reports `ResizeObserver` loop errors.

## 0.0.34

- Update exact UIfn pins for the styled Svelte string-style update.

## 0.0.33

- Update dependency pins for the shared core primitive runtime.

## 0.0.32

- Align exact UIfn dependencies with the @uifn/core editable selection fixes and the @uifn/adapter-kit shared event translation.

## 0.0.31

- Align exact UIfn dependencies with the @uifn/core 0.0.32 and @uifn/components 0.0.23 Command and Combobox keyboard fixes.

## 0.0.30

- Align exact UIfn dependencies with the @uifn/core 0.0.31 locale matcher fix.

## 0.0.29

- Align exact UIfn dependencies with the composed Svelte components release.

## 0.0.28

- Keep portal styling defaults separate from caller attributes and let an input anchor a popup when the trigger is omitted.
- An Escape that dismisses a layer no longer also closes a surrounding native modal `<dialog>`, even when a handler stops the keydown; the next Escape still does. A layer without a dismissal handler leaves Escape alone. A handler's own `requestClose()` on that dialog still closes it.

## 0.0.27

- Use @uifn/core 0.0.28.

## 0.0.26

- Use @uifn/core 0.0.27.

## 0.0.25

- Keep the keyboard-highlighted option of a Select, Combobox or Autocomplete popup in view inside the popup, and carry a component root's size and the nearest density onto portalled popups, menus and overlays.

## 0.0.24

- Use the current UIfn core.

## 0.0.23

- Align exact UIfn dependencies with the styled overlay update.
- Keep styled context menus within the viewport when the binding owns their complete flyout list.

## 0.0.22

- Update exact UIfn package versions for the styled controls.

## 0.0.21

- Update exact UIfn package versions for the new theme color roles.

## 0.0.20

- Update exact UIfn package versions for the Toast button fix.

## 0.0.19

- Update exact UIfn package versions for `Select.Native`.

## 0.0.18

- Update exact UIfn package versions for the coarse-pointer control size tokens.

## 0.0.17

- Update exact UIfn package versions for the profile storage conflict protection.

## 0.0.16

- Update exact UIfn package versions for the profile persistence change.

## 0.0.15

- Update exact UIfn package versions for shape-aware styled components.

## 0.0.14

- Update exact UIfn package versions for the appearance boot and apply APIs.

## 0.0.13

- Update exact UIfn package versions for saved appearance profiles.

## 0.0.12

- Update exact UIfn package versions for token and registry hardening.

## 0.0.11

- Update exact UIfn package versions for the Field control change (UIF-117).

## 0.0.10

- Update exact UIfn package versions for the `@uifn/svelte` ARIA reference fix.

## 0.0.9

- Update exact UIfn package versions for brand palette support.

## 0.0.8

- Update `@uifn/core` to 0.0.9.

## 0.0.7

- Update exact UIfn package versions for the public color roles.

## 0.0.6

- Update exact UIfn package versions for the token import.

## 0.0.5

- Update the exact workspace dependencies to @uifn/core 0.0.6.

## 0.0.4

- Use @uifn/core 0.0.5.

## 0.0.3 - 2026-11-30

- Depends on `@uifn/core` 0.0.4. No other changes.

## 0.0.2 - 2026-11-03

- Adds the adapter installers that `@uifn/react`, `@uifn/svelte` and `@uifn/solid` definitions list to wire a mounted primitive: `uifnOverlayAdapterBinding`, `uifnTourOverlayAdapterBinding`, `uifnMenuAdapterBinding`, `uifnNavigationMenuAdapterBinding`, `createUIFnPopupAdapterBinding` (the trigger part, the reference parts and whether to match the reference width), `createUIFnRovingFocusAdapterBinding` (a state key and value-scoped parts, or a roving target such as `uifnMenubarRovingTarget`) and `createUIFnRangeGestureAdapterBinding` (a gesture driver, then the surface parts and entry parts). The installers take these from the definition instead of looking them up by primitive name, so a one-primitive app bundles only the installers and descriptors its definitions list.
- Adds one range-gesture driver per primitive (`uifnSliderGestureDriver`, `uifnAngleSliderGestureDriver`, `uifnCarouselGestureDriver`, `uifnSignaturePadGestureDriver`, `uifnSplitterGestureDriver`, `uifnImageCropperGestureDriver`, `uifnColorPickerGestureDriver`, `uifnScrollAreaGestureDriver`) and `createUIFnRangeGestureDriverBinding`, which binds a surface to one driver, so a Slider app bundles only the Slider pointer mapping. `createUIFnRangeGestureDomBinding` keeps its signature and behavior; it selects the driver by `primitive`, so it bundles all eight.
- Depends on `@uifn/core` 0.0.3, which is side-effect free.
- The package now includes this changelog.
