---
title: "Getting started"
description: "Install UIFn, import the stylesheet and render a first component in Svelte or React."
---

## Requirements

- Svelte 5.20 or later (below 6), or React 18.3 or 19 with `react-dom`.
- Node.js 20 to 22 for builds and server rendering with the styled packages (`@uifn/components-svelte` and `@uifn/components-react` declare `>=20 <23`). The headless packages also run on Node.js 23 and 24.

## Install the styled components

The styled packages are the quickest start: they render the headless parts with UIFn's default
look, and you restyle them with CSS variables later.

<Tabs items={["Svelte", "React"]}>
<Tab value="Svelte">

```sh
npm install @uifn/components-svelte @uifn/components
```

</Tab>
<Tab value="React">

```sh
npm install @uifn/components-react @uifn/components
```

</Tab>
</Tabs>

`@uifn/components` holds the stylesheet. Import it once, at the root of your app (a root layout
or your entry file):

```ts
import "@uifn/components/styles.css";
```

## Render a component

Each component is a compound: a `Root` plus named parts. Import it from its own subpath so your
bundle only carries what you use.

<Tabs items={["Svelte", "React"]}>
<Tab value="Svelte">

```svelte
<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import "@uifn/components/styles.css";

  let saving = $state(false);
</script>

<Button.Root variant="primary" onclick={() => (saving = true)}>
  <Button.Label>{saving ? "Saving…" : "Save"}</Button.Label>
</Button.Root>
```

With `@uifn/components-svelte` 0.0.3, `svelte-check` reports missing props such as `size`,
`density`, `classes` and `styles` on these components. They still render, and a later release makes
those props optional.

</Tab>
<Tab value="React">

```tsx
import { useState } from "react";
import { Button } from "@uifn/components-react/button";
import "@uifn/components/styles.css";

export function SaveButton() {
  const [saving, setSaving] = useState(false);
  return (
    <Button.Root variant="primary" onClick={() => setSaving(true)}>
      <Button.Label>{saving ? "Saving…" : "Save"}</Button.Label>
    </Button.Root>
  );
}
```

</Tab>
</Tabs>

Every styled part also accepts `class` (`className` in React), `variant`, `size`, `density` and
`unstyled`. `variant` is one of `default`, `primary`, `secondary`, `outline`, `ghost`, `danger`,
`danger-outline`, `success` or `link` (Badge also has `destructive`); `size` is `sm`, `md`, `lg` or an `icon-*` size.

## Go headless instead

If you want no default styling at all, install the headless package for your framework and
style the parts yourself. The parts render the same elements and data attributes, without CSS.

```sh
npm install @uifn/svelte @uifn/core @uifn/dom @uifn/adapter-kit
npm install @uifn/react @uifn/core @uifn/dom @uifn/adapter-kit
```

```svelte
<script lang="ts">
  import { Accordion } from "@uifn/svelte/accordion";
</script>

<Accordion.Root type="single" collapsible items={["shipping"]}>
  <Accordion.Item value="shipping">
    <Accordion.Header value="shipping">
      <Accordion.Trigger value="shipping">Shipping</Accordion.Trigger>
    </Accordion.Header>
    <Accordion.Content value="shipping">Orders ship within two days.</Accordion.Content>
  </Accordion.Item>
</Accordion.Root>
```

## Server rendering

Components render plain semantic HTML on the server and take over in the browser without
changing their IDs, so they work with SvelteKit and Next.js server rendering. Portal parts differ
by framework: in Svelte they render in place on the server and move to their container after the
page loads; in React they render nothing on the server and mount after hydration, so popup
markup isn't in the initial HTML.

## Next steps

- [Accordion](/docs/components/accordion) shows a complete component with its props.
- [Theming](/docs/theming) covers colours, dark mode and density.
