# @uifn/svelte

Catalog-complete, permanently headless Svelte 5 compounds for uifn. The package exposes all 69 primitives and all 466 catalog anatomy parts as concrete typed Svelte components.

This package never ships visual CSS, tokens, themes, or component styling. Use
it to build a design system; use `@uifn/components-svelte` plus
`@uifn/components/styles.css` for the maintained styled compounds.

The components are adapters over `@uifn/core` controllers and static contracts. Browser behavior—focus, layers, portals, positioning, gestures, native form reset, and presence—remains owned by `@uifn/dom`. Components do not contain a second framework-local state machine.

## Install

```bash
npm install @uifn/svelte @uifn/core @uifn/dom @uifn/adapter-kit svelte
```

Svelte `>=5.20 <6` and Node `20` through `24` are supported.

## Compound API

Import the complete package or a tree-shakeable primitive subpath:

```svelte
<script lang="ts">
  import { Accordion } from '@uifn/svelte/accordion';

  let value = $state<string | string[]>([]);
</script>

<Accordion.Root type="multiple" bind:value>
  <Accordion.Item value="billing">
    <Accordion.Header value="billing">
      <Accordion.Trigger value="billing">Billing</Accordion.Trigger>
    </Accordion.Header>
    <Accordion.Content value="billing">Billing details</Accordion.Content>
  </Accordion.Item>
</Accordion.Root>
```

Every catalog part is also a named export, such as `AccordionRoot` and `AccordionTrigger`. Parts whose anatomy cardinality is `many` require a typed `value` that identifies the corresponding core part.

## Svelte 5 contracts

- Root inputs are reactive and update the existing controller through `controller.update`; prop changes do not recreate the behavior service.
- Controlled values are bindable where the catalog defines them: `bind:value`, `bind:open`, `bind:checked`, and the corresponding primitive-specific bindings.
- Every component supports `bind:ref`, a `children` snippet, and a typed `render` snippet.
- A render snippet receives merged props, the Svelte action and its parameters, the current state/actions/status, and the bridge. Apply the supplied action when replacing the default element.
- User event callbacks run before internal behavior. `event.preventDefault()` cancels cancelable internal behavior while protected accessibility invariants remain intact.
- Components use `$props.id()` plus the injected environment to keep IDs stable across SSR and hydration.
- A `SveltePrimitiveBridge` wires only the `@uifn/dom` bindings its definition lists in `domBindings`, so an app bundles only the bindings of the primitives it imports. A hand-built `SveltePrimitiveDefinition` must list them too. To keep the bundle to one primitive, list the `@uifn/dom` adapter installers with that primitive's parts, as generated definitions do (for example `createUIFnRovingFocusAdapterBinding({ stateKey: 'focusedItem', parts: ['trigger'] })` for Tabs). For convenience, `@uifn/svelte/dom-bindings` exports installers (`overlayDomBinding`, `rovingFocusDomBinding` and so on) and `svelteDomBindingsFor({ name, family })`, which look the definition's parts up by its catalog `name`; importing that subpath bundles every primitive's bindings. A hand-built Menubar definition also sets `commitFocus: svelteMenubarCommitFocus` from that subpath, so focus moves after Svelte commits the new active item.

## Styling

