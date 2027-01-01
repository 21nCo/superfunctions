# Changelog

## 0.0.57

- Match the version of the UIfn installer and bare package.

## 0.0.56

- Keep the core version aligned with the front door and registry CLI.

## 0.0.55

- Keep the UIfn front door, Core and Registry aligned for the wrapped text and hover colours of buttons and badges.

## 0.0.54

- Release alongside `@uifn/registry` 0.0.54 so the `uifn` front door matches both; no code changes.

## 0.0.53

- Align Core with the UIfn front door and Registry for the Solid packaging fix.

## 0.0.52

- Align the Core version with the Registry and the UIfn front door.

## 0.0.51

- Every part's props now include `data-scope` (the primitive, such as `tabs` or `date-picker`) and `data-part` (the part, such as `trigger` or `hidden-input`), so an app can style headless parts from any CSS. A `scope` or `part` the app passes in `data` wins, and so do those of an outer part whose props are passed on.
- `@uifn/core/parts` exports `createUIFnStylingHooks` and `toUIFnStylingName`, which give these names.
- The `primitives/menu`, `primitives/context-menu` and `primitives/menubar` entries export `createMenuItemSelectHandlers` and the `MenuItemSelectEvent` type, for adapters that give each item its own select handler. Such a handler runs before the root's `onItemSelect` and shares its event.
- Space changes a Switch once. It used to change it on the key press and again on the native button click. `readOnly` on Switch now blocks every change by the user.
- `BadgeProps` accept the `warning` and `info` variants.
- Tab enters a RadioGroup and a SegmentGroup at the checked choice also when the app set it. It used to land on the choice from before.
- The `errors`, `controller`, `environment`, `parts` and `primitives/overlay` ES module entries share their code with the primitive entries, so an app that uses an adapter no longer bundles a second copy.
- Primitive entries share the helper behind the static contracts and carry only their own contract. The Toast entry, for example, no longer includes Meter and Progress.
- Select, Checkbox, RadioGroup and the other selection primitives share one copy of the selection code in the ES module entries, so an app that uses several of them no longer bundles a copy for each.

## 0.0.50

- Anchor horizontal scrollbar thumbs to the resolved viewport direction.

## 0.0.49

- Keep selection item ids distinct when keys normalize to the same token, while keeping existing ids for unambiguous keys.
- Honor the environment locale for selection typeahead and filtering when the component has no locale.
- Keep Ctrl+Alt punctuation shortcuts after a plain Alt press.
- Space with Control, Alt or Meta leaves the selection and typed prefix intact in Select and Listbox. Ctrl+Space alone toggles the focused option in a multi-select Listbox.

## 0.0.48

- Listbox: the arrow keys, Home and End move focus with the highlight, so the keyboard reaches every item and the item scrolls into view. CheckboxGroup, SegmentGroup and ToggleGroup do the same.
- RadioGroup and SegmentGroup: an arrow key moves focus to the next enabled item and chooses it, as in a native radio group, and reports the new value once. All four arrow keys work whatever the orientation. A read-only group moves focus only. Home and End move focus without choosing.
- Focus follows the replacement radio when the app refreshes the items after an arrow choice, including inside a shadow root.
- These keys no longer scroll the page as well, and with Control, Alt or Meta held they are left to the browser.
- Typing in a Listbox moves focus only while the list is still enabled and not destroyed after the highlight moves.

## 0.0.47

- `Switch.Control` carries `aria-labelledby` naming the `Switch.Label` part, so the label's text names the `role="switch"` control. An explicit `aria-label` or `aria-labelledby` on the control wins. `Switch.Label`, which renders as a `span`, no longer carries a `for`.

## 0.0.46

- Release version alignment with the touch text size of fields.

## 0.0.45

- Update exact UIfn pins for the React context menu viewport update.
- Keep Core, the UIfn front door and Registry aligned for the composed Svelte form controls.
- Select, Combobox and RadioGroup keep a value that the app supplies together with new `items`, also when the old choice is no longer in the list.

## 0.0.44

- Release alongside `@uifn/registry` 0.0.44 so the `uifn` front door matches both; no code changes.

## 0.0.43

