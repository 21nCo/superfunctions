# Listbox

Canonical primitive: `listbox`.

## Overview

<a id="overview"></a>

Listbox is the stable styled selection-collection primitive. Behavior is owned by `@uifn/core`; framework packages adapt that behavior and the styled packages add public parts and tokens. Implementation kind: `interactive-controller`.

## Anatomy

<a id="anatomy"></a>

| Part | Public export | Native basis | Cardinality | Required value | React props | Svelte props | Solid props |
|---|---|---|---|---|---|---|---|
| `root` | `ListboxRoot` | `div` | one | — | `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `label` | `ListboxLabel` | `label` | one | — | `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `content` | `ListboxContent` | `div` | one | — | `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `item` | `ListboxItem` | `div` | many | `string` | `value: string`, `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `value: string`, `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `value: string`, `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `itemIndicator` | `ListboxItemIndicator` | `span` | many | `string` | `value: string`, `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `value: string`, `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `value: string`, `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `group` | `ListboxGroup` | `div` | many | `string` | `value: string`, `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `value: string`, `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `value: string`, `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `groupLabel` | `ListboxGroupLabel` | `div` | many | `string` | `value: string`, `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `value: string`, `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `value: string`, `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `hiddenInput` | `ListboxHiddenInput` | `input` | many | `string` | `value: string`, `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `value: string`, `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `value: string`, `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |

## State, actions, and parts

<a id="state-actions-parts"></a>

Controller and context ownership:

- Core: `@uifn/core/listbox: createListboxController(props, environment?)`
- State: `ListboxState`
- Actions: `ListboxActions`
- Parts: `ListboxController["parts"]`
- DOM owner: @uifn/dom owns root-scope-modality-tabbability, form-bridges-live-regions
- react context: `ListboxProvider and useListbox(inputs); adapter context remains private`
- svelte context: `ListboxProvider; adapter context remains private to compound descendants`
- solid context: `ListboxProvider; adapter context remains private to compound descendants`

States:

- `idle` (semantic)
- `focused` (semantic)
- `selecting` (semantic)

Complete transition signatures:

- `{ type: "NAVIGATE"; key: "ArrowDown" | "ArrowUp" | "ArrowLeft" | "ArrowRight" | "Home" | "End" }` — Listbox semantic transition event NAVIGATE. Source: controller-or-native-contract.
- `{ type: "TYPEAHEAD" }` — Listbox semantic transition event TYPEAHEAD. Source: controller-or-native-contract.
- `{ type: "SELECT"; key: string; inputModality?: "keyboard" | "pointer" | "touch" | "virtual" }` — Listbox semantic transition event SELECT. Source: controller-or-native-contract.
- `{ type: "TOGGLE"; key?: string; inputModality?: "keyboard" | "pointer" | "touch" | "virtual" }` — Listbox semantic transition event TOGGLE. Source: controller-or-native-contract.
- `{ type: "SET_VALUE"; value: UIFnSelectionValue }` — Listbox semantic transition event SET_VALUE. Source: controller-or-native-contract.
- `{ type: "FORM_RESET"; form?: string }` — Listbox semantic transition event FORM_RESET. Source: controller-or-native-contract.

Controlled callbacks:

- `onValueChange(value: UIFnSelectionValue) => void` — Called after Listbox requests a value change. Controlled consumers must commit the value back through value.

Root inputs and defaults:

| Input | Type | Required | Reactive | Default | Description |
|---|---|---:|---:|---|---|
| `value` | `UIFnSelectionValue` | no | yes | `undefined (uncontrolled)` | Optional reactive value input from the canonical Listbox contract. |
| `defaultValue` | `UIFnSelectionValue` | no | yes | `undefined (component initial value)` | Optional reactive defaultValue input from the canonical Listbox contract. |
| `items` | `readonly TItem[]` | yes | yes | `required` | Required reactive items input from the canonical Listbox contract. |
| `multiple` | `boolean` | no | yes | `undefined → false` | Optional reactive multiple input from the canonical Listbox contract. |
| `orientation` | `string` | no | yes | `undefined (no public prop override)` | Optional reactive orientation input from the canonical Listbox contract. |
| `name` | `string` | no | yes | `undefined (no public prop override)` | Optional reactive name input from the canonical Listbox contract. |
| `disabled` | `boolean` | no | yes | `undefined → false` | Optional reactive disabled input from the canonical Listbox contract. |
| `readOnly` | `boolean` | no | yes | `undefined → false` | Optional reactive readOnly input from the canonical Listbox contract. |
| `required` | `boolean` | no | yes | `undefined → false` | Optional reactive required input from the canonical Listbox contract. |

## Controlled and uncontrolled

<a id="controlled-uncontrolled"></a>

Control mode: `single-or-multiple`. Controlled inputs: `value`. Uncontrolled defaults: `defaultValue`. Change events: `VALUE_CHANGE`. Do not switch mode after mount.

## Accessibility

<a id="accessibility"></a>

Profile: `selection-collection`. Native semantic basis: Use the declared listbox, combobox, radio, checkbox, switch, tag, or tree selection model.

