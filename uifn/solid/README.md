# @uifn/solid

Native, permanently headless Solid compounds for all 69 uifn primitives and their 466 catalog-defined anatomy parts. Controllers come from `@uifn/core`; portals, focus, layers, positioning, presence, and form integration come from `@uifn/dom`. The adapter owns Solid composition and reactivity only.

This package never ships visual CSS, tokens, themes, or component styling. Use
it to build a design system; use `@uifn/components-solid` plus
`@uifn/components/styles.css` for the maintained styled compounds.

Status: `beta`. Requires Solid `>=1.9.0 <2`.

## Install and use

```bash
npm install @uifn/solid solid-js
```

```tsx
import { createSignal } from 'solid-js';
import { Accordion } from '@uifn/solid/accordion';

export function Settings() {
  const [value, setValue] = createSignal<string[]>([]);

  return (
    <Accordion.Root
      type="multiple"
      items={['account']}
      value={value()}
      onValueChange={(next) => setValue(next as string[])}
    >
      <Accordion.Item value="account">
        <Accordion.Header value="account">
          <Accordion.Trigger value="account">Account</Accordion.Trigger>
        </Accordion.Header>
        <Accordion.Content value="account">Account settings</Accordion.Content>
      </Accordion.Item>
    </Accordion.Root>
  );
}
```

Every primitive supports a root import such as `@uifn/solid/accordion`; `@uifn/solid` exports the complete catalog. Prefer direct subpaths when bundle size is critical.

## Styling

Every rendered part carries `data-scope` (the primitive, such as `tabs`) and `data-part` (the part, such as `trigger`), and its state as `data-state` and flags such as `data-disabled` that are present only while true. Select on those from any CSS. The [theming guide](https://github.com/21nCo/superfunctions/blob/dev/uifn/docs/content/docs/theming.md#style-headless-parts) has examples, and the [styling hooks reference](https://github.com/21nCo/superfunctions/blob/dev/uifn/docs/reference/styling-hooks.md) lists every part.

## Composition

Root and part components accept native intrinsic props, `as`, `ref`, children, and a `render` callback. The callback receives reactive accessors for projected props, state, actions, lifecycle counters, and the internal bridge:

```tsx
<Dialog.Root render={(api) => (
  <section {...api.props()} data-open={api.state().open}>
    <Dialog.Trigger>Open</Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Content>
        <Dialog.Title>Profile</Dialog.Title>
        <Dialog.Description>Edit your profile.</Dialog.Description>
      </Dialog.Content>
    </Dialog.Portal>
  </section>
)} />
```

Read `api.props()`, `api.state()`, and `api.actions()` inside a reactive scope. Do not destructure their current values and expect them to remain live.

## SSR and hydration

The published package contains standard Solid JSX and must be compiled with the Solid plugin. For an SSR application, enable the plugin's paired hydratable transforms in both the browser and server Vite environments:

```ts
import solid from 'vite-plugin-solid';

export default {
  plugins: [solid({ ssr: true })],
};
```

Use the normal Solid `renderToString`/`hydrate` or SolidStart pipeline. uifn assigns primitive IDs from a render-owner-local sequence, so concurrent server renders and browser hydration reproduce controller IDs without sharing mutable request state. Explicit `environment.scopeId` and `environment.hydrationSeed` remain available for application-controlled identity.

Portals render in place on the server and move through the shared DOM platform after hydration. Pass `container` (an element, shadow root, selector or function) to a Portal part, or to `Positioner` or `Content` of a popup without one. A Root's `environment` sets the default for its portaled parts: `environment={{ capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: '#app-overlays' } }}`, with the name imported from `@uifn/dom`. The part's own `container` comes first, then this default, then `document.body`. A selector that matches nothing falls back to the next step and, when the environment's `mode` is `development` or `test`, reports `UIFN_PORTAL_CONTAINER_NOT_FOUND` to its `warn`. Content mounted this way inherits the container's CSS variables and scoped styles. Native hidden inputs participate in `FormData` and form reset. Disposing the Solid owner synchronously destroys controllers, listeners, portal ownership, and DOM services.

When the container is a shadow root and the popups use the styled components, that shadow root needs the UIfn stylesheet inside it, as a `<style>`, a `<link>` or an adopted stylesheet, because styles of the page do not reach into it. When the environment's `mode` is `development`, a shadow root without it is reported once to the environment's `warn` as `UIFN_PORTAL_STYLESHEET_MISSING`. With Vite, for example:

```tsx
import { Popover } from '@uifn/components-solid';
import styles from '@uifn/components/styles.css?inline';

function overlays() {
  const host = document.querySelector('#overlays')!;
  if (host.shadowRoot) return host.shadowRoot;
  const shadow = host.attachShadow({ mode: 'open' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(styles);
  shadow.adoptedStyleSheets = [sheet];
  return shadow;
}

<Popover.Root>
  <Popover.Trigger>Open</Popover.Trigger>
  <Popover.Positioner container={overlays}><Popover.Content aria-label="Details">…</Popover.Content></Popover.Positioner>
</Popover.Root>
```

## Generation and verification

The compound source is generated from `uifn/catalog/generated/catalog.json`; do not hand-edit `src/generated`.

```bash
npm --workspace @uifn/solid run generate:check
npm --workspace @uifn/solid run typecheck
npm --workspace @uifn/solid run test
npm --workspace @uifn/solid run test
```

The phase verifier checks exact catalog/export inventory, stale-reactivity mutations, SSR determinism, packaged and source consumers, Chromium/Firefox/WebKit behavior, tree shaking, forms, portals, dynamic collections, abrupt disposal, and tarball contents.

## Workbench

```bash
npm --workspace @uifn/examples run dev:solid
npm run verify:uifn-browser -- --framework solid
```
