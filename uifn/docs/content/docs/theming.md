---
title: "Theming"
description: "Change UIFn's colours, radius and density, follow dark mode, and override the default styles."
---

The styled packages get their look from one stylesheet, `@uifn/components/styles.css`. It is
built so you can restyle it without fighting specificity:

- every rule is wrapped in `:where()`, so your own selectors win over its normal declarations;
- the rules sit in three cascade layers, `uifn.reset`, `uifn.components` and
  `uifn.preferences`, which come before any unlayered CSS of yours;
- colours, radius, spacing and control sizes come from CSS custom properties.

The one exception is hiding: closed overlays, closed accordion content and elements with the
`hidden` attribute use `display: none !important`, so a closed part stays hidden even if your CSS
sets `display` on it (including with `forceMount`).

## Set your colours

Each component reads `--uifn-component-*` variables, and those fall back to the semantic
`--uifn-color-*` tokens. Set the semantic tokens once, on `:root` or any wrapper, and every
component picks them up:

```css
:root {
  --uifn-color-accent-solid: #0f766e;
  --uifn-color-accent-contrast: #ffffff;
  --uifn-color-surface-raised: #ffffff;
  --uifn-color-surface-sunken: #f4f4f5;
  --uifn-color-text-primary: #18181b;
  --uifn-color-text-secondary: #52525b;
  --uifn-color-border-default: #d4d4d8;
  --uifn-color-border-strong: #a1a1aa;
  --uifn-color-danger-solid: #b42318;
  --uifn-radius-sm: 4px;
  --uifn-radius-md: 6px;
}
```

To change one component only, set its `--uifn-component-*` variables on that component, for
example `--uifn-component-accent` or `--uifn-component-radius-md`.

## Dark mode

When a token is not set, the surface, text and border defaults use the browser's system colours
(`Canvas` and `CanvasText`), so they follow the page's `color-scheme`. The accent and danger
defaults are fixed colours (a blue `#1d4ed8` and a red `#b42318`) that stay the same in both
schemes, so set `--uifn-color-accent-solid` and `--uifn-color-danger-solid` per theme if you want
them to change. Set `color-scheme: light dark`
on `:root` to follow the operating system, or set the tokens yourself per theme:

```css
:root {
  color-scheme: light;
}
[data-theme="dark"] {
  color-scheme: dark;
  --uifn-color-surface-raised: #18181b;
  --uifn-color-surface-sunken: #09090b;
  --uifn-color-text-primary: #fafafa;
  --uifn-color-text-secondary: #a1a1aa;
  --uifn-color-border-default: #3f3f46;
}
```

## Density

Pass `density` to a styled part to change its control height, gaps and padding. The values are
`compact`, `comfortable` and `spacious`:

```svelte
<Button density="compact">Save</Button>
```

Setting `data-uifn-density` on a wrapper element, so that every control inside it follows, needs
a `@uifn/components` stylesheet newer than 0.0.1, which is not published yet. With 0.0.1, set
`density` on each part.

## Per-part classes and variants

Styled parts accept:

| Prop | Description |
| --- | --- |
| `class` (`className` in React) | Extra classes on that part. |
| `variant` | `default`, `primary`, `secondary`, `outline`, `ghost`, `danger`, `danger-outline`, `success` or `link`, where the component uses variants. Badge also has `destructive`. |
| `size` | `sm`, `md`, `lg`, or `icon-sm`, `icon-md`, `icon-lg` for icon-only buttons. |
| `density` | `compact`, `comfortable` or `spacious` for this part. |
| `unstyled` | Drops UIFn's classes from this part while keeping its behaviour and attributes. |

## Target states from CSS

Parts carry data attributes for their anatomy and state: `data-uifn-component` and
`data-uifn-part` name the component and part, and state attributes such as `data-state="open"`,
`data-disabled` or `data-highlighted` change as the user interacts. Style against those rather
than against class names:

```css
[data-uifn-component="accordion"][data-uifn-part="trigger"][data-state="open"] {
  font-weight: 600;
}
```

## Style headless parts

`@uifn/react`, `@uifn/svelte` and `@uifn/solid` ship no CSS. Every part they render carries two
attributes to select it by:

- `data-scope` names the component, for example `tabs` or `date-picker`;
- `data-part` names the part, for example `trigger` or `hidden-input`.