Accessible name required: yes; accepted sources: label-element, aria-label, aria-labelledby. WCAG mapping: 1.3.1, 2.1.1, 2.1.2, 2.4.3, 2.4.7, 3.3.1, 3.3.2, 4.1.2, 4.1.3. Normative basis: native-html, wai-aria-apg-listbox, wai-aria-apg-combobox, wai-aria-apg-radio. Final manual accessibility review remains outstanding. Automated and current manual evidence does not include JAWS, which remains explicitly user-deferred.

## Keyboard, pointer, and touch

<a id="keyboard-pointer-touch"></a>

Keyboard model: `selection-specific`; keys: `Tab`, `Shift+Tab`, `ArrowDown`, `ArrowUp`, `ArrowLeft`, `ArrowRight`, `Home`, `End`, `PageUp`, `PageDown`, `Enter`, `Space`, `Escape`, `typeahead`. Pointer/touch obligations: select-item, toggle-item, touch-scroll-arbitration. Focus obligations: active-item, selected-item, dynamic-collection-focus-repair.

## Forms

<a id="forms"></a>

Participation: `controller-bridge`; value shape: `multiple`; reset: `controller-and-native-form`; validation: `native-proxy-and-controller`.

## Direction and locale

<a id="direction-locale"></a>

RTL contract: Declare logical versus physical direction behavior and mirror only directional semantics. Direction is supplied through DOM `dir`; locale-sensitive labels and formatting stay application-owned unless a primitive input says otherwise.

## SSR and hydration

<a id="ssr-hydration"></a>

The controller is deterministic and DOM access is adapter-owned. Render the same controlled/default inputs on server and first client render. Portal, presence, root-scope, modality, and tabbability services (root-scope-modality-tabbability, form-bridges-live-regions) activate only after the DOM is available.

## Composition and styling

<a id="composition-styling"></a>

Use the compound root `Listbox` or named parts shown above. Import `@uifn/components/styles.css` once, then override tokens or low-specificity part selectors in a later CSS layer.

The styled `ListboxItemIndicator` is a 1rem icon slot that draws its own check. Text children, including the default glyph, are hidden; `svg` or `img` children replace the drawn check, and an `unstyled` indicator keeps whatever you render.

Stable data attributes:

- `data-uifn-component="listbox"` on all styled parts; stable.
- `data-uifn-part="root | label | content | item | itemIndicator | group | groupLabel | hiddenInput"` on all styled parts; stable.
- `data-state="idle | focused | selecting"` on stateful parts; stable semantic state.
- `data-orientation="string"` on parts whose semantics depend on this input; stable semantic state.
- `data-disabled="true | false"` on parts whose semantics depend on this input; stable semantic state.
- `data-readonly="true | false"` on parts whose semantics depend on this input; stable semantic state.

CSS variables:

- `--uifn-border-width-strong` (shared)
- `--uifn-color-accent-subtle` (shared)
- `--uifn-color-accent-text` (shared)
- `--uifn-color-surface-raised` (shared)
- `--uifn-color-text-disabled` (shared)
- `--uifn-component-accent` (shared)
- `--uifn-component-accent-contrast` (shared)
- `--uifn-component-bg` (shared)
- `--uifn-component-bg-muted` (shared)
- `--uifn-component-border` (shared)
- `--uifn-component-border-strong` (shared)
- `--uifn-component-border-width` (shared)
- `--uifn-component-danger` (shared)
- `--uifn-component-fg` (shared)
- `--uifn-component-fg-muted` (shared)
- `--uifn-component-panel-radius` (shared)
- `--uifn-component-radius-lg` (shared)
- `--uifn-component-radius-md` (shared)
- `--uifn-component-radius-sm` (shared)
- `--uifn-component-shadow` (shared)
- `--uifn-control-block-size` (shared)
- `--uifn-control-gap` (shared)
- `--uifn-control-gap-lg` (shared)
- `--uifn-control-gap-md` (shared)
- `--uifn-control-gap-sm` (shared)
- `--uifn-control-padding-block` (shared)
- `--uifn-control-padding-inline` (shared)
- `--uifn-control-size-lg` (shared)
- `--uifn-control-size-md` (shared)
- `--uifn-control-size-sm` (shared)
- `--uifn-elevation-shadow-sm` (shared)
- `--uifn-icon-size-md` (shared)
- `--uifn-motion-duration-fast` (shared)
- `--uifn-motion-easing-standard` (shared)
- `--uifn-selection-box` (shared)
- `--uifn-selection-font-size-override` (shared)
- `--uifn-selection-gap` (shared)
- `--uifn-selection-gap-override` (shared)
- `--uifn-selection-inset` (shared)
- `--uifn-selection-padding-block` (shared)
- `--uifn-selection-padding-block-override` (shared)
- `--uifn-selection-padding-inline` (shared)
- `--uifn-selection-padding-inline-override` (shared)
- `--uifn-selection-raised-bg` (shared)
- `--uifn-selection-raised-shadow` (shared)
- `--uifn-selection-selected-bg` (shared)
- `--uifn-selection-selected-fg` (shared)
- `--uifn-selection-size` (shared)
- `--uifn-selection-size-override` (shared)
- `--uifn-selection-transition` (shared)
- `--uifn-shape-control-radius` (shared)
- `--uifn-space-1` (shared)
- `--uifn-space-2` (shared)
- `--uifn-space-3` (shared)
- `--uifn-space-4` (shared)
- `--uifn-space-5` (shared)
- `--uifn-styled-controls-gap` (shared)
- `--uifn-styled-controls-padding-block` (shared)
- `--uifn-styled-controls-padding-inline` (shared)
- `--uifn-styled-controls-size` (shared)
- `--uifn-typography-size-lg` (shared)
- `--uifn-typography-size-md` (shared)
- `--uifn-typography-size-sm` (shared)
- `--uifn-typography-size-xs` (shared)
- `--uifn-typography-weight-medium` (shared)
- `--uifn-typography-weight-semibold` (shared)

