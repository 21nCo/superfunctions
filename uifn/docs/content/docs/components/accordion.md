---
title: "Accordion"
description: "Stacked sections that expand and collapse, with keyboard navigation between headers."
---

An accordion shows a list of headers; each opens a panel of content. UIFn handles the
`aria-expanded` and `aria-controls` wiring, focus moving between headers with the arrow keys,
and Home and End.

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

Several sections open at once, with the open sections bound to a variable:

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

<Accordion.Root type="multiple" bind:value={open}>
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
    <Accordion.Root type="multiple" value={open} onValueChange={setOpen}>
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
| `Content` | `div` | The section's panel. Hidden while closed; pass `forceMount` to keep it in the DOM. |
| `Indicator` | `span` | Optional chevron or icon that follows the open state. |

Every part except `Root` takes the `value` of the item it belongs to.

## Root props

| Prop | Type | Default | Description |
| --- | --- | --- | --- |
| `type` | `"single" \| "multiple"` | `"single"` | Whether one or several sections can be open. |
| `value` | `string \| string[]` | | The open sections, when you control them. Bindable in Svelte (`bind:value`). |
| `defaultValue` | `string \| string[]` | | The sections open at first, when UIFn keeps the state. |
| `onValueChange` | `(value) => void` | | Called with the new open sections. |
| `collapsible` | `boolean` | `false` | With `type="single"`, lets the open section close again. |
| `disabled` | `boolean` | `false` | Disables every section. |
| `orientation` | `"vertical" \| "horizontal"` | `"vertical"` | Which arrow keys move between headers. |

The styled parts also take `class` (`className` in React), `variant`, `size`, `density` and
`unstyled`; see [Theming](/docs/theming).

## Keyboard

| Key | Action |
| --- | --- |
| Enter, Space | Open or close the focused section. |
| Arrow Down / Arrow Up | Move focus to the next or previous header (Right and Left when horizontal). |
| Home / End | Move focus to the first or last header. |

## Styling hooks

Parts carry data attributes you can target from CSS, such as `data-state="open"` or
`data-state="closed"` on items, triggers and content, and `data-disabled` on disabled parts.
