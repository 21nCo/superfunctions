# @uifn/shell-svelte

Svelte 5 app shell for UIfn. `AppShell` lays out a sidebar, a top bar, the main content and an optional side panel, driven by the layout controller from `@uifn/shell`. The shell's gaps follow `--uifn-shape-shell-gap` and its panel corners `--uifn-shape-panel-radius`, so the same app renders boxed panels with the `square` shape and separated, rounded panels with `soft` or `round`.

This package is experimental and publishes under the `experimental` dist-tag. Install `@uifn/components` alongside it: the example imports its stylesheet, and a strict package manager such as pnpm does not let an app import a package it only gets through `@uifn/shell-svelte`.

```svelte
<script>
  import { AppShell, Sidebar, SidebarSection, SidebarItem, TopBar, PanelToggle } from '@uifn/shell-svelte';
  import '@uifn/components/styles.css';
  // Any icon component; the shell renders it inside an aria-hidden wrapper.
  import InboxIcon from './InboxIcon.svelte';
  import '@uifn/shell-svelte/styles.css';
</script>

<AppShell options={{ sidebar: { width: 248 }, narrow: 768 }} panelLabel="Details">
  {#snippet sidebar()}
    <Sidebar label="Primary">
      <SidebarSection label="Workspace">
        <SidebarItem label="Inbox" href="/inbox" badge={3} badgeLabel="3 unread" current>
          {#snippet icon()}<InboxIcon />{/snippet}
        </SidebarItem>
        <SidebarItem label="Projects" href="/projects" />
      </SidebarSection>
    </Sidebar>
  {/snippet}
  {#snippet topbar()}
    <TopBar title="Inbox">
      {#snippet actions()}<PanelToggle />{/snippet}
    </TopBar>
  {/snippet}
  {#snippet panel()}
    <p>Details for the selected item.</p>
  {/snippet}

  <h1>Inbox</h1>
</AppShell>
```

Import `@uifn/components/styles.css` once for the buttons and badges the shell uses, then `@uifn/shell-svelte/styles.css`. Both stylesheets declare the UIfn layer order (`uifn.reset`, `uifn.components`, `uifn.preferences`). The shell stylesheet puts all its rules in `uifn.components`; `@uifn/components/styles.css` also has rules in `uifn.reset` and `uifn.preferences`. Unlayered app styles win over all of them.

## Layout

Pass `layout` to share a controller you created with `createShellLayout` (for example to persist preferences through a storage adapter), or `options` to let the shell create one and destroy it on unmount. The shell reads the layout once; create a new `AppShell` to switch controllers. When the shell has a `panel`, create the layout with `rightPanel` (for example `createShellLayout({ storage, rightPanel: {} })`) so the panel's state is saved with the other preferences; a layout without it still opens the panel, but the shell keeps that state itself.

- **Sidebar** (`<Sidebar>`): a `navigation` landmark (`label`, default "Primary") with optional `header` and `footer` snippets. On wide screens it is open, collapsed to an icon rail, or hidden. While open, its resize handle is a focusable `separator` with `aria-valuenow`: the arrow keys move it 16 pixels (64 with Shift, mirrored in right-to-left layouts), Home and End jump to the minimum and maximum width, and a pointer can drag it. Widths stay within the layout's `sidebarWidthBounds`.
- **Sections and items** (`<SidebarSection>`, `<SidebarItem>`): a section is a labelled group. An item is a link with `href`, otherwise a button. `current` sets `aria-current="page"`. `badge` shows a count or status; `badgeLabel` is what screen readers hear after the item's label. On the collapsed rail only the icon shows (an item without one shows its label's first letter): the label stays the accessible name and becomes the tooltip, and a badge becomes a dot.
- **Top bar** (`<TopBar>`): a `header` with the sidebar toggle (shown only when the shell has a `sidebar`), `title`, content (`children`) and `actions`. In `minimal` mode, from the layout or the `mode` prop, it keeps only the toggle and the actions.
- **Side panel** (`panel` snippet): a `complementary` landmark named by `panelLabel`. `<PanelToggle>` opens and closes it.
- **Skip link**: the first focusable element; it moves focus to `main`.

## Navigation in your own layout

`SidebarSection` and `SidebarItem` also work outside `AppShell`. Labels, icons and badges stay visible, and links and buttons use their native keyboard behavior. Import the same stylesheets for the item and badge.

