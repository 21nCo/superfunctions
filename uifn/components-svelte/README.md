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
| `Menu` | `items` (with `icon` and `shortcut`), `trigger`, `onSelect(value, item)`, bindable `open`, `item` snippet |
| `Dialog` | `title`, `description`, bindable `open`, `trigger` and `triggerLabel`, `closeLabel`, `footer` snippet, body as children |
| `Tabs` | `tabs` (with `content` snippets), bindable `value`, `aria-label`, `tab` and `panel` snippets |
| `Tooltip` | `content`, trigger as children, bindable `open`, `aria-label`, `arrow` |

Items take `value`, `label`, `disabled`, `group` and an optional `icon` snippet. Items that share a `group` render together, in the order the group first appears; Select and Menu label each group, and Combobox, which has no group part, keeps the order without headings.

Without app-set text, a Combobox input shows the chosen item's label, including a value the app sets.

Known gaps, shared with the compound parts:

- Select and Combobox can drop a bound `value` when `items` and `value` change in the same update.
- A form reset does not update a bound Combobox `inputValue`.
- `required` is not checked by native form validation, because the value is submitted through a hidden input; validate the bound value before submitting.
