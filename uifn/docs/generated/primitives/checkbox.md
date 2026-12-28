# Checkbox

Canonical primitive: `checkbox`.

## Overview

<a id="overview"></a>

Checkbox is the stable styled selection-collection primitive. Behavior is owned by `@uifn/core`; framework packages adapt that behavior and the styled packages add public parts and tokens. Implementation kind: `interactive-controller`.

## Anatomy

<a id="anatomy"></a>

| Part | Public export | Native basis | Cardinality | Required value | React props | Svelte props | Solid props |
|---|---|---|---|---|---|---|---|
| `root` | `CheckboxRoot` | `label` | one | — | `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `control` | `CheckboxControl` | `button` | one | — | `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `indicator` | `CheckboxIndicator` | `span` | one | — | `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `label` | `CheckboxLabel` | `span` | one | — | `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |
| `hiddenInput` | `CheckboxHiddenInput` | `input` | one | — | `native element props`, `className?: string`, `children?: ReactNode`, `asChild?: boolean`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` | `native element props`, `class?: string`, `children snippet`, `render snippet`, `forceMount?: boolean`, `container?: HTMLElement | null`, `bind:ref` | `native element props`, `class?: string`, `children?: JSX.Element`, `render?`, `forceMount?: boolean`, `container?: HTMLElement | null`, `ref` |

## State, actions, and parts

<a id="state-actions-parts"></a>

Controller and context ownership:

- Core: `@uifn/core/checkbox: createCheckboxController(props, environment?)`
- State: `CheckboxState`
- Actions: `CheckboxActions`
- Parts: `CheckboxController["parts"]`
- DOM owner: @uifn/dom owns root-scope-modality-tabbability, form-bridges-live-regions
- react context: `CheckboxProvider and useCheckbox(inputs); adapter context remains private`
- svelte context: `CheckboxProvider; adapter context remains private to compound descendants`
- solid context: `CheckboxProvider; adapter context remains private to compound descendants`

States:

- `unchecked` (semantic)
- `checked` (semantic)
- `indeterminate` (semantic)

Complete transition signatures:

- `{ type: "TOGGLE"; key?: string; inputModality?: "keyboard" | "pointer" | "touch" | "virtual" }` — Checkbox semantic transition event TOGGLE. Source: controller-or-native-contract.
- `{ type: "SET_CHECKED"; checked: boolean | "indeterminate" }` — Checkbox semantic transition event SET_CHECKED. Source: controller-or-native-contract.
- `{ type: "FORM_RESET"; form?: string }` — Checkbox semantic transition event FORM_RESET. Source: controller-or-native-contract.

Controlled callbacks:

- `onCheckedChange(value: boolean|string) => void` — Called after Checkbox requests a checked change. Controlled consumers must commit the value back through checked.

Root inputs and defaults:

| Input | Type | Required | Reactive | Default | Description |
|---|---|---:|---:|---|---|
| `checked` | `boolean|string` | no | yes | `undefined (no public prop override)` | Optional reactive checked input from the canonical Checkbox contract. |
| `defaultChecked` | `boolean|string` | no | yes | `undefined → false` | Optional reactive defaultChecked input from the canonical Checkbox contract. |
| `name` | `string` | no | yes | `undefined (no public prop override)` | Optional reactive name input from the canonical Checkbox contract. |
| `value` | `string` | no | yes | `undefined (uncontrolled)` | Optional reactive value input from the canonical Checkbox contract. |
| `disabled` | `boolean` | no | yes | `undefined → false` | Optional reactive disabled input from the canonical Checkbox contract. |
| `readOnly` | `boolean` | no | yes | `undefined → false` | Optional reactive readOnly input from the canonical Checkbox contract. |
| `required` | `boolean` | no | yes | `undefined → false` | Optional reactive required input from the canonical Checkbox contract. |

## Controlled and uncontrolled

<a id="controlled-uncontrolled"></a>

Control mode: `single`. Controlled inputs: `checked`. Uncontrolled defaults: `defaultChecked`. Change events: `CHECKED_CHANGE`. Do not switch mode after mount.

## Accessibility

<a id="accessibility"></a>

Profile: `selection-collection`. Native semantic basis: Use the declared listbox, combobox, radio, checkbox, switch, tag, or tree selection model.

Accessible name required: yes; accepted sources: label-element, aria-label, aria-labelledby. WCAG mapping: 1.3.1, 2.1.1, 2.1.2, 2.4.3, 2.4.7, 3.3.1, 3.3.2, 4.1.2, 4.1.3. Normative basis: native-html, wai-aria-apg-listbox, wai-aria-apg-combobox, wai-aria-apg-radio. Final manual accessibility review remains outstanding. Automated and current manual evidence does not include JAWS, which remains explicitly user-deferred.

## Keyboard, pointer, and touch

<a id="keyboard-pointer-touch"></a>

Keyboard model: `selection-specific`; keys: `Tab`, `Shift+Tab`, `ArrowDown`, `ArrowUp`, `ArrowLeft`, `ArrowRight`, `Home`, `End`, `PageUp`, `PageDown`, `Enter`, `Space`, `Escape`, `typeahead`. Pointer/touch obligations: select-item, toggle-item, touch-scroll-arbitration. Focus obligations: active-item, selected-item, dynamic-collection-focus-repair.

## Forms

<a id="forms"></a>

Participation: `controller-bridge`; value shape: `scalar`; reset: `controller-and-native-form`; validation: `native-proxy-and-controller`.

## Direction and locale

<a id="direction-locale"></a>

RTL contract: Declare logical versus physical direction behavior and mirror only directional semantics. Direction is supplied through DOM `dir`; locale-sensitive labels and formatting stay application-owned unless a primitive input says otherwise.

## SSR and hydration

<a id="ssr-hydration"></a>

The controller is deterministic and DOM access is adapter-owned. Render the same controlled/default inputs on server and first client render. Portal, presence, root-scope, modality, and tabbability services (root-scope-modality-tabbability, form-bridges-live-regions) activate only after the DOM is available.

## Composition and styling

<a id="composition-styling"></a>

Use the compound root `Checkbox` or named parts shown above. Import `@uifn/components/styles.css` once, then override tokens or low-specificity part selectors in a later CSS layer.

Stable data attributes:

- `data-uifn-component="checkbox"` on all styled parts; stable.
- `data-uifn-part="root | control | indicator | label | hiddenInput"` on all styled parts; stable.
- `data-state="unchecked | checked | indeterminate"` on stateful parts; stable semantic state.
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
- `--uifn-motion-duration-fast` (shared)
- `--uifn-motion-easing-standard` (shared)
- `--uifn-radius-full` (shared)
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

## Package install

<a id="package-install"></a>

Published package version: `0.0.1`; canonical catalog version: `stable-1.0`.

| Framework | Public import | Source-install target |
|---|---|---|
| react | `@uifn/components-react/checkbox` | `components/uifn/react/checkbox.ts` |
| svelte | `@uifn/components-svelte/checkbox` | `components/uifn/svelte/checkbox/CheckboxControl.svelte` |
| solid | `@uifn/components-solid/checkbox` | `components/uifn/solid/checkbox.ts` |

#### React · package

```tsx
import * as React from 'react';
import { CheckboxRoot } from "@uifn/components-react/checkbox";

