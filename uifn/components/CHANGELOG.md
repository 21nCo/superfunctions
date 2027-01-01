# Changelog

## 0.0.35

- Long text in a button, toggle or badge wraps inside it, also one long word. Text that fits stays on one line in a box of the same size. To keep a label on one line whatever the space, set `white-space: nowrap` on it.
- A button, toggle or badge that holds only text is laid out as an inline block. To align the text of a wide one, set `text-align`; `justify-content` still applies as soon as it has an icon or a label part.
- Corners of a button stop at three quarters of its control height and those of a badge at `--uifn-space-6`, so the text of a wrapped pill stays inside. Single-line pills look the same.
- Every button and toggle shows a clear change of its fill when it is pointed at, pressed or expanded, in light and dark and with any palette, and its text keeps a contrast of at least 4.5:1 where it has that at rest. The colours come from the theme: outline, ghost, danger-outline and secondary buttons and toggles mix in their own text colour, and primary and danger buttons move their fill away from the label. The primary button uses `--uifn-color-accent-hover` and its contrast colour where a theme sets them.

## 0.0.34

- The component catalog lists `closeOnSelect` as an input of Menu, ContextMenu and Menubar.
- `@uifn/components/styles/base.css` and one file per component, such as `@uifn/components/styles/button.css`, carry only the rules those components need. `styles.css` stays the complete stylesheet.
- Badge has `warning` and `info` tones.
- The native select and the colour input look like the other fields, in every size and state.
- Menu items marked `data-tone="danger"` show the danger colour, and menu links look like the other items.
- The page-wide tooltip paints above dialogs.
- Update exact UIfn dependency pins for this release.

## 0.0.33

- Style the scroll area's custom scrollbar, thumb and corner with UIfn tokens, with system colours in forced colors. The native bar is hidden only while a styled custom bar with its thumb replaces it; content that overflows both ways with one custom bar keeps the native one.

## 0.0.32

- On devices whose main pointer is a finger, text in inputs, text areas, native selects and date segments is at least 16px in every size, so focusing a field on an iPhone does not zoom the page. A theme with larger text keeps it, and nothing changes with a mouse.

## 0.0.31

- Cap application-composed context menu content to the viewport while it scrolls, without restyling its rows.

## 0.0.30

- A pressed card button keeps its selection marker and still lifts on hover and flattens on press.
- A card root with `data-uifn-unstyled="true"` no longer squares the corners of a styled footer.

## 0.0.29

- Update exact UIfn dependency pins for the switched-off elevation shadow fix.

## 0.0.28

- Styled tables keep keyboard focus clear of the sticky column header: the scrolling root pads by the header's rendered height, which the React, Solid and Svelte tables publish. Plain markup sets `--uifn-table-header-block-size` when its header is taller than a row.
- The selected-row marker is at least 3:1 against the selected fill in light and dark, mirrors in RTL, and uses `HighlightText` in forced colors.

## 0.0.27

- Button: a link with the button look (`<a>`) has no underline, except in the `link` variant.
- Document `sideOffset`, `alignOffset` and `collisionPadding` as Popover, HoverCard and Tooltip props in the generated catalog.
- In forced colors, a disabled current pagination page reads as disabled (`GrayText`) instead of taking the `Highlight` fill.

## 0.0.25

- Update exact UIfn dependency pins for theme stylesheet validation.

## 0.0.24

- Align the styled recipe contracts with @uifn/recipes 0.0.16.

## 0.0.23

- The Command input draws its focus ring inside the input, with corners matching the root, so the root no longer clips it to a sliver on its left edge.

## 0.0.22

- Use inherited portal size and density as styling defaults for selection and menu popups.

## 0.0.21

- Style data display components (table, pagination, progress, meter, card, separator and scroll area) with UIfn tokens and density: sticky table headers, sort direction, hovered and selected rows, numeric alignment, empty and error placeholder cells, the current page, progress and meter states, and themed scroll areas.

## 0.0.20

- Keep a select or combobox size on its portalled popup rows, let select item text follow its row colour, show checked checkbox-group and radio-group labels in the accent foreground, draw one field border and focus ring when a wrapper sits between a select or combobox control and its trigger or input, and keep disabled checkbox and radio roots off the hover accent.

## 0.0.19

- Style selection and navigation controls (select, combobox, listbox, command, tabs, segment group, toggle group, switch, checkbox, checkbox group and radio group) with UIfn tokens, density and shape.

## 0.0.18

- Unify overlay surfaces, menu rows, and reduced-motion styles using UIfn tokens.

## 0.0.17

- Refine styled controls with tokenized surfaces, sizes, and interaction states.

## 0.0.16

- Update exact UIfn package versions for the new theme color roles.

## 0.0.15

- Add `Select.Native`, a native `<select>` part for system pickers.

## 0.0.14

- Update exact UIfn package versions for the coarse-pointer control size tokens.

## 0.0.13

- Update exact UIfn package versions for the profile storage conflict protection.

## 0.0.12

- Update exact UIfn package versions for the profile persistence change.

## 0.0.11

- Apply the square, soft, and round appearance shapes to styled components.

## 0.0.10

- Update exact UIfn package versions for the appearance boot and apply APIs.

## 0.0.9

- Update exact UIfn package versions for saved appearance profiles.

## 0.0.8

- Update exact UIfn package versions for token and registry hardening.

## 0.0.7

- Update exact UIfn package versions for brand palette support.

## 0.0.6

- Update `@uifn/theme` to 0.0.6, `@uifn/recipes` to 0.0.6.

## 0.0.5

- Read the modal scrim and focus ring from public theme tokens.

## 0.0.4

- Update exact UIfn package versions for the token import.

## 0.0.3

- Update the exact workspace dependencies to @uifn/recipes 0.0.3, @uifn/theme 0.0.3.

## 0.0.2

- Update runtime dependencies to `@uifn/tokens` 0.0.2, `@uifn/recipes` 0.0.2, `@uifn/theme` 0.0.2.
