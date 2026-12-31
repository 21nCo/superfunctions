# @uifn/dom

`@uifn/dom` is uifn's sole production browser-behavior layer. It is framework-neutral and root-scoped: every service receives an explicit `Document`, `ShadowRoot`, or `HTMLElement` and owns a deterministic teardown path.

React, Svelte, and Solid adapters bind these services to their lifecycle systems. They must not recreate focus traps, outside-click listeners, scroll locks, floating geometry, portals, or transition timers.

## Overlay binding

`createUIFnOverlayDomBinding` is the single executor for the eight core overlay policies. Adapters render controller parts, retain element refs, and bind them to an acquired platform:

```ts
import { createPopoverController } from '@uifn/core'
import { acquireUIFnDomPlatform, createUIFnOverlayDomBinding } from '@uifn/dom'

const controller = createPopoverController({}, { scopeId: 'account-popover' })
const lease = acquireUIFnDomPlatform({ root: trigger.ownerDocument })
const binding = createUIFnOverlayDomBinding({
  platform: lease.platform,
  controller,
  trigger,
  content,
  positioner,
  reference: trigger,
  portalNode: positioner,
})

// Adapter teardown
binding.destroy()
controller.destroy()
lease.release()
```

For Popover, HoverCard and Tooltip, set `sideOffset`, `alignOffset` and `collisionPadding` on the controller; the binding reads them from its state (5, 0 and 8 by default). The binding options of the same name apply only to controllers without these fields, such as dialogs.

Pass `parent` when an overlay is portaled from another overlay. The binding registers document and Shadow DOM branches with the parent layer, focus scope, and modal isolation manager. Touch outside dismissal completes on pointer-up; interrupted presence, removed triggers, abrupt unmount, and nested modal locks all retain deterministic cleanup.

## Sticky header in a plain HTML table

The React, Svelte, and Solid tables install `createUIFnStickyHeaderAdapterBinding` themselves. A table written in plain HTML with the `@uifn/components` stylesheet has to call it. The stylesheet's scroll padding alone is not enough in Firefox, which leaves a focused control where it is when part of it is already in view, even if the sticky header covers the rest.

```html
<div id="orders" data-uifn-component="table" data-uifn-part="root" style="--uifn-table-max-block-size: 12rem">
  <table data-uifn-component="table" data-uifn-part="table">
    <thead data-uifn-component="table" data-uifn-part="header">
      <tr data-uifn-component="table" data-uifn-part="row">
        <th data-uifn-component="table" data-uifn-part="head">Order</th>
        <th data-uifn-component="table" data-uifn-part="head">Action</th>
      </tr>
    </thead>
    <tbody data-uifn-component="table" data-uifn-part="body">
      <tr data-uifn-component="table" data-uifn-part="row">
        <td data-uifn-component="table" data-uifn-part="cell">Example order</td>
        <td data-uifn-component="table" data-uifn-part="cell">
          <button type="button" data-uifn-component="button" data-uifn-part="root">Open</button>
        </td>
      </tr>
    </tbody>
  </table>
</div>
```

Run this once the table is in the document:

```ts
import { acquireUIFnDomPlatform, createUIFnStickyHeaderAdapterBinding } from '@uifn/dom'

const root = document.querySelector<HTMLElement>('#orders')!
const lease = acquireUIFnDomPlatform({ root: root.ownerDocument })
const handles: Array<{ destroy(): void }> = []

createUIFnStickyHeaderAdapterBinding({
  header: 'header',
  property: '--uifn-table-header-rendered-size',
})({
  root,
  platform: lease.platform,
  controller: null,
  portalManagedExternally: false,
  bridge: {
    definition: { name: 'table' },
    getElement: (part) => root.querySelector<HTMLElement>(`[data-uifn-part="${part}"]`),
    getElementEntries: () => [],
  },
  add: (handle) => handles.push(handle),
})

// Call this when the table is removed.
export function removeStickyHeader() {
  handles.forEach((handle) => handle.destroy())
  lease.release()
}
```

The binding scrolls keyboard focus clear of the header. It also measures the header, so you don't have to set `--uifn-table-header-block-size` for a header that is taller than a row.

## Platform lifecycle

```ts
import { acquireUIFnDomPlatform } from '@uifn/dom'

const lease = acquireUIFnDomPlatform({ root: element.ownerDocument })
const layer = lease.platform.layers.register({
  element,
  onDismiss: () => close(),
})

// Framework cleanup / owner disposal
layer.destroy()
lease.release()
```