```svelte
<script>
  import { SidebarItem, SidebarSection } from '@uifn/shell-svelte';
  import '@uifn/components/styles.css';
  import '@uifn/shell-svelte/styles.css';
</script>

<nav aria-label="Primary">
  <SidebarSection label="Workspace">
    <SidebarItem label="Inbox" href="/inbox" badge={3} badgeLabel="3 unread" current />
    <li>
      <SidebarSection label="Projects">
        <SidebarItem label="Overview" href="/projects" />
      </SidebarSection>
    </li>
  </SidebarSection>
</nav>
```

`SidebarItem` renders an `<li>`, so put it in a `SidebarSection` or in your own `<ul>` or `<ol>`. For nested levels, put the inner section or list inside a parent `<li>`. Your layout can add indentation with `padding-inline-start` and a UIfn spacing token.

## Narrow screens

Below the layout's `narrow` breakpoint (768 pixels by default) the sidebar and the panel open over the content with a scrim. Only one is open at a time. Opening one moves focus into it, keeps Tab inside it and makes the rest of the shell inert; Escape, a click on the scrim or the overlay's own close button closes it. The close buttons are named by `closeLabel` on `<Sidebar>` ("Close sidebar") and `panelCloseLabel` on `AppShell` ("Close details"), so touch screen reader and switch users have a control to dismiss the overlay. However it closes (Escape, the scrim, its close button, an item, a wider viewport or the layout), focus that was inside it returns to the control that opened it, or to `main`. Choosing a sidebar item closes the sidebar unless its `onclick` handler calls `preventDefault()`. The panel's narrow-screen sheet does not change the saved desktop preference, and removing the `panel` snippet closes it, so passing a panel again doesn't reopen it.

The sidebar overlay is drawn by `<Sidebar>`, so a `sidebar` snippet must render one to get it; put custom content inside `<Sidebar>` as its children. A snippet without a `<Sidebar>` (a plain `<nav>`, say) stays where it is on narrow screens: the shell opens no sidebar overlay for it (no scrim or inert content on its account), and `<SidebarToggle>` is not shown there. The panel sheet works as usual: while it is open, its scrim covers the page and the custom sidebar is inert with the rest of the shell. `getShellContext()` reports `sidebarMounted` and `sidebarOverlayOpen` for custom toggles.

### Known limits

- **Frames**: a frame in an overlay is one tab stop, ordered like the other stops: inside open shadow roots and slots, after positive `tabindex` in its own scope, and skipped inside a host with a negative `tabindex`. To order them, frames without a `tabindex` attribute get `tabindex="0"` for the moment Tab is handled, so app CSS that hides `iframe[tabindex]` makes Tab skip such a frame. Keys pressed inside a frame's document don't reach the shell, as with a dialog in the parent page: Escape there doesn't close the overlay, and Tab from a frame that is the overlay's last stop can move focus out of the overlay.
- **Focus inside components**: when the focused control inside an open overlay is removed, disabled, hidden or made inert, focus returns to the overlay. The shell watches its own elements and every open shadow root that focus has entered while the overlay is open; changes inside a closed shadow root aren't seen.
- **Sidebar replaced under the open overlay**: when the last `<Sidebar>` goes away while the layout keeps the narrow overlay open, the shell keeps its opener for a replacement. The replacement takes it back when focus is lost, or while it is still on the element the shell moved it to (the opener, or `main` when the opener went too, as a `<SidebarToggle>` does); focus moved anywhere else since stays the overlay's return target. Focusing that same element again can't be told apart, so an app that focuses `main` on navigation after a toggle opened the overlay still sees Escape return focus to the toggle.
- **Constrained containers**: the narrow breakpoint follows the viewport, not the shell's container, and the sidebar draws at the layout's width so its separator, keys, drags and saved width match what is drawn. A shell inside a narrower container, or one whose `sidebar.maxWidth` is wider than the room left at the breakpoint, can clip the top bar and main. Give such a shell a container at least as wide as the breakpoint, or keep `sidebar.maxWidth` within the room left.

## Command palette and shortcuts