- Toast's `toasts` input stays in sync after the controller is created. A toast added to the list is shown or queued like one in the initial list, with its politeness, announcement and timer; a changed one is patched in place; a removed one is dismissed with the reason `controlled`, which `onDismiss` receives. A toast already dismissed does not return while the list still holds it, and a toast added through `actions.add` is left alone when its id was never in the list. A removed toast that was still queued is dismissed the same way, without being shown.
- Toast keeps every toast that is added from a store subscriber, and a slot freed by a removed toast goes to the queue before a toast added from `onRemove`. Content or a duration changed from a subscriber or `onAnnounce` is kept.
- Toast ignores the fields an app keeps on a `toasts` entry for itself, such as an undo callback, when the list changes after creation. A queued toast is announced with the politeness of the newest list, also when a store subscriber frees its slot during the update, and a toast added again after its id leaves the list is announced once for the new record.
- A `toasts` change that leaves a toast's duration as it is keeps its running timer, so new text does not keep the toast open longer. No timer starts when `onAnnounce` destroys the controller.
- The scroll-area thumb reaches both ends of its track: its `transform` now scales the scroll position by the space the thumb leaves free, where it used to stop after one thumb length.
- In an RTL scroll area the horizontal thumb travels from the right edge to the left, and the negative `scrollLeft` a browser reports is accepted. `state.viewport.scrollLeft` holds the distance from the inline start.
- The scroll-area root now renders a `dir` attribute when `dir` or the environment's `direction` is set, so the thumb starts at the edge the direction calls for even inside a page of the other direction. With neither set there is no attribute and the content follows the page, as before. ArrowLeft and ArrowRight move an RTL horizontal thumb the way they point.
- Changing `dir` on a mounted scroll area now changes the thumb, scroll offsets, arrow keys and root attribute together. The scroll position keeps its distance from the inline start. Removing `dir` returns all of them to the environment's direction; without one the attribute goes too and the thumb uses `ltr`, as in an area that never had a `dir`. Inside an RTL page, set `dir` or the environment's `direction`.
- An environment made with `createUIFnEnvironment` keeps the configured `direction` as an optional property, so a component can tell it from the default that `getDirection()` returns.
- Align the Core version with the UIfn front door and Registry for the styled card state fixes.

## 0.0.42

- Keep the UIfn front door, Core and Registry aligned for the switched-off elevation shadow fix.

## 0.0.41

- Align the Core version with the UIfn front door and Registry for the styled table accessibility fixes.

## 0.0.40

- Checkbox and RadioGroup: a click on the label text or another part of the label changes the control, and each change is reported once. Space and Enter on the box change it once, a read-only control stays as it is, and a form reset reports the value it puts back.
- FileUpload: `update({ files })` sets the shown files without calling `onFilesChange`. Files over a limit are refused: the earlier files stay and `onReject` is called.
- FileUpload: a picker that rejects with an `AbortError` counts as cancelled and the earlier state comes back. Every other rejection stays an error.
- FileUpload: subscribers are told when a native `File` is chosen or refused, and when files are replaced by others of the same count and size. The late result of a picker another one took over from is ignored.
- FileUpload: in Svelte and Solid, a trigger or delete button inside the dropzone no longer opens the picker through the dropzone as well.
- RadioGroup: the hidden input of a disabled item is disabled, so its label cannot change the choice.
- Button: `href` (with `target`, `rel` and `download`) gives the parts of a link; `ButtonLinkProps` is its type.
- Menu, ContextMenu and Menubar call `onItemSelect` once with the item's value when an enabled item is activated by click, Enter or Space. Disabled items and submenu triggers do not report a selection.
- `closeOnSelect` on Menu, ContextMenu and Menubar (default `true`) decides whether the menu closes after a selection. Calling `preventDefault()` on the `onItemSelect` event keeps it open for that selection.
- Enter and Space on an enabled highlighted menu item are cancelled, so one press inside a submenu activates one item. Items rendered as native buttons, button-type inputs or links still get their click, and Enter with Ctrl, Cmd, Shift or Alt on a link item keeps its browser meaning.
- Enter or Space on another control inside a menu, such as a filter input or a button, is left to that control and chooses nothing. During text composition neither key chooses an item.
- Declare `sideOffset`, `alignOffset` and `collisionPadding` as Popover, HoverCard and Tooltip inputs in the generated catalog.

## 0.0.38

- Keep the UIfn front door, Core and Registry aligned for the theme stylesheet validation update.

## 0.0.37