## Package install

<a id="package-install"></a>

Published package version: `0.0.1`; canonical catalog version: `stable-1.0`.

| Framework | Public import | Source-install target |
|---|---|---|
| react | `@uifn/components-react/listbox` | `components/uifn/react/listbox.ts` |
| svelte | `@uifn/components-svelte/listbox` | `components/uifn/svelte/listbox/index.ts` |
| solid | `@uifn/components-solid/listbox` | `components/uifn/solid/listbox.ts` |

#### React · package

```tsx
import * as React from 'react';
import { ListboxRoot } from "@uifn/components-react/listbox";

export function ListboxExample() {
  return React.createElement(ListboxRoot, {"items":[{"id":"item-1","value":"item-1","label":"First option","textValue":"First option"},{"id":"item-2","value":"item-2","label":"Second option","textValue":"Second option"},{"id":"item-3","value":"item-3","label":"Unavailable option","textValue":"Unavailable option","disabled":true}]});
}
```

#### React · source

```tsx
import * as React from 'react';
import { ListboxRoot } from "./components/uifn/react/listbox.js";

export function ListboxExample() {
  return React.createElement(ListboxRoot, {"items":[{"id":"item-1","value":"item-1","label":"First option","textValue":"First option"},{"id":"item-2","value":"item-2","label":"Second option","textValue":"Second option"},{"id":"item-3","value":"item-3","label":"Unavailable option","textValue":"Unavailable option","disabled":true}]});
}
```

#### Svelte · package

```svelte
<script lang="ts">
  import { ListboxRoot } from "@uifn/components-svelte/listbox";
</script>

<ListboxRoot items={[{"id":"item-1","value":"item-1","label":"First option","textValue":"First option"},{"id":"item-2","value":"item-2","label":"Second option","textValue":"Second option"},{"id":"item-3","value":"item-3","label":"Unavailable option","textValue":"Unavailable option","disabled":true}]} />
```

#### Svelte · source

```svelte
<script lang="ts">
  import { ListboxRoot } from "./components/uifn/svelte/listbox/index.js";
</script>

<ListboxRoot items={[{"id":"item-1","value":"item-1","label":"First option","textValue":"First option"},{"id":"item-2","value":"item-2","label":"Second option","textValue":"Second option"},{"id":"item-3","value":"item-3","label":"Unavailable option","textValue":"Unavailable option","disabled":true}]} />
```

#### Solid · package

```tsx
import { createComponent } from 'solid-js';
import { ListboxRoot } from "@uifn/components-solid/listbox";

export function ListboxExample() {
  return createComponent(ListboxRoot, {"items":[{"id":"item-1","value":"item-1","label":"First option","textValue":"First option"},{"id":"item-2","value":"item-2","label":"Second option","textValue":"Second option"},{"id":"item-3","value":"item-3","label":"Unavailable option","textValue":"Unavailable option","disabled":true}]});
}
```

#### Solid · source

```tsx
import { createComponent } from 'solid-js';
import { ListboxRoot } from "./components/uifn/solid/listbox.js";

export function ListboxExample() {
  return createComponent(ListboxRoot, {"items":[{"id":"item-1","value":"item-1","label":"First option","textValue":"First option"},{"id":"item-2","value":"item-2","label":"Second option","textValue":"Second option"},{"id":"item-3","value":"item-3","label":"Unavailable option","textValue":"Unavailable option","disabled":true}]});
}
```

## Source install

<a id="source-install"></a>

Use `uifn add listbox --framework <react|svelte|solid>` through `@uifn/registry`. The lockfile records the catalog, generator, template, and output hashes. Source-install files have the same public component contract as package delivery; edit intentionally and let `uifn diff` report local divergence.

## Known constraints

<a id="known-constraints"></a>

Required release channel: `stable-1.0`. Catalog status: `ga-required`. Compatibility certification is still pending external runner/device-lab evidence; this page documents current generated compatibility evidence and is not a complete release certification. Declared exceptions: none.

Explicit limitations:

- Controller state and actions are framework-neutral; focus, layers, portals, positioning, presence, and native form bridges activate through @uifn/dom after mount.
- Apply the selection-collection profile specifically to Listbox; implementation vectors own exact behavior.