```svelte
<script>
  import { CommandPalette, ShortcutHint, createCommands, useShortcuts } from '@uifn/shell-svelte';

  let open = $state(false);
  const shortcuts = useShortcuts();
  const commands = createCommands({ groupOrder: ['Go to', 'Create'] });
  shortcuts.register({ id: 'new-issue', keys: 'C', run: newIssue });
  commands.register({ id: 'new-issue', label: 'New issue', group: 'Create', icon: 'plus', shortcut: 'new-issue', run: newIssue });
  commands.registerSource({ id: 'Issues', search: (query, context, signal) => searchIssues(query, { signal }) });
  $effect(() => () => commands.destroy());
</script>

<button type="button" onclick={() => (open = true)}>Search <ShortcutHint id="command-palette" /></button>
<CommandPalette {commands} bind:open>
  {#snippet icon(name)}<Icon {name} aria-hidden="true" />{/snippet}
</CommandPalette>
```

- **`useShortcuts(options)`** creates the app's shortcut registry from `@uifn/shell` for the component that calls it, usually the app root, shares it with the `ShortcutHint` and `CommandPalette` below it, and destroys it when that component unmounts. It listens on `window` unless you pass `target`; `platform` and `chordTimeoutMs` go to `createShortcuts`.
- **`<ShortcutHint id>`** renders a registered shortcut as a `<kbd>`, such as `⌘K` on Apple platforms and `Ctrl+K` elsewhere, and follows registrations. It renders nothing for an unknown id, and nothing on the server, which cannot know the platform. Pass `shortcuts` to read another registry.
- **`<CommandPalette commands>`** takes a registry from `createCommands` and registers `Mod+K` (the `keys` prop; `false` registers none) as the `command-palette` shortcut (`shortcutId`), which opens and closes it, also from its search field. Bound to a key the palette also handles (Escape, or `Mod+Enter`, which runs the highlighted result), one keystroke runs only one action. If the shortcut cannot be registered (a duplicate id, such as two palettes sharing one registry during a route change, or unparsable `keys`), the palette logs a `console.error` and opens only through `open`. `open` is bindable. It is a modal dialog named by `label` ("Command palette") with a search field (a combobox) and a listbox of results; the highlighted result is the field's `aria-activedescendant`, and a polite status inside the dialog announces the result count (`resultsText`), `loadingText` and `emptyText`.
  - Results are ranked by the registry and grouped under their `group`; a source's result without one goes under its source's id. `groupLabel` maps a group to its heading. Each opening starts from an empty query with the first result highlighted; the arrow keys, Home and End move the highlight (scrolling it into view), which stays on a result that still matches as the query changes. Space types in the field and never runs a result. A command registered while the palette is open appears at once when it matches the query.
  - The palette searches again when the query, `commands` or `context` changes; to refresh after app state changes, pass a new `context` object. It shows only results for its own query, even if something else searches the same registry.
  - A query starting with `>` searches commands alone. Search sources answer as they finish; until one does and nothing else matched, the palette shows `loadingText`.
  - A close button at the end of the search row, named by `closeLabel` ("Close"), dismisses it for touch screen reader users; Escape does too.
  - Enter or a click closes the palette, returns focus to where it was, then runs the result with `context`, so a command that moves focus keeps it. A command that throws or rejects goes to the registry's `onError`; `onRun(result, succeeded)` reports each run.
  - `icon(name, result)` renders a result's `icon` name; render `aria-hidden` artwork. A command's `shortcut` names a registered shortcut id, shown at the end of its row.

The palette portals to the document body (or to `container`), so put the theme's variables where it inherits them (for example on `:root`). With `useShortcuts({ target })` scoped to an element, pass that element (or one inside it) as `container`, so the palette's own shortcut still reaches the registry from its search field. A new `container` takes effect the next time the palette opens. Escape closes the palette through the document it is mounted in, not the one it portals into, so a palette mounted in a frame's document closes on an Escape in that frame. When the palette's own `keys` binds Escape, the palette skips its own shortcut for that keystroke, so it doesn't reopen; other shortcuts follow the registry's usual dispatch. Its parts carry `data-uifn-shell-part="command-palette"` and related values; `--uifn-shell-palette-width` (40rem) sets its width.

## Settings