`acquireUIFnDomPlatform` shares one lazily-created service set per root and reference-counts consumers. `createUIFnDomPlatform` creates an explicitly owned platform instead. Destroy/release is idempotent; all listeners, observers, timers, animation frames, stateful DOM mutations, and service resources return to zero.

## Owned services

- root event delegation, observer lifecycles, input modality, focus-visible decisions, and native tabbable/focusable discovery;
- composed-path dismissable layers with top-eligible routing, branches, portals, Shadow DOM, touch, right-click, focus outside, Escape, and cancellation;
- nested focus scopes with trap/loop, autofocus cancellation, deterministic fallback, and focus restoration;
- modal accessibility isolation, inertness, pointer isolation, nested desktop/iOS scroll locking, compensation, and exact restoration;
- wrapped Floating UI positioning with offset, flip, shift, size, arrow, hide, inline, explicit boundaries, RTL, virtual anchors, and auto-update cleanup;
- root-aware portals, transition-aware presence, animation cancellation, interruption, force-mount, and reduced-motion handling;
- native form bridges, validation/reset/disabled-fieldset behavior, ordered live regions, deduplication, and stale-message rejection;
- scoped multi-pointer tracking for gesture bindings.

The public API exposes owned uifn contracts rather than dependency APIs. Floating UI and `tabbable` remain private implementation details; see `DEPENDENCIES.md` for their review record.

## Root and environment injection

```ts
import { createUIFnDomScope } from '@uifn/dom'

const scope = createUIFnDomScope({
  root: shadowRoot,
  environment: {
    locale: 'hi-IN',
    direction: 'rtl',
    reducedMotion: false,
    trace: (record) => diagnostics.push(record),
    error: (error) => report(error),
  },
})

scope.destroy()
```

The environment of a DOM scope needs no `scopeId`, `hydrationSeed` or `generateId`; a scope without one gets a unique `scopeId`. Controllers rendered on the server need an ID source of their own, because a DOM scope exists only in the browser.

Imports do not read browser globals. The same contracts work with same-origin iframe documents and open shadow roots. Optional capability failures use stable uifn errors rather than ambient `ReferenceError`s.

## Portal container

A portal's `target` (`portalTarget` on the overlay, popup and menu bindings) is an element or shadow root, a selector looked up in the scope root, or a function called each time the portal mounts. Set a default for every portal in a scope through the environment's `portalContainer` capability, which takes the same three forms:

```ts
import { createUIFnDomScope, UIFN_PORTAL_CONTAINER_CAPABILITY } from '@uifn/dom'

const scope = createUIFnDomScope({
  root: document,
  environment: {
    mode: 'development',
    warn: (warning) => console.warn(warning.message),
    capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: '#app-overlays' },
  },
})
```

The portal's own target comes first, then the environment default, then `document.body` (or the shadow root, in a shadow-rooted scope). A selector that matches nothing falls back to the next step and, outside production mode, reports `UIFN_PORTAL_CONTAINER_NOT_FOUND` to the environment's `warn` once per scope. A target function that returns `null` throws `UIFN_DOM_SCOPE_INVALID`.

The adapters share one scope per document, so they pass each Root's own environment instead: `createUIFnPortal` takes it as `environment`, the overlay, popup and menu bindings as `portalEnvironment`, and `resolveUIFnPortalTarget` as its third argument. It comes before the scope's environment, whose default container still applies when the Root's sets none, and whose `warn` is used when the Root's sets neither `mode` nor `warn`.

## Verification

```sh
npm run verify:uifn-dom-platform
npm --workspace @uifn/dom run typecheck
npm --workspace @uifn/dom run test
npm --workspace @uifn/dom run test:browser -- --project=chromium --project=firefox --project=webkit
```

`test:browser` runs the Playwright specs under `browser/`. Without `--project` it also runs the mobile projects. The navigation cases also run with Pixel 7 settings in the `chromium` project and iPhone 13 settings in the `webkit` project, so the desktop projects cover them. Adapter-level scenarios, which mount Svelte, React, and Solid fixtures, live in [`browser/adapters`](browser/adapters/README.md). Before the tests start, Playwright builds the adapters and their dependencies, `@uifn/dom` included, through turbo. The `uifn browser tests` workflow runs the three desktop engines on every pull request to `dev`, `next`, or `main` that changes `uifn/**`, and on every push to `dev`.

The phase gate builds and packs the public package, imports it in a clean consumer, rejects seeded framework-local behavior forks, and runs all `TV-DOM-001` through `TV-DOM-007` positive/negative vectors in Chromium, Firefox, and WebKit with screenshots and traces.
