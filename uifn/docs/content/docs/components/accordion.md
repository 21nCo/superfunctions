---
title: "Accordion"
description: "Stacked sections that expand and collapse."
---

An accordion shows a list of headers; each opens a panel of content. UIFn handles the
`aria-expanded` and `aria-controls` wiring and opening sections from the keyboard.

## Import

<Tabs items={["Svelte", "React"]}>
<Tab value="Svelte">

```ts
// Styled
import { Accordion } from "@uifn/components-svelte/accordion";
// Headless
import { Accordion } from "@uifn/svelte/accordion";
```

</Tab>
<Tab value="React">

```ts
// Styled
import { Accordion } from "@uifn/components-react/accordion";
// Headless
import { Accordion } from "@uifn/react/accordion";
```

</Tab>
</Tabs>

## Example

Several sections open at once, with the open sections kept in your own state. With `@uifn/components-svelte` 0.0.3, `svelte-check` reports missing styling props on the Svelte parts; see the note in [Getting started](/docs/getting-started).

<Tabs items={["Svelte", "React"]}>
<Tab value="Svelte">

```svelte
<script lang="ts">
  import { Accordion } from "@uifn/components-svelte/accordion";

  const sections = [
    { id: "billing", title: "Billing", body: "Invoices are sent on the first of the month." },
    { id: "shipping", title: "Shipping", body: "Orders ship within two days." },
  ];
  let open = $state<string | string[]>(["billing"]);
</script>

<Accordion.Root
  type="multiple"
  items={sections.map((section) => section.id)}
  value={open}
  onValueChange={(next: string | string[]) => (open = next)}
>
  {#each sections as section (section.id)}
    <Accordion.Item value={section.id}>
      <Accordion.Header value={section.id}>
        <Accordion.Trigger value={section.id}>
          {section.title}
          <Accordion.Indicator value={section.id} />
        </Accordion.Trigger>
      </Accordion.Header>
      <Accordion.Content value={section.id}>{section.body}</Accordion.Content>
    </Accordion.Item>
  {/each}
</Accordion.Root>
```

</Tab>
<Tab value="React">

```tsx
import { useState } from "react";
import { Accordion } from "@uifn/components-react/accordion";

const sections = [
  { id: "billing", title: "Billing", body: "Invoices are sent on the first of the month." },
  { id: "shipping", title: "Shipping", body: "Orders ship within two days." },
];

export function Faq() {
  const [open, setOpen] = useState<string | string[]>(["billing"]);
  return (
    <Accordion.Root
      type="multiple"
      items={sections.map((section) => section.id)}
      value={open}
      onValueChange={setOpen}
    >
      {sections.map((section) => (
        <Accordion.Item key={section.id} value={section.id}>
          <Accordion.Header value={section.id}>
            <Accordion.Trigger value={section.id}>
              {section.title}
              <Accordion.Indicator value={section.id} />
            </Accordion.Trigger>
          </Accordion.Header>
          <Accordion.Content value={section.id}>{section.body}</Accordion.Content>
        </Accordion.Item>
      ))}
    </Accordion.Root>
  );
}
```

</Tab>
</Tabs>

Leave out `value` and use `defaultValue` when you don't need to read or set the open sections
yourself.

## Parts

| Part | Element | Purpose |
| --- | --- | --- |
| `Root` | `div` | Holds the state. Takes the props below. |
| `Item` | `div` | One section. `value` names it. |
| `Header` | `h2` | The heading that wraps the trigger. Change the level with the `render` snippet (Svelte) or composition props (React). |
| `Trigger` | `button` | Opens and closes its section. |
| `Content` | `div` | The section's panel. It stays in the DOM while closed, with the `hidden` attribute. With the headless parts, `forceMount` drops `hidden`, so a closed panel shows unless you hide it yourself (for example to animate it). The styled stylesheet hides closed content with `display: none !important` inside its cascade layer, and a layered `!important` rule beats `!important` in your unlayered CSS, so a styled panel stays hidden while closed even with `forceMount`. Use the headless parts if you need a closed panel to stay visible. |
| `Indicator` | `span` | Optional chevron or icon that follows the open state. |

Every part except `Root` takes the `value` of the item it belongs to.

## Root props

| Prop | Type | Default | Description |
| --- | --- | --- | --- |
| `type` | `"single" \| "multiple"` | `"single"` | Whether one or several sections can be open. |
| `items` | `string[]` | `[]` | The section values, in order. Pass it: the first section's header is in the Tab order only when it is listed here, because UIFn doesn't collect sections from the rendered items yet. |
| `value` | `string \| string[]` | | The open sections, when you control them. Pair it with `onValueChange`; the headless Svelte root also accepts `bind:value`. |
| `defaultValue` | `string \| string[]` | | The sections open at first, when UIFn keeps the state. |
| `onValueChange` | `(value) => void` | | Called with the new open sections. |
| `collapsible` | `boolean` | `false` | With `type="single"`, lets the open section close again. |
| `disabled` | `boolean` | `false` | Disables every section. |
| `orientation` | `"vertical" \| "horizontal"` | `"vertical"` | Which arrow keys the navigation uses once it is wired; see Keyboard. |

The styled parts also take `class` (`className` in React), `variant`, `size`, `density` and
`unstyled`; see [Theming](/docs/theming).

## Keyboard

| Key | Action |
| --- | --- |
| Tab, Shift+Tab | Move focus to the accordion's header that is in the Tab order. |
| Enter, Space | Open or close the focused section. |

Keyboard movement between headers is incomplete in the current release: only one header is in
the Tab order, and arrow keys, Home and End aren't wired to the rendered triggers. Keyboard users
can't reach the other headers yet, so don't rely on the accordion for content they must reach.

## Styling hooks

Parts carry data attributes you can target from CSS, such as `data-state="open"` or
`data-state="closed"` on items, triggers and content, and `data-disabled` on disabled parts.