State has its own attributes. `data-state` always has a value, such as `active` or `closed`. The
others that are on or off, such as `data-disabled` and `data-highlighted`, are there only while they
are true, so select `[data-disabled]` and not `[data-disabled="true"]`. The
[styling hooks reference](https://github.com/21nCo/superfunctions/blob/dev/uifn/docs/reference/styling-hooks.md)
lists the attributes of every part.

A few things to know:

- Browsers give buttons and inputs their own font, so a part that renders one does not follow your
  text. Set `font: inherit` on it, or start from `all: unset` and then add back a `:focus-visible`
  outline.
- A closed part has the `hidden` attribute. If you set `display` on such a part, add
  `:not([hidden])` to the selector, or it shows while closed.
- Popups can move to the end of `<body>` when they open. Give the content its own class instead of
  selecting it through a wrapper on the page.
- When one part renders another, such as a dialog trigger rendered as a `Button`, the element keeps
  the outer part's `data-scope` and `data-part`.

### Svelte

Svelte scopes a component's styles to the elements in its own markup, and a part's element is in
another component. Put the attribute selector in `:global()` behind a class of your own:

```svelte
<script lang="ts">
  import { Menu, Tabs } from '@uifn/svelte';

  const actions = [
    { id: 'rename', textValue: 'Rename' },
    { id: 'delete', textValue: 'Delete' },
  ];
</script>

<div class="settings">
  <Tabs.Root items={['profile', 'billing']} defaultValue="profile">
    <Tabs.List aria-label="Settings">
      <Tabs.Trigger value="profile">Profile</Tabs.Trigger>
      <Tabs.Trigger value="billing">Billing</Tabs.Trigger>
    </Tabs.List>
    <Tabs.Content value="profile">Your profile</Tabs.Content>
    <Tabs.Content value="billing">Your invoices</Tabs.Content>
  </Tabs.Root>
</div>

<Menu.Root items={actions}>
  <Menu.Trigger>Actions</Menu.Trigger>
  <Menu.Positioner>
    <Menu.Content class="settings-menu">
      {#each actions as { id, textValue } (id)}
        <Menu.Item value={id}>{textValue}</Menu.Item>
      {/each}
    </Menu.Content>
  </Menu.Positioner>
</Menu.Root>

<style>
  .settings :global([data-scope='tabs'][data-part='trigger']) {
    all: unset;
    font: inherit;
    padding: 0.5rem 0.75rem;
    cursor: pointer;
  }

  .settings :global([data-scope='tabs'][data-part='trigger'][data-state='active']) {
    box-shadow: inset 0 -2px currentColor;
  }

  .settings :global([data-scope='tabs'][data-part='trigger']:focus-visible) {
    outline: 2px solid;
  }

  /* The menu moves to the end of the body when it opens, so it has its own class. */
  :global(.settings-menu [data-scope='menu'][data-part='item']) {
    padding: 0.375rem 0.75rem;
  }

  :global(.settings-menu [data-scope='menu'][data-part='item'][data-highlighted]) {
    background: #1d4ed8;
    color: #fff;
  }
</style>
```

### React and Solid

CSS Modules rename classes but leave attribute selectors alone, so a class on the root is enough:

```css
/* Settings.module.css */
.tabs [data-scope="tabs"][data-part="trigger"] {
  all: unset;
  font: inherit;
}
.tabs [data-scope="tabs"][data-part="trigger"][data-state="active"] {
  box-shadow: inset 0 -2px currentColor;
}
.tabs [data-scope="tabs"][data-part="trigger"]:focus-visible {
  outline: 2px solid;
}
```

```tsx
import { Tabs } from "@uifn/react";
import styles from "./Settings.module.css";

export function Settings() {
  return (
    <Tabs.Root className={styles.tabs} items={["profile", "billing"]} defaultValue="profile">
      <Tabs.List aria-label="Settings">
        <Tabs.Trigger value="profile">Profile</Tabs.Trigger>
        <Tabs.Trigger value="billing">Billing</Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="profile">Your profile</Tabs.Content>
      <Tabs.Content value="billing">Your invoices</Tabs.Content>
    </Tabs.Root>
  );
}
```

In Solid, import from `@uifn/solid` and write `class` instead of `className`. The CSS stays the same.

## Built in

The stylesheet also handles right-to-left layouts (`dir="rtl"`), `prefers-reduced-motion`
(animations are cut to near zero) and Windows high-contrast mode (`forced-colors`).