Every rendered part carries `data-scope` (the primitive, such as `tabs`) and `data-part` (the part, such as `trigger`), and its state as `data-state` and flags such as `data-disabled` that are present only while true. Select on those from any CSS. The [theming guide](https://github.com/21nCo/superfunctions/blob/dev/uifn/docs/content/docs/theming.md#style-headless-parts) has examples, and the [styling hooks reference](https://github.com/21nCo/superfunctions/blob/dev/uifn/docs/reference/styling-hooks.md) lists every part.

## SSR and packaging

The npm package exports only `dist` entries. JavaScript helpers and declarations are compiled, component sources are preprocessed by the standard Svelte library packager, and no repository TypeScript path is an npm entrypoint.

SSR renders deterministic semantic HTML. Hydration activates the live controller and DOM services once, preserves server IDs, and synchronously tears down controller subscriptions, actions, portals, and DOM leases on unmount.

## Native select

`Select.Native` renders Select as the platform's own `<select>`, which phones show as the system picker:

```svelte
<Select.Root {items} bind:value name="duration">
  <Select.Label>Duration</Select.Label>
  <Select.Native />
</Select.Root>
```

Render it in place of `Select.Trigger` and `Select.Content`; Select never switches to it on its own, so an app that wants the native picker on touch devices decides that itself. It shares Select's items, value, `multiple`, `name`, `form`, `required`, `disabled` and invalid state. `Select.Label` names it and points at it with `for` once it mounts, so tapping the label opens the picker. On a form reset, the element first returns to the selection it first showed, then, on the next task, shows Select's own reset result: the same reset `Select.Root` applies with a custom trigger, reported through `onValueChange` for a bound select, which shows whatever value the app keeps. Without children it renders one `<option>` per item and an `<optgroup>` per group; a single select leads with an empty option while nothing is chosen or while the value can be cleared (`nullable`). The element takes part in the form itself, so do not render `Select.HiddenInput` beside it. Typeahead, clear, item indicators and custom item rendering do not apply in native mode.

To render the options yourself, pass `<option>` children whose `value` is each item's serialized value. Select puts them on the current selection once mounted, including options added later. Server-rendered HTML carries the selection for the options Select renders itself; Select puts your own options on the selection only once mounted, so mark the selected `<option>` yourself when the page must show it before hydration.

## ARIA id references

Parts reference other parts of the same primitive by id: `aria-labelledby`, `aria-describedby`, `aria-errormessage` and `aria-controls`. After mount, a generated reference is set only while an element with that id is rendered. A `Dialog.Content` without a `Dialog.Description` has no `aria-describedby`, and a `SegmentGroup.Root` without a `SegmentGroup.Label` has no `aria-labelledby`. When the referenced part mounts later, the reference comes back, and it goes away again when the part unmounts. A part rendered through a portal into a container the app has not attached yet counts as rendered: references to it, and between parts inside that container, are kept while it is detached and after it is attached.

An app's own value is kept when the part accepts it. A non-blank `aria-label` without `aria-labelledby` also removes the generated `aria-labelledby`, unless the part requires that reference (for example `Accordion.Content`). A part that protects an attribute keeps its own reference, which is then pruned like any other generated reference. Ids the app passes through `descriptionId` or `errorId` are the app's to render and are never removed from `aria-describedby` or `aria-errormessage`. These rules apply during SSR too.

`Switch.Control` is named by the rendered `Switch.Label`, with no ids to write. An `aria-label` or `aria-labelledby` on the control wins, also when you write it on the element through `bind:ref`; when you remove it, the label names the control again. A `Switch.Label` you render through a snippet, for example as a native `<label>`, gets `for` with the control's id unless you write your own; the default `<span>` has none.

SSR output keeps the generated references, because the server cannot know whether a later child renders that part. Hydration removes the ones whose target is missing. For a snippet-rendered `Switch.Control`, the action applies the generated reference after mount. Pass an explicit `aria-label` or `aria-labelledby` to give that control a name in the server output.

## Field controls

An `Input.Root` or `Textarea.Root` rendered inside `Field.Root` becomes the field's control, with no ids written by the app:

```svelte
<Field.Root invalid>
  <Field.Label>Name</Field.Label>
  <Input.Root />
  <Field.Error>Enter a name.</Field.Error>
</Field.Root>
```

- The input takes the field's control id, so `Field.Label` names it.
- The field's `disabled`, `readOnly`, `required` and `invalid` state reaches it (a flag set on either the field or the input is set; the native `readonly` spelling counts as `readOnly`), and so does the field's `name` unless the input has its own.
- Its `aria-describedby` names the `Field.Description` when it is rendered and, while the field is invalid, the rendered `Field.Error`; its `aria-errormessage` names that error while the field is invalid.
- An explicit `id` on the input is kept, and the label's `for` follows it. During SSR the label still names the generated id; it follows the input's own id after hydration.
- `Field.Control` stays available for custom controls. A field has one control: the first one rendered (a `Field.Control` or an input) is it, and when it unmounts the next one takes over, so swapping an `Input.Root` for a `Textarea.Root` or remounting it keeps the label working. A control that still shares the field once rendering settles is reported through the environment's `warn` with the code `UIFN_FIELD_CONTROL_DUPLICATE`, and on the console when the field's environment `mode` is `development`. A `Field.Control` that is not the field's control renders without the control id and references. An `Input.Root` whose `type` is `hidden` (in any letter case) is not a field control; one that changes to `hidden` hands the field on, and one that stops being hidden joins the end of the line. A control leaving with an outro transition stays the field's control until the transition ends.

### Text typed before the scripts load

Text a person types in a server-rendered `Input.Root` or `Textarea.Root` before the page's scripts load stays in the field and is sent with the form. The app is told once, through `bind:value` or `oninput`:

```svelte
<script>
  let name = $state('');
</script>

<Input.Root name="name" bind:value={name} />
```

### Clearing and form reset

Text the app gives an `Input.Root` or `Textarea.Root` is the app's. Text a person types while the app gives no value (`undefined` or `null`) stays the field's own, also when the app takes it with `bind:value` or `oninput`.

- When the app takes a text away (`undefined`, `null` or `''`), the field is empty, also with a `defaultValue`.
- A form reset puts the field's own text back to the `defaultValue`, or empties the field, and later updates leave it so. The app is not told: a variable that took the text still holds it.
- A form reset does not change text that is the app's. A Textarea shows its `defaultValue` (or nothing) until its next update, which shows the app's text again; an Input keeps showing the app's text.
- What the app does in the form's `onreset` wins: a text it stores there is shown, and a text it takes away leaves the field empty, even with a `defaultValue`. Storing the text the app already holds changes nothing, so the rule above applies: a Textarea shows that text on its next update.

So clear or restore a bound text in `onreset`:

```svelte
<form onreset={() => { note = ''; }}>
  <Textarea.Root name="note" bind:value={note} />
  <button type="reset">Start over</button>
</form>
```

## Forms and portals

Render the catalog's `HiddenInput` parts for form primitives. Checkbox and radio families use native checked controls; other value families serialize through hidden inputs. Form reset is delegated to the shared DOM platform.

Portal parts render in place during SSR and move through `@uifn/dom` after mount. Pass `container` to target an element, shadow root, selector, or target function. Menu, Popover, Tooltip, Select and the other popups without a Portal part take it on `Positioner`, or on `Content` when there is no Positioner.

A default for every portaled part comes from the Root's `environment`, through the `portalContainer` capability:

```svelte
<script lang="ts">
  import { Popover } from '@uifn/svelte';
  import { UIFN_PORTAL_CONTAINER_CAPABILITY } from '@uifn/dom';

  const environment = { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: '#app-overlays' } };
</script>

<Popover.Root {environment}>…</Popover.Root>
```

The part's own `container` comes first, then this default, then `document.body`. A selector that matches nothing falls back to the next step and, when the environment's `mode` is `development` or `test`, reports `UIFN_PORTAL_CONTAINER_NOT_FOUND` to its `warn`. Content mounted this way inherits the container's CSS variables and scoped styles.

When the container is a shadow root and the popups use the styled components, that shadow root needs the UIfn stylesheet inside it, as a `<style>`, a `<link>` or an adopted stylesheet, because styles of the page do not reach into it. When the environment's `mode` is `development`, a shadow root without it is reported once to the environment's `warn` as `UIFN_PORTAL_STYLESHEET_MISSING`. With Vite, for example:

```svelte
<script lang="ts">
  import { Popover } from '@uifn/components-svelte';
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
</script>

<Popover.Root>
  <Popover.Trigger>Open</Popover.Trigger>
  <Popover.Positioner container={overlays}><Popover.Content aria-label="Details">…</Popover.Content></Popover.Positioner>
</Popover.Root>
```

## Workbench

The Svelte Workbench app is `@uifn/example-svelte-workbench` under `uifn/examples/svelte-workbench`.

```bash
npm --workspace @uifn/examples run dev:svelte
npm run verify:uifn-browser -- --framework svelte
```

## Verification

Run these from the repository root. On a fresh checkout, first install dependencies, build the packages this adapter depends on, and install the Playwright browsers:

```bash
npm ci
npx turbo run build --filter=@uifn/svelte^...
npm --workspace @uifn/dom exec -- playwright install chromium firefox webkit
npx playwright install chromium firefox webkit
```

The two installs serve different Playwright versions. `@uifn/dom` pins its own `@playwright/test`, and the first install fetches that version's browsers for `test:browser` and for the browser stage of `verify:uifn-stable`. The second install fetches the browsers for the repository root's `playwright`, which `verify:uifn-phase-12` uses to hydrate the Svelte consumer.

Then run:

```bash
npm --workspace @uifn/svelte run typecheck
npm --workspace @uifn/svelte run test
npm --workspace @uifn/svelte run build
npm --workspace @uifn/dom run test:browser -- --project=chromium --project=firefox --project=webkit browser/adapters
npm run verify:uifn-phase-12
npm run verify:uifn-stable
```

- `typecheck` runs `svelte-check` over the package.
- `test` runs the Vitest suites in `tests/` under jsdom, not a real browser. They render all 69 catalog compound roots, drive core behavior through compound parts and `bind:value`, update controller inputs without recreating the live service, and check DOM-owned portals, native form participation, and Menubar focus movement and restoration. They also mount, operate, and clean up every catalog public tree, and cover part-action reconciliation and hook cleanup.
- `build` packages `lib/` into `dist/` with `svelte-package`.
- `test:browser … browser/adapters` builds the adapters, then mounts the built package's Svelte fixtures in Chromium, Firefox, and WebKit. At present that covers Tabs selection under arrow-key, Home, and End navigation with wraparound, focus that follows the selection, pointer selection, and a clean unmount. The `uifn browser tests` CI workflow runs the full `@uifn/dom` browser suite in these three engines on every pull request to `dev`, `next`, or `main` that changes `uifn/**`, and on every push to `dev`.
- `verify:uifn-phase-12` runs `typecheck`, `test`, and `build`, then the generated-inventory and negative mutation-code contract (`scripts/verify-uifn-phase-12-contract.mjs`). It also builds an Accordion consumer from source and from the packed tarballs, renders it on the server, and hydrates it in Chromium, Firefox, and WebKit with matching IDs and no console diagnostics (`scripts/verify-uifn-svelte-consumer.mjs`). Finally it checks the packed contents (`scripts/verify-uifn-pack.mjs`).
- `verify:uifn-stable` runs the Svelte `typecheck`, `test` (and reports its test count), and `build`, along with the other stable packages and the `@uifn/dom` browser suite. It prints one JSON report and exits non-zero if any check fails.