```svelte
<script>
  import { AppShell, AppearanceSettings, SettingsLayout } from '@uifn/shell-svelte';
  import { applyAppearance, createAppearance, definePolicy, parseAppearance, resolveAppearance } from '@uifn/theme';

  const registry = { typefaces: [{ id: 'system', label: 'System', family: 'system-ui, sans-serif' }] };
  const policy = definePolicy({ density: { mode: 'fixed', value: 'comfortable' } }, registry);
  const defaults = parseAppearance('{}', registry).appearance;
  // Returning false (or throwing) tells AppearanceProfiles an applied profile was not saved.
  const store = { save: (saved) => { try { localStorage.setItem('appearance', JSON.stringify(saved)); } catch { return false; } } };

  // Start from no saved choices (also on the server) and read storage in the browser.
  let appearance = $state({});
  $effect.pre(() => {
    try { appearance = JSON.parse(localStorage.getItem('appearance') ?? '{}') ?? {}; } catch {}
  });
  let current = $state();
  const effective = $derived(resolveAppearance(policy, appearance, defaults).value);

  // Apply the effective appearance, so each choice previews at once.
  $effect(() => {
    const controller = createAppearance({ ...registry, ...effective, environment: window });
    let restore = applyAppearance(document.documentElement, controller.getSnapshot());
    const stop = controller.subscribe((snapshot) => { restore(); restore = applyAppearance(document.documentElement, snapshot); });
    return () => { stop(); restore(); controller.destroy(); };
  });
</script>

{#snippet profileSection()}
  <p>Name and photo.</p>
{/snippet}

{#snippet appearanceSection()}
  <AppearanceSettings bind:appearance {policy} {registry} {store} />
{/snippet}

<SettingsLayout bind:current sections={[
  { id: 'profile', label: 'Profile', content: profileSection },
  { id: 'appearance', label: 'Appearance', description: 'Choose how the app looks.', content: appearanceSection },
]} />
```

- **`<SettingsLayout sections>`** shows a `navigation` landmark (`label`, "Settings") listing the sections and, beside it on wide screens, the current section as a region named by its heading (`headingLevel`, 2) with its `description`. `current` is bindable; on wide screens an unknown or missing id shows the first section and the current entry has `aria-current="page"`. Below `narrow` (768 pixels) the list and the section show one at a time: choosing a section moves focus to its heading, and its back button (`backLabel`, "All settings") returns to the list with focus on the entry it came from. A section with `href` is a link, otherwise a button; a modified click on a link is left to the browser. `icon` is a decorative snippet before the label. When the app replaces the shown section's `content` while focus is inside it, focus moves to the section's heading. Layouts can nest: each manages focus only in its own list and section.
- **`<AppearanceSettings policy>`** offers the axes a policy from `definePolicy` makes editable, with only their allowed options, and hides fixed ones; when nothing is editable it shows a note (`labels.empty`). Pass the same `registry` (themes, shapes, typefaces and defaults) you pass to `definePolicy` and `createAppearance`.
  - **Mode**: light, dark or system.
  - **Color scheme**: light and dark themes are picked together as families, each shown with a swatch of its light and dark theme (only the sides the policy lets users change). Families group theme ids that differ only by a `-light` or `-dark` suffix, named by `labels.families` (the first-party `uifn` and `uifn-high-contrast` are Standard and High contrast) or from the id; a rule that allows every registered theme (one left open, or one listing them all) offers only light themes for light mode and dark themes for dark mode, plus its default, while any shorter list a product gives is offered in full. Pass `families` (`{ id, label, light, dark }`) to name or pair them yourself; those are the only pairs offered, so include the default pair if reset should show as a selected family. When the derived families cannot reach every allowed theme, or do not include the default pair, separate light and dark pickers are shown instead.
  - **Shape**, **Typeface** (each option drawn in its face), **Interface size** and **Density**. Direction and contrast are not offered here. Interface size sets `--uifn-size-scale` through `createAppearance`; the UIfn styles do not read it yet.
  - Each picker is a radio group: Tab reaches it, the arrow keys move and choose (left and right mirrored in right-to-left text), and Home and End choose the first and last option.
  - `appearance` holds the user's saved choices and is bindable. A choice applies at once: it writes a new object to `appearance`, calls `onchange(appearance, effective)`, then `store.save(appearance)`, so a store that fails cannot hold back the preview. `save` reports a failure by throwing or returning `false`, and may return a promise (the store keeps its own writes in call order) that rejects or resolves to `false`; the change stays applied and the error goes to `onerror(error, appearance)`, or to the console without one. Saved choices the policy overrides are kept, so a looser policy later restores them. **Reset to defaults** (`labels.reset`) clears the choices users can change here, returning them to the policy defaults, and saves that.
  - Every visible string is in `labels` (see `DEFAULT_APPEARANCE_SETTINGS_LABELS`), including `sizeValue(size)`, which formats an interface size. Maps such as `families` or `modes` extend the defaults, so `{ families: { acme: 'Acme' } }` keeps Standard and High contrast, and an `undefined` entry keeps its default. The defaults and their maps are frozen.

