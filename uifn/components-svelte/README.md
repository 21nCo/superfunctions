# @uifn/components-svelte

Framework-isolated Svelte styled compounds for the complete uifn catalog. Every styled part delegates behavior and accessibility semantics to `@uifn/svelte`.

The package precomposes each primitive as an open compound (`Root`, `Trigger`,
`Content`, and the rest of its documented anatomy) without hiding or forking
headless behavior. Import `@uifn/components/styles.css` once to apply the public
visual defaults.

```svelte
<script>
  import { Button } from '@uifn/components-svelte/button';
  import '@uifn/components/styles.css';
</script>

<Button.Root class="my-button"><Button.Label>Save</Button.Label></Button.Root>
```

Use the package root for the full catalog or a primitive subpath for the narrowest entry. Styling stays open through `class`, CSS variables, anatomy attributes, and headless state attributes.

## Composed components

`@uifn/components-svelte/composed` assembles the styled parts for the common cases into one tag. Each one takes its data as props and forwards `size`, `variant` and `density` to every part it renders. Select, Combobox and Menu take an `item` snippet, and Tabs `tab` and `panel` snippets, for custom rendering. For anything else, use the compound parts.

```svelte
<script>
  import { Dialog, Menu, Select } from '@uifn/components-svelte/composed';

  const roles = [
    { value: 'viewer', label: 'Viewer', group: 'Read' },
    { value: 'editor', label: 'Editor', group: 'Write' },
    { value: 'owner', label: 'Owner', group: 'Write', disabled: true },
  ];
  let role = $state(null);
  let editing = $state(false);
</script>

<Select items={roles} bind:value={role} label="Role" placeholder="Choose a role" />
<Menu items={[{ value: 'rename', label: 'Rename', shortcut: 'F2' }]} trigger="Actions" onSelect={(value) => console.log(value)} />
<Dialog title="Edit profile" trigger="Edit" bind:open={editing}>…</Dialog>
```

| Component | Main props |
| --- | --- |
| `Select` | `items`, bindable `value` and `open`, `label` or `aria-label`, `placeholder`, `name` and `form`, `item` snippet |
| `Combobox` | `items`, bindable `value`, `inputValue` and `open`, `filter`, `emptyText`, `name` and `form`, `item` snippet |
| `Menu` | `items` (with `icon`, `shortcut`, `href` and `tone`), `trigger` or `triggerControl` snippet, `placement`, `container`, `onSelect(value, item)`, bindable `open`, `item` snippet |
| `Dialog` | `title`, `description`, bindable `open`, `trigger` and `triggerLabel` or `triggerControl` snippet, `container`, `closeLabel`, `footer` snippet, body as children |
| `Tabs` | `tabs` (with `content` snippets), bindable `value`, `aria-label`, `tab` and `panel` snippets |
| `Tooltip` | `content`, trigger as children or `trigger` snippet, bindable `open`, `aria-label`, `aria-describedby`, `arrow`, `container` |
| `TooltipLayer` | `openDelay`, `skipDelay`, `side`, `container` |
| `Checkbox` | `label` or children, bindable `checked`, `name`, `value` and `form`, `required`, `disabled` |
| `RadioGroup` | `items`, bindable `value`, `label` or `aria-label`, `name` and `form`, `required`, `disabled`, `item` snippet |
| `Switch` | `label` or children, bindable `checked`, `name`, `value` and `form`, `required`, `readOnly`, `disabled` |
| `SegmentGroup` | `items`, bindable `value`, `nullable`, `label` and `hideLabel` or `aria-label`, `iconOnly`, `name` and `form`, `required`, `readOnly`, `disabled`, `item` snippet |
| `FileUpload` | `label` or children, bindable `files`, `accept`, `multiple`, `maxFiles`, `maxSize`, `onReject`, `name` and `form`, `required`, `disabled` |

Items take `value`, `label`, `disabled`, `group` and an optional `icon` snippet. Items that share a `group` render together, in the order the group first appears; Select and Menu label each group, and Combobox, which has no group part, keeps the order without headings.

Without app-set text, a Combobox input shows the chosen item's label, including a value the app sets.

```svelte
<Checkbox label="I accept the terms" name="terms" bind:checked={accepted} />
<RadioGroup label="Region" items={regions} name="region" bind:value={region} />
<FileUpload label="Choose files" accept=".pdf" multiple name="proof" bind:files />
```

`FileUpload` is the button only. Show the chosen files from `files`; each one's `native` is the browser's `File`.

A menu item with `href` is a real link, and `tone: 'danger'` marks an item that destroys something. `placement` is `bottom-start` (the default), `bottom-end`, `top-start` or `top-end`. To open a Menu or Dialog with your own button or link, spread the props of the `triggerControl` snippet on it:

```svelte
<Menu items={[{ value: 'docs', label: 'Guide', href: '/guide' }, { value: 'delete', label: 'Delete', tone: 'danger' }]} placement="bottom-end">
  {#snippet triggerControl(props)}<Button.Root variant="outline" {...props}>Actions</Button.Root>{/snippet}
</Menu>
```

`TooltipLayer` gives one shared tooltip to a whole page. Mount it once and put the text on any element outside a shadow root. `data-uifn-tip-keys` adds a shortcut and `data-uifn-tip-side` changes the side:

```svelte
<TooltipLayer />
<button type="button" data-uifn-tip="Save this page" data-uifn-tip-keys="⌘S">Save</button>
```

Tooltip children become the content of a button that Tooltip makes. To put a tooltip around your own link or button, use the `trigger` snippet and spread its props on the control. It works on elements and on components that pass attributes and events through, such as `Button.Root`:

```svelte
<Tooltip content="Opens the guide">
  {#snippet trigger(props)}<a href="/guide" {...props}>Guide</a>{/snippet}
</Tooltip>
```

The props include `onpointerenter`, `onpointerleave`, `onfocus`, `onblur` and `onkeydown`. A handler of your own for one of these has to call the one in the props too.

When the control already has a help text, give its id to the tooltip and not to the control. The props then name the help text always, and the tooltip as well while it is open:

```svelte
<Tooltip content="Saves your changes" aria-describedby="save-help">
  {#snippet trigger(props)}<button type="button" {...props}>Save</button>{/snippet}
</Tooltip>
<p id="save-help">You can undo this for 30 days.</p>
```

Known gaps, shared with the compound parts:

- A form reset does not update a bound Combobox `inputValue`.
- `required` is not checked by native form validation, because the value is submitted through a hidden input; validate the bound value before submitting.
- The native inputs of Checkbox, RadioGroup and FileUpload are not shown. When a `required` one is empty, the browser stops the form without a visible message; show your own.