- **Breaking:** an environment needs an ID source. `createUIFnEnvironment` and every controller factory throw `UIFN_CORE_ENVIRONMENT_INVALID` when `scopeId`, `hydrationSeed` and `generateId` are all missing or unusable, instead of taking IDs from a process-wide counter. An overlay with an explicit `idBase` needs no other source. The framework adapters already pass IDs. See `MIGRATION.md`.
- Select and Listbox: typing moves the highlight to the item whose text starts with what was typed. Repeating a character cycles through the matches, disabled items are skipped, and a closed Select stays closed. In a Listbox, focus moves with the match.
- `UIFnPartEvent` has an optional `altGraph`, which the adapters fill in, so letters typed with AltGr count as text.
- Toolbar keyboard navigation follows the mounted items: Tab enters the toolbar on one button, and the arrow keys, Home and End move between its enabled, visible buttons.

## 0.0.36

- Align the version with the Svelte popup style fix; no code changes.

## 0.0.35

- Keep the UIfn front door, Core and Registry aligned for the styled Svelte string-style update.

## 0.0.34

- ESM primitive subpaths share core runtime modules while keeping each primitive tree-shakable. CommonJS subpaths remain self-contained bundles.

## 0.0.33

- Enter in an editable Command, Combobox or Autocomplete with `multiple` and `nullable: false` is no longer cancelled when it would toggle off the last selected option, which the control rejects, so a form submits and an enclosing shortcut runs.
- A selection primitive that a subscriber, its own `filter` or one of its callbacks destroys while an `update()`, a selection or a typed query is in flight stops there: the remaining steps of that `update()` (such as a value sync after new items) are skipped, its `filter` is not called again, and it publishes and reports nothing more, where it used to throw `UIFN_CONTROLLER_DESTROYED`. Calls made after `destroy()` are still refused.

## 0.0.32

- In an editable Command, Combobox, Autocomplete or TagsInput, Space types a space in the input instead of choosing the highlighted item.
- An editable Command, Combobox or Autocomplete created with items and no `nullable` selects nothing until an item is chosen, matching its `nullable` default; pass `nullable: false` to start on the first item. Other selection primitives still start on the first enabled item. The first enabled option the initial query shows is highlighted from the start, as it is when items arrive later.
- Editable primitives keep their options out of the Tab order (`tabIndex` -1) and mark the highlighted option with `data-highlighted`, so focus stays in the input and Tab never lands on an option.
- Enter that chooses a visible, enabled option from a shown list in a writable editable input cancels the key, so a form does not submit and a keyboard shortcut bound to the same keys does not run as well. Enter in a closed, read-only or composing input is left alone.
- A controlled input (`inputValue`) keeps the typed text until its owner syncs it, so typing in the middle of the text no longer moves the caret to the end. An owner that keeps its value (rejecting the edit) gets it back in the field at the end of the task.
- An editable Command, Combobox or Autocomplete keeps its focus and highlight on an option its query shows when the query changes, items arrive, the filter or locale changes, `reset()` restores the default query, or choosing an option makes its label the query; removing the focused option moves focus to the next shown one. Enter chooses nothing while a controlled edit waits for its owner, or when it confirms an IME composition (keyCode 229 in WebKit).
- `UIFnPartEvent` has an optional `keyCode`, which the adapters fill in; 229 marks a key the IME is handling.
- A selection primitive's own state updates made while its subscribers are being notified merge onto the queued state, so a value synced from a subscriber is no longer undone by an update queued before it.

## 0.0.31

- `createLocaleMatcher().startsWith` and `.includes` compare whole characters with their accents, so an unaccented query matches an accented label (`reg` matches `Réglages`, `cafei` matches `Caféine`). Every match the code-point comparison found before still matches, including a prefix typed partway through a syllable.

## 0.0.30

- Release alongside @uifn/registry 0.0.30 so the uifn front door matches both; no behaviour change.

## 0.0.29

- Align the core version with the source installer and the UIfn front-door package.
- A Select or Combobox with a controlled open state asks its owner to close once when several handlers of one event close it, such as a dismissing popup layer and the input both handling one Escape.

## 0.0.28

- Release alongside @uifn/registry 0.0.28 so the uifn front door matches both; no behaviour change.

## 0.0.27

- `createComboboxController({ filter })` now decides which items stay visible for a non-empty query (`filter(item, query)` replaces the default locale-aware `includes` matcher; an empty query still shows every item). Breaking: the unimplemented `virtualization` prop and the `ComboboxVirtualizationOptions` type are removed from `ComboboxProps`.
- `controller.update()` with a function or `undefined` input (a new `filter`, a removed prop) now notifies subscribers: its change metadata names functions instead of failing to serialize them.

