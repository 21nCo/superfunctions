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

- Preserve what the user typed or cleared in an Input or Textarea when the app replaces its element and later changes the reset default.

## 0.0.52

- Every rendered part carries `data-scope` (the primitive, such as `tabs` or `date-picker`) and `data-part` (the part, such as `trigger` or `hidden-input`), so an app can style it from any CSS.
- Menu, Popover, Tooltip, Select and the other popups without a Portal part now mount in the `container` given to their Positioner or Content, instead of ignoring it. Generated ARIA references to such a popup are kept while its container is not attached yet.
- A Root's `environment` can set a default container for its portaled parts through the `portalContainer` capability.
- In an app that already sets a shadow root as the container, popups now open there, and styled ones need the UIfn stylesheet (`@uifn/components/styles.css`) inside it. In development, the environment's `warn` reports a shadow root that lacks it as `UIFN_PORTAL_STYLESHEET_MISSING`.
- `Textarea.Root` supports `bind:value`, also for text typed before the scripts load. Typing in the middle keeps the caret and undo.
- Input and Textarea: text typed while the app gives no value stays when another prop changes, when the props come as one rebuilt object, and when the app swaps the element it draws. A value the app takes away empties the field, also when it started as `undefined`.
- Input and Textarea: a form reset puts typed text back to the `defaultValue`, also when the app took the text with `bind:value` or `oninput` from an unset value. This lifts the known limit of 0.0.41. Text the app gave shows again on the next update; clear it in the form's `onreset`.
- Input and Textarea: what the app stores or clears in the form's `onreset` is shown, on a real click as well as after `form.reset()`.
- Input and Textarea call an input handler given as `on:input` or in an `on` object too. A Textarea did before; an Input dropped it.
- Changed: an Input without a `value` now also tells the app once of text typed before the scripts loaded.
- Dates and numbers typed in an Input with a `defaultValue` and no value are not rewritten while they are typed.
- `Menu.Item`, `ContextMenu.Item` and `Menubar.Item` accept `onSelect`. It receives the menu's select event once each time the item is chosen by click, Enter or Space, before the root's `onItemSelect`; `event.preventDefault()` keeps the menu open. It used to listen for the DOM `select` event, which reports selected text; `onselect` still does.
- `closeOnSelect` is a declared input of the Menu, ContextMenu and Menubar roots.
- `Switch.Root` accepts `readOnly`: the switch shows its value and ignores changes by the user.
- Button, Input, Textarea, Badge, Label and the other static parts no longer bundle the focus and pop-up code.
- Parts without a modal no longer bundle the modal manager.
- Update exact UIfn dependency pins for this release.

## 0.0.51

- The scroll area's scrollbars appear when its content overflows and follow scrolling. Drag a thumb to scroll. Styled replacement bars also scroll when you press the track or wheel over them. `@uifn/svelte/dom-bindings` exports the new `scrollViewportDomBinding`.
- Update exact UIfn dependency pins for the scroll-area scrollbars.

## 0.0.50

- Update UIfn dependencies for the selection item ID and typeahead fixes.

## 0.0.49

- Update dependency pins for the arrow-key focus fixes in @uifn/core.

## 0.0.48

- `Switch.Control` is named by the rendered `Switch.Label`. An explicit `aria-label` or `aria-labelledby` on the control wins, also when the app writes it on the element through `bind:ref`; when that name is removed, the label names the control again. The default `Switch.Label` span no longer has a `for`; a label rendered through a snippet keeps it, and an app's own `for` now wins there.

## 0.0.47

- Update exact UIfn dependency pins for the touch text size of fields.

## 0.0.46

- Update exact UIfn pins for the React context menu viewport update.
- Update exact UIfn dependency pins for the version step of the composed Svelte form controls.

## 0.0.45

- Update exact UIfn pins for `@uifn/core` 0.0.44; no code changes.

## 0.0.44

