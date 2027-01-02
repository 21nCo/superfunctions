# Changelog

## 0.0.57

- Update the exact pins for `@uifn/components`, `@uifn/svelte`, `@uifn/dom`.

## 0.0.56

- Update the UIfn dependency pins for stricter theme validation.

## 0.0.55

- Update exact UIfn dependency pins for the wrapped text and hover colours of buttons and badges.

## 0.0.54

- Update exact UIfn pins for `@uifn/core` 0.0.54; no code changes.

## 0.0.53

- Update the exact Svelte adapter dependency to 0.0.54.

## 0.0.52

- Preserve what the user typed or cleared in a styled Input or Textarea when the app replaces its element and later changes the reset default.

## 0.0.51

- Textarea: `bind:value` reaches the app, and typing in the middle keeps the caret and undo.
- Input and Textarea: typed text stays when another prop changes, a value the app takes away empties the field, and a form reset goes back to the `defaultValue`; see `@uifn/svelte` 0.0.52.
- Add composed `Switch` and `SegmentGroup`: one tag each, with bindable `checked` and `value`, accessible names, keyboard use and form support.
- Add composed `TooltipLayer`: put it on the page once, and every element with `data-uifn-tip` gets its tooltip, with an optional shortcut in `data-uifn-tip-keys`.
- The composed `Dialog` and `Menu` take a `triggerControl` snippet for the app's own button or link, and a `container`.
- The composed `Menu` takes `placement`; its items take `href`, `target` and `rel` for links, and `tone: 'danger'`.
- The composed `Tooltip` passes `container` on to its bubble.
- Badge accepts the `warning` and `info` variants.
- Update exact UIfn dependency pins for this release.

## 0.0.50

- Update exact UIfn dependency pins for the scroll-area scrollbars.

## 0.0.49

- Update UIfn dependencies for the selection item ID and typeahead fixes.

## 0.0.48

- Update dependency pins for the arrow-key focus fixes in @uifn/core.

## 0.0.47

- Update exact UIfn pins for the Switch accessible name fix.

## 0.0.46

- Update exact UIfn dependency pins for the touch text size of fields.

## 0.0.45

- Update exact UIfn pins for the React context menu viewport update.
- Add composed `Checkbox`, `RadioGroup` and `FileUpload`: one tag each, with bindable `checked`, `value` and `files`, and an accessible name from their text.
- The composed `Tooltip` takes a `trigger` snippet, so that it sits around the app's own link or button without making a second button. Its `aria-describedby` keeps the control's own help text beside the tooltip.

## 0.0.44

- Update exact UIfn pins for `@uifn/core` 0.0.44; no code changes.

## 0.0.43

- Update dependency pins for the controlled Toast list in @uifn/core.
- Update dependency pins for the scroll-area thumb fix in @uifn/core.
- Update exact UIfn pins for the styled card state fixes.

## 0.0.42

- Update exact UIfn dependency pins for the switched-off elevation shadow fix.

## 0.0.41

- Update exact UIfn pins for the styled table accessibility fixes.

## 0.0.40

- Every styled part passes the bindings of its headless part through: `bind:value`, `bind:checked`, `bind:files`, `bind:open`, `bind:ref` and the others now reach the app, and their types are the headless part's. As before, a Textarea does not report typed text through `bind:value`; use `value` with `oninput`.
- Button: `href` renders a link with the button look.
- Through `@uifn/svelte`: typing in an Input keeps the caret, early edits stay, label clicks change Checkbox and RadioGroup, and the FileUpload trigger opens the file picker.
- The composed Menu calls `onSelect` once per selection, including when an item holds the app's own control.
- Update the exact UIfn pins.

## 0.0.38

- Update exact UIfn dependency pins for theme stylesheet validation.

## 0.0.37

- Update exact UIfn pins for Toolbar keyboard navigation, Select and Listbox typeahead, portal containers and the required ID source in `@uifn/core`.

## 0.0.36

- Update exact UIfn pins for the Svelte popup style fix.

## 0.0.35

- Accept CSS strings on styled parts such as Button.Root and preserve their precedence over styles for that part.

## 0.0.34

- Update dependency pins for the shared core primitive runtime.

## 0.0.33

- Publish the generated parts' declarations with their styled props optional. `variant`, `size`, `density`, `classes` and `styles` were declared as required `any` in each part's `.svelte.d.ts` and in each primitive's `index.d.ts`, so a Svelte consumer type-checking against the package had to pass all of them. They now carry the recipe types (`variant?: ComponentRecipeVariant` and so on), and a value outside a recipe type is rejected.

## 0.0.32

- Align exact UIfn dependencies with the @uifn/core editable selection fixes and the @uifn/adapter-kit shared event translation.

## 0.0.31

- Align exact UIfn dependencies with the @uifn/core 0.0.32 and @uifn/components 0.0.23 Command and Combobox keyboard fixes.

## 0.0.30

- Align exact UIfn dependencies with the @uifn/core 0.0.31 locale matcher fix.

## 0.0.29

- Add `@uifn/components-svelte/composed`: `Select`, `Combobox`, `Menu`, `Dialog`, `Tabs` and `Tooltip` assembled from the styled parts, with items as props, bindable `value` and `open`, and snippets for custom item rendering.
- A composed `Combobox` input shows the chosen item's label for an initial or app-set value and for the non-nullable default; composed `Tabs` triggers are `type="button"` so switching tabs inside a form never submits it.

## 0.0.28

- Align exact UIfn dependencies with the popup fixes.

## 0.0.27

- Depend on @uifn/components 0.0.21 for the styled data display components.

## 0.0.26

- Use @uifn/svelte with the Combobox `filter` fix.

## 0.0.25

- Align exact UIfn dependencies with the styled selection follow-ups.

## 0.0.24

- Align exact UIfn dependencies with the styled selection and navigation update.

## 0.0.23

- Align exact UIfn dependencies with the styled overlay update.

## 0.0.22

- Update exact UIfn package versions for the styled controls.

## 0.0.21

- Update exact UIfn package versions for the new theme color roles.

## 0.0.20

- Update exact UIfn package versions for the Toast button fix.

## 0.0.19

- Add `Select.Native`, a native `<select>` part for system pickers.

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

- Update `@uifn/recipes` to 0.0.6, `@uifn/components` to 0.0.6 and `@uifn/svelte` to 0.0.10.

## 0.0.7

- Update exact UIfn package versions for the public color roles.

## 0.0.6

- Update exact UIfn package versions for the token import.

## 0.0.5

- Update the exact workspace dependencies to @uifn/components 0.0.3, @uifn/recipes 0.0.3, @uifn/svelte 0.0.7.

## 0.0.4

- Update runtime dependencies to `@uifn/components` 0.0.2, `@uifn/recipes` 0.0.2 and `@uifn/svelte` 0.0.6.

## 0.0.3 - 2026-11-30

- Depends on `@uifn/svelte` 0.0.5. Pins its `svelte` (5.56.10) and `svelte-check` (4.7.6) development dependencies to the versions locked for this package, so the release build type-checks the same way as the workspace build. No other changes.

## 0.0.2 - 2026-11-03

- Depends on `@uifn/svelte` 0.0.4. No other changes.