- **`<AppearanceProfiles store>`** saves the current appearance as a named profile and lists the saved ones, each with a summary of its colour scheme, shape, typeface and interface size. Pass a store from `createProfileStore` made with the same `registry`, and bind the same `appearance` you bind to `AppearanceSettings`:

  ```svelte
  <script>
    import { AppearanceProfiles } from '@uifn/shell-svelte';
    import { createLocalStorageProfileStorage, createProfileStore } from '@uifn/theme';

    const profiles = createProfileStore(createLocalStorageProfileStorage(), registry);
  </script>

  <!-- The same appearance and store as AppearanceSettings above, so an applied profile is saved and survives a reload. -->
  <AppearanceProfiles store={profiles} bind:appearance appearanceStore={store} {policy} {registry} />
  ```

  - **Save current appearance** saves the bound choices under the name typed; choices never made are filled in as the screen shows them (from the `policy` defaults when one is given, otherwise from the registry defaults), a choice the `policy` does not allow is saved as its default, and the new profile becomes the active one. Names are trimmed, 1 to 60 characters and unique regardless of case; an empty, too long or taken name shows a message under the field (`labels.errors`), announced as an alert, and keeps the typed text; any other failure shows `labels.saveFailed`.
  - **Apply** makes a profile active, writes its appearance to `appearance`, calls `onapply(profile, appearance)`, then saves the appearance through `appearanceStore` (the `store` you pass to `AppearanceSettings`), so it is the one restored after a reload. If that save fails (it throws or returns `false`, or the promise it returns rejects or resolves to `false`), the profile stays applied and a note (`labels.appearanceNotSaved`) says it lasts only until the page is closed. The active profile is marked (`aria-current`); applying it again restores it after later changes.
  - **Rename** turns the profile's name into a field: Enter or **Save name** keeps the new name, Escape anywhere in the field's form or **Cancel** leaves it (without also closing a dialog the screen sits in, and not while an input method is composing), and focus returns to the profile's **Rename** button.
  - **Delete** asks for confirmation in an alert dialog, with **Cancel** focused first. Deleting the active profile keeps the current appearance as it is, unsaved, and says so. After a delete, focus moves to the next profile (the previous one when the last is deleted), or to the name field when none is left. Pass `container` to place the dialog inside a themed element rather than the document body.
  - `onchange(profiles)` follows every save, rename, apply and delete. When the store could not keep a change, such as when storage is full, a note says the change lasts only until the page is closed.
  - Every visible string is in `labels` (see `DEFAULT_APPEARANCE_PROFILES_LABELS`); the summary names modes, families, shapes and sizes with `appearanceLabels`, the labels `AppearanceSettings` takes, and `families` and `policy` as there, so colour schemes are named by the families the picker shows; with `policy`, each profile is summarised as applying it would show it, with choices the policy no longer allows replaced by its defaults. A row changed elsewhere through the same store (removed, replaced or renamed) is refreshed instead of acted on: Apply, Rename and Delete on it, and Cancel or Escape in its rename field, read the list again and move focus to the row's control or, when the row is gone, to the name field; an open rename field closes once the list no longer holds its profile, so a profile that replaced it never takes the draft.

Styling hooks are `data-uifn-settings="root"` and `data-uifn-settings-part` attributes, plus `--uifn-settings-*` variables such as `--uifn-settings-nav-width` (14rem) and `--uifn-settings-content-width` (44rem). Set them on any of these components; an `AppearanceSettings` or `AppearanceProfiles` inside a `SettingsLayout` inherits the layout's values. Pickers follow `--uifn-shape-control-radius` and `--uifn-shape-panel-radius`.

## Custom parts

`getShellContext()` returns the enclosing shell's layout, its current state and the ids of the sidebar, main and panel elements, for building your own toggles or items. It throws when called outside `AppShell`. Styling hooks are `data-uifn-shell="root"` and `data-uifn-shell-part` attributes, plus `--uifn-shell-*` variables on the root such as `--uifn-shell-gap`, `--uifn-shell-radius`, `--uifn-shell-rail-width`, `--uifn-shell-panel-width` `--uifn-shell-main-padding` and `--uifn-shell-main-min-width` (the width the content keeps when the sidebar and panel are wide; the panel gives way first).