- Update dependency pins for the controlled Toast list in @uifn/core.
- `Toast.Viewport` follows a `$state` `toasts` array that is changed in place, for example with `push`. An entry keeps a `duration` it inherits, such as one from a class getter.
- Update dependency pins for the scroll-area thumb fix in @uifn/core.
- Setting `dir="ltr"` on a mounted scroll area now reaches the DOM.
- Update exact UIfn pins for the styled card state fixes.

## 0.0.43

- Update exact UIfn dependency pins for the switched-off elevation shadow fix.

## 0.0.42

- Table roots carry the rendered header height as `--uifn-table-header-rendered-size`, so styled scroll padding clears a tall sticky header. `@uifn/svelte/dom-bindings` exports the matching `stickyHeaderDomBinding`.
- Update exact UIfn pins for the styled table accessibility fixes.

## 0.0.41

- Input: typing in the middle of a bound value no longer moves the caret, breaks undo or clears a half-typed date or number.
- What a person types, ticks or picks in a server-rendered Input, Checkbox, RadioGroup or `Select.Native` before the scripts load stays, and the app is told once. An Input tells the app only when the app gives it a `value` (an empty string counts). Text typed in a Textarea without a `value` stays too. A Textarea's text is in the server HTML.
- Checkbox and RadioGroup: a click on the label text changes the control, on screen, in the form and in the app.
- Button: `href` renders a link with the button look and without the button-only attributes. A disabled or loading link cannot be followed.
- FileUpload: the trigger opens the device's file picker, and the choice reaches `onFilesChange`, `bind:files` and the form. The same file can be chosen again, and a cancelled picker keeps the earlier choice.
- Input: when the app gives a value later, that value becomes what a reset goes back to. A `defaultValue` that is taken away leaves an empty default instead of the text `null`, in an Input and in a Textarea.
- An Input that is a checkbox or radio and has no value sends `on`, also after its `defaultValue` is taken away or when it was a text field somebody typed in.
- Known limit: in an Input without a `value`, a form reset keeps text typed after the scripts loaded instead of going back to the `defaultValue`. The screen and the form agree.
- Menu, ContextMenu and Menubar accept `onItemSelect` and `closeOnSelect`; see `@uifn/core` 0.0.40.
- In an open Menu or ContextMenu, focus stays on a control inside the menu while the highlight stays the same.
- In an open Menubar, Enter or Space on a control inside the menu no longer moves focus back to the highlighted item, so a button there gets its click.
- Accept `sideOffset`, `alignOffset` and `collisionPadding` as Popover, HoverCard and Tooltip inputs.
- Update the exact UIfn pins.

## 0.0.39

- Update exact UIfn dependency pins for theme stylesheet validation.

## 0.0.38

- Select and Listbox: typing moves the highlight to the item whose text starts with what was typed. Repeating a character cycles through the matches, disabled items are skipped, and a closed Select stays closed.
- A container selector that matches nothing falls back to the document body instead of failing the mount.
- Toolbar: Tab enters the toolbar on one button, and the arrow keys, Home and End move between its enabled, visible buttons.

## 0.0.37

- Update exact UIfn pins for the popup width fix in `@uifn/dom`: an open Select, Combobox or Autocomplete popup keeps its size while the keyboard moves the highlight.

## 0.0.36

- Apply inline CSS strings after generated part styles, including during reactive updates.

## 0.0.35

- Update dependency pins for the shared core primitive runtime.

## 0.0.34

- DOM events are translated with the shared `toUIFnPartEvent` from @uifn/adapter-kit; the events handlers receive are unchanged.

## 0.0.33

- Align exact UIfn dependencies with the @uifn/core 0.0.32 and @uifn/components 0.0.23 Command and Combobox keyboard fixes.
- Part events pass the key's `keyCode` on to core, so the Enter that confirms a WebKit IME composition (key code 229) is left to the IME.

## 0.0.32

- Align exact UIfn dependencies with the @uifn/core 0.0.31 locale matcher fix.

## 0.0.31

- Align exact UIfn dependencies with the composed Svelte components release.