## 0.0.26

- Keep the scoped and bare UIfn front doors aligned with the styled selection follow-ups release.

## 0.0.25

- Keep the scoped and bare UIfn front doors aligned with the selection styles release.

## 0.0.24

- Keep the scoped and bare UIfn front doors aligned.

## 0.0.23

- Align the core version with the registry and the UIfn front-door package.

## 0.0.22

- Align the core version with the updated registry and UIfn front-door package.

## 0.0.21

- `Toast.Action` and `Toast.Close` render as `type="button"` without a redundant `role`, so a toast inside a form no longer submits it.

## 0.0.20

- Add `Select.Native`, a native `<select>` part for system pickers.

## 0.0.19

- Align the core version with the updated registry and UIfn front-door package.

## 0.0.18

- Align the core version with the updated registry and UIfn front-door package.

## 0.0.17

- Align the core version with the updated registry and UIfn front-door package.

## 0.0.16

- Align the core version with the registry and the UIfn front-door package.

## 0.0.15

- Align the core version with the registry and the UIfn front-door package.

## 0.0.14

- Align the core version with the registry and the UIfn front-door package.

## 0.0.13

- Align the core version with the registry and the UIfn front-door package.

## 0.0.12

- `Input` and `Textarea` accept a `field` input, a `FieldControlBinding` read from a field's control part with `getFieldControlBinding`. The control then takes the field's control id, its name unless it has its own, its disabled, read-only, required and invalid state, and its `aria-describedby` and `aria-errormessage`. `@uifn/core/primitives/field` exports `getFieldControlBinding` and `resolveFieldControlInputs`.
- Keep the version aligned with the `uifn` front door and `@uifn/registry`.

## 0.0.11

- Keep the version aligned with the `uifn` front door and `@uifn/registry`.

## 0.0.10

- Align the core version with the registry and the UIfn front-door package.

## 0.0.9

- Keep the version aligned with the `uifn` front door and `@uifn/registry` 0.0.9.

## 0.0.8

- Align the core version with `@uifn/registry` and the `uifn` front-door package.

## 0.0.7

- Update exact UIfn package versions for the token import.

## 0.0.6

- Keep the core version aligned with the UIfn CLI and front-door package.

## 0.0.5

- Align the core version with the bare package and registry CLI.

## 0.0.4 - 2026-11-30

- Version-only release, in step with `@uifn/registry` 0.0.4 and the new `uifn` front-door package. No code changes.

## 0.0.3 - 2026-11-03

- Declared `"sideEffects": false`. Every module only declares bindings when imported, so bundlers can drop primitives an app does not import. A new test parses every shipped module and denies module-level code by default. It accepts only imports with bindings, re-exports, declarations and default exports. It walks each of them in full: binding patterns (defaults and computed keys), initializers, enum values, non-ambient namespace bodies and class definitions. It skips only function, method and accessor bodies with their parameters, instance field initializers, types and ambient declarations. It reports side-effect imports, any other top-level statement, calls other than the allow-listed freeze/contract builders, `new`, tagged templates, `await`, `delete`, assignments and `++`/`--` anywhere in that code, including class `extends` expressions and computed member names, plus decorators and static initializers. Property reads, spreads and destructuring are accepted, because they run user code only through getters or iterators.
- Each per-primitive entry no longer bundles the QR-code contract and its generator. Before this, a top-level contract call counted as a side effect, so every app that imported one primitive shipped them.

## Unreleased

- Added the uniform public controller, typed part-composition, and explicit environment/scope contracts.
- Added reactive controlled-input synchronization, immutable snapshots, selector subscriptions, and synchronous idempotent teardown across all 25 current controller factories.
- Removed the public generic state-machine entrypoint, wildcard primitive implementation subpaths, legacy `createX` constructors, adapter wrappers, local store API, and process-global ID helpers without compatibility shims.
- Added a versioned removal manifest and breaking migration guide.

## 0.0.1 - 2026-03-20

- Declared `@uifn/core` as the canonical core package identity.
- Aligned the then-current export-path contract for `aria`, `state`, `utils`, and `primitives` (superseded by the Unreleased breaking cutover).
- Added release-hygiene metadata (`CHANGELOG.md` in packed files, Node engine range).
- Documented adapter-only ownership for display-helper surfaces (`Avatar`, `Badge`, `Label`, `Separator`, `VirtualizedList`).
