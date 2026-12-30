# @uifn/react

Headless React adapter for `uifn` primitives.

`@uifn/react` is permanently headless. It renders accessible behavior and
anatomy from `@uifn/core` and `@uifn/dom`, but it does not ship visual CSS,
tokens, themes, or component styling. Use it to build a design system; use
`@uifn/components-react` plus `@uifn/components/styles.css` for the maintained
styled compounds.

SFN-15 requires this package to expose React hooks, compound components, optional slot-style composition, headless prop getters, SSR/hydration coverage, and conformance through `@uifn/adapter-kit`.

Status: `beta`.

Layer: `adapter`.

## Styling

Every rendered part carries `data-scope` (the primitive, such as `tabs`) and `data-part` (the part, such as `trigger`), and its state as `data-state` and flags such as `data-disabled` that are present only while true. Select on those from any CSS. The [theming guide](https://github.com/21nCo/superfunctions/blob/dev/uifn/docs/content/docs/theming.md#style-headless-parts) has examples, and the [styling hooks reference](https://github.com/21nCo/superfunctions/blob/dev/uifn/docs/reference/styling-hooks.md) lists every part.

## Workbench

The React Workbench app is `@uifn/example-react-workbench` under `uifn/examples/react-workbench`.

```bash
npm --workspace @uifn/examples run dev:react
npm run verify:uifn-browser -- --framework react
```

For popups without a Portal part, such as Select, Menu, Popover and Combobox, pass a custom `container` to `Positioner` when nesting `Content` inside it. Positioner and Content share that portal; a nested Content container throws a descriptive error. A standalone Content can receive its own container.

A `container` is an element or shadow root, a selector, or a function called when the popup mounts, such as `() => ref.current`. A Root's `environment` sets the default for its portaled parts through the `portalContainer` capability:

```tsx
import { Popover } from '@uifn/react'
import { UIFN_PORTAL_CONTAINER_CAPABILITY } from '@uifn/dom'

const environment = { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: '#app-overlays' } }

<Popover environment={environment}>…</Popover>
```

The part's own `container` comes first, then this default, then `document.body`. A selector that matches nothing falls back to the next step and, when the environment's `mode` is `development` or `test`, reports `UIFN_PORTAL_CONTAINER_NOT_FOUND` to its `warn`. Content mounted this way inherits the container's CSS variables and scoped styles. A Root reads its `environment` once, when it mounts.

When the container is a shadow root and the popups use the styled components, that shadow root needs the UIfn stylesheet inside it, as a `<style>`, a `<link>` or an adopted stylesheet, because styles of the page do not reach into it. When the environment's `mode` is `development`, a shadow root without it is reported once to the environment's `warn` as `UIFN_PORTAL_STYLESHEET_MISSING`. With Vite, for example:

```tsx
import { Popover } from '@uifn/components-react'
import styles from '@uifn/components/styles.css?inline'

function overlays() {
  const host = document.querySelector('#overlays')!
  if (host.shadowRoot) return host.shadowRoot
  const shadow = host.attachShadow({ mode: 'open' })
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(styles)
  shadow.adoptedStyleSheets = [sheet]
  return shadow
}

<Popover.Root>
  <Popover.Trigger>Open</Popover.Trigger>
  <Popover.Positioner container={overlays}><Popover.Content aria-label="Details">…</Popover.Content></Popover.Positioner>
</Popover.Root>
```