## 0.0.30

- Bind the Combobox popup to its input when the trigger is omitted.

## 0.0.29

- Use @uifn/core 0.0.28 with the matching adapter kit and DOM bindings.

## 0.0.28

- Combobox honours its `filter` prop through @uifn/core 0.0.27; the unimplemented `virtualization` prop is removed.

## 0.0.27

- Keep the keyboard-highlighted Select, Combobox and Autocomplete option in view through @uifn/dom.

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

- `Input.Root` and `Textarea.Root` rendered inside `Field.Root` become the field's control: `Field.Label` names them, and the field's state, rendered description and rendered error reach them, with no ids written by the app. An explicit `id` on the control is kept and the label follows it. When a field holds both `Field.Control` and an input, the first one rendered is the control and the second is reported with an `UIFN_FIELD_CONTROL_DUPLICATE` warning.
- Update exact UIfn package versions.

## 0.0.12

- Generated `aria-labelledby`, `aria-describedby`, `aria-errormessage` and `aria-controls` references point only at rendered parts after mount. A part that mounts later is referenced again, and SSR output keeps the references until hydration. Parts portalled into a container that is not attached yet count as rendered.
- An app's own non-blank `aria-label` removes the generated `aria-labelledby` unless the part requires it, an app's own reference the part accepts is never removed, and ids the app passes through `descriptionId` or `errorId` are kept.
- Update exact UIfn package versions.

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
- An app that imports one primitive no longer bundles unrelated primitives such as the QR-code generator (Tabs fixture: 70,367 to 38,754 gzip bytes).
- Each primitive's definition lists the shared `@uifn/dom` adapter installers it uses (overlay, menu, popup, navigation menu, roving focus or range gesture) with its own parts and state keys, so a Tabs-only app bundles neither the Dialog, Select, Menu or Slider bindings nor any other primitive's roving-focus, gesture or popup parts, and only primitives that position a popup bundle floating-ui.
- `SveltePrimitiveBridge` now wires only the `@uifn/dom` bindings a definition lists in `domBindings`. A hand-built `SveltePrimitiveDefinition` without `domBindings` no longer gets a focus trap, roving focus, menu or popup wiring, or range gestures. List the `@uifn/dom` adapter installers in `domBindings` (what generated definitions do, bundling only that primitive's bindings), or use the new `@uifn/svelte/dom-bindings` subpath: its installers and `svelteDomBindingsFor({ name, family })` look the definition's parts up by its catalog `name`, which bundles every primitive's bindings.
- The bridge no longer special-cases a definition named `Menubar`: Menubar's focus transfer after Svelte's DOM commit now comes from the definition's `commitFocus`. A hand-built Menubar definition sets `commitFocus: svelteMenubarCommitFocus` (from `@uifn/svelte/dom-bindings`), as the generated one does.
- Depends on `@uifn/core` 0.0.3, `@uifn/dom` 0.0.2 and `@uifn/adapter-kit` 0.0.2.

## Unreleased - 2026-07-18

- Replaced the partial handwritten adapter with generated Svelte 5 compounds for all 69 stable primitives and 465 anatomy parts.
- Routed reactive inputs through `controller.update` without recreating controllers or DOM ownership resources.
- Added typed snippets, render actions, bindable controlled values, element refs, portal targets, and native form participation.
- Switched publishing to standard Svelte packaging with compiled `dist` JavaScript, declarations, Svelte metadata, and direct primitive subpaths.
- Added clean packed-consumer SSR/hydration and production-build verification in Chromium, Firefox, and WebKit.
- Removed raw repository TypeScript entrypoints and legacy public machine factories.

## 0.0.1 - 2026-03-20

- Marked `@uifn/svelte` as GA in the initial release contract.
- Aligned Svelte peer range with the documented support matrix.
- Added package release-hygiene metadata and npm ignore rules for tests.
- Documented deterministic Avatar fallback and adapter-only `VirtualizedList` overscan/render contract.
