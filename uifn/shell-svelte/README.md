# @uifn/shell-svelte

Svelte 5 app shell for UIfn. `AppShell` lays out a sidebar, a top bar, the main content and an optional side panel, driven by the layout controller from `@uifn/shell`. The shell's gaps follow `--uifn-shape-shell-gap` and its panel corners `--uifn-shape-panel-radius`, so the same app renders boxed panels with the `square` shape and separated, rounded panels with `soft` or `round`.

This package is experimental and publishes under the `experimental` dist-tag.

```svelte
<script>
  import { AppShell, Sidebar, SidebarSection, SidebarItem, TopBar, PanelToggle } from '@uifn/shell-svelte';
  import '@uifn/components/styles.css';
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

Import `@uifn/components/styles.css` once for the buttons and badges the shell uses, then `@uifn/shell-svelte/styles.css`. Both stylesheets declare the UIfn layer order and put their rules in the `uifn.components` cascade layer, so unlayered app styles win.

## Layout

Pass `layout` to share a controller you created with `createShellLayout` (for example to persist preferences through a storage adapter), or `options` to let the shell create one and destroy it on unmount. The shell reads the layout once; create a new `AppShell` to switch controllers. When the shell has a `panel`, create the layout with `rightPanel` (for example `createShellLayout({ storage, rightPanel: {} })`) so the panel's state is saved with the other preferences; a layout without it still opens the panel, but the shell keeps that state itself.

- **Sidebar** (`<Sidebar>`): a `navigation` landmark (`label`, default "Primary") with optional `header` and `footer` snippets. On wide screens it is open, collapsed to an icon rail, or hidden. While open, its resize handle is a focusable `separator` with `aria-valuenow`: the arrow keys move it 16 pixels (64 with Shift, mirrored in right-to-left layouts), Home and End jump to the minimum and maximum width, and a pointer can drag it. Widths stay within the layout's `sidebarWidthBounds`.
- **Sections and items** (`<SidebarSection>`, `<SidebarItem>`): a section is a labelled group. An item is a link with `href`, otherwise a button. `current` sets `aria-current="page"`. `badge` shows a count or status; `badgeLabel` is what screen readers hear after the item's label. On the collapsed rail only the icon shows (an item without one shows its label's first letter): the label stays the accessible name and becomes the tooltip, and a badge becomes a dot.
- **Top bar** (`<TopBar>`): a `header` with the sidebar toggle (shown only when the shell has a `sidebar`), `title`, content (`children`) and `actions`. In `minimal` mode, from the layout or the `mode` prop, it keeps only the toggle and the actions.
- **Side panel** (`panel` snippet): a `complementary` landmark named by `panelLabel`. `<PanelToggle>` opens and closes it.
- **Skip link**: the first focusable element; it moves focus to `main`.

## Narrow screens

Below the layout's `narrow` breakpoint (768 pixels by default) the sidebar and the panel open over the content with a scrim. Only one is open at a time. Opening one moves focus into it, keeps Tab inside it and makes the rest of the shell inert; Escape, a click on the scrim or the overlay's own close button closes it. The close buttons are named by `closeLabel` on `<Sidebar>` ("Close sidebar") and `panelCloseLabel` on `AppShell` ("Close details"), so touch screen reader and switch users have a control to dismiss the overlay. However it closes (Escape, the scrim, its close button, an item, a wider viewport or the layout), focus that was inside it returns to the control that opened it, or to `main`. Choosing a sidebar item closes the sidebar unless its `onclick` handler calls `preventDefault()`. The panel's narrow-screen sheet does not change the saved desktop preference.

## Custom parts

`getShellContext()` returns the enclosing shell's layout, its current state and the ids of the sidebar, main and panel elements, for building your own toggles or items. Styling hooks are `data-uifn-shell="root"` and `data-uifn-shell-part` attributes, plus `--uifn-shell-*` variables on the root such as `--uifn-shell-gap`, `--uifn-shell-radius`, `--uifn-shell-rail-width`, `--uifn-shell-panel-width` `--uifn-shell-main-padding` and `--uifn-shell-main-min-width` (the width the content keeps when the sidebar and panel are wide; the panel gives way first).