export function CheckboxExample() {
  return React.createElement(CheckboxRoot, {});
}
```

#### React · source

```tsx
import * as React from 'react';
import { CheckboxRoot } from "./components/uifn/react/checkbox.js";

export function CheckboxExample() {
  return React.createElement(CheckboxRoot, {});
}
```

#### Svelte · package

```svelte
<script lang="ts">
  import { CheckboxRoot } from "@uifn/components-svelte/checkbox";
</script>

<CheckboxRoot  />
```

#### Svelte · source

```svelte
<script lang="ts">
  import { CheckboxRoot } from "./components/uifn/svelte/checkbox/index.js";
</script>

<CheckboxRoot  />
```

#### Solid · package

```tsx
import { createComponent } from 'solid-js';
import { CheckboxRoot } from "@uifn/components-solid/checkbox";

export function CheckboxExample() {
  return createComponent(CheckboxRoot, {});
}
```

#### Solid · source

```tsx
import { createComponent } from 'solid-js';
import { CheckboxRoot } from "./components/uifn/solid/checkbox.js";

export function CheckboxExample() {
  return createComponent(CheckboxRoot, {});
}
```

## Source install

<a id="source-install"></a>

Use `uifn add checkbox --framework <react|svelte|solid>` through `@uifn/registry`. The lockfile records the catalog, generator, template, and output hashes. Source-install files have the same public component contract as package delivery; edit intentionally and let `uifn diff` report local divergence.

## Known constraints

<a id="known-constraints"></a>

Required release channel: `stable-1.0`. Catalog status: `ga-required`. Compatibility certification is still pending external runner/device-lab evidence; this page documents current generated compatibility evidence and is not a complete release certification. Declared exceptions: none.

Explicit limitations:

- Controller state and actions are framework-neutral; focus, layers, portals, positioning, presence, and native form bridges activate through @uifn/dom after mount.
- Apply the selection-collection profile specifically to Checkbox; implementation vectors own exact behavior.
