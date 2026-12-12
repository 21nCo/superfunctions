<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { ComposedItem, ComposedRecipeProps } from './items.js';

  /** Decides whether an item stays visible for a non-empty query; `textValue` is the item's label. */
  export type ComposedComboboxFilter = (item: { value: string; label: string; textValue: string }, query: string) => boolean;

  export interface ComposedComboboxProps<TItem extends ComposedItem = ComposedItem> extends ComposedRecipeProps {
    items: readonly TItem[];
    /** The chosen item's value, or null. Bindable. */
    value?: string | null;
    /** The text in the input. Bindable. */
    inputValue?: string;
    /** Whether the list is open. Bindable. */
    open?: boolean;
    /** Shown in the empty input. */
    placeholder?: string;
    /** Visible label; without one, pass `aria-label`. */
    label?: string;
    'aria-label'?: string;
    /** Replaces the default locale-aware "contains" match. */
    filter?: ComposedComboboxFilter;
    /** Shown when no item matches the query. */
    emptyText?: string;
    /** Accessible name of the button that opens the list. */
    triggerLabel?: string;
    disabled?: boolean;
    required?: boolean;
    /** Whether the value may be empty (default true). With `false`, the first enabled item is chosen when none is. */
    nullable?: boolean;
    name?: string;
    form?: string;
    class?: string;
    onValueChange?: (value: string | null) => void;
    onInputValueChange?: (value: string) => void;
    onOpenChange?: (open: boolean) => void;
    /** Renders an item's content in place of its icon and label; the selected indicator stays. */
    item?: Snippet<[TItem]>;
    [key: string]: unknown;
  }
</script>

<script lang="ts" generics="TItem extends ComposedItem = ComposedItem">
  import { untrack } from 'svelte';
  import { Combobox } from '../generated/combobox/index.js';
  import { composedSections, composedSelectionItems, singleComposedValue } from './items.js';

  let {
    items,
    value = $bindable(),
    inputValue = $bindable(),
    open = $bindable(),
    placeholder,
    nullable = true,
    name,
    form,
    label,
    'aria-label': ariaLabel,
    filter,
    emptyText = 'No results',
    triggerLabel = 'Show options',
    size,
    variant,
    density,
    class: className,
    onValueChange,
    onInputValueChange,
    onOpenChange,
    item: itemSnippet,
    ...rest
  }: ComposedComboboxProps<TItem> = $props();

  const recipe = $derived({ size, variant, density });
  const sections = $derived(composedSections(items));
  // Once the app or the user sets the text, clearing the binding clears the input rather than keeping the old query.
  let inputControlled = $state(false);
  $effect.pre(() => {
    if (inputValue !== undefined) inputControlled = true;
  });

  // A non-nullable Combobox starts on the first enabled item in the order the list shows: rendered from the first
  // pass (also on the server), and written to the binding once mounted.
  const effectiveValue = $derived(value ?? (nullable ? null : sections.flatMap((section) => section.items).find((entry) => !entry.disabled)?.value ?? null));
  $effect.pre(() => {
    if (value == null && effectiveValue != null) value = effectiveValue;
  });
  const selectionItems = $derived(composedSelectionItems(sections));
  const labelOf = (key: string | null | undefined): string | undefined =>
    key == null ? undefined : items.find((entry) => entry.value === key)?.label;

  // Without app-set text, the field starts on the chosen item's label (also on the server).
  const controlledInput = $derived(inputValue !== undefined || inputControlled
    ? { inputValue: inputValue ?? '' }
    : { defaultInputValue: labelOf(effectiveValue) ?? '' });

  // The field follows the selection while it shows no app text or the text this wrapper last supplied: it takes
  // the chosen item's label when the selection changes without new text in the same update (an initial or app-set
  // value, or the non-nullable default), when that item loads later or is renamed, and is emptied when the selection
  // is cleared or moves to an item that has not loaded. Text the app sets, alongside a value or on its own, and text
  // the user types are kept.
  let seenValue: string | null | undefined;
  let seenInput: string | undefined;
  let supplied: string | undefined;
  $effect.pre(() => {
    const next = effectiveValue;
    const nextLabel = labelOf(next);
    const text = inputValue;
    untrack(() => {
      if (text === seenInput) {
        const following = text === undefined || text === supplied;
        let nextText: string | undefined;
        if (next !== seenValue) nextText = next == null ? (following ? '' : undefined) : nextLabel ?? (following ? '' : undefined);
        else if (following && nextLabel !== undefined) nextText = nextLabel;
        if (nextText !== undefined && nextText !== (text ?? '')) {
          inputValue = nextText;
          supplied = nextText;
        }
      }
      // A label the core committed for a chosen item counts as supplied, so a later rename still follows it.
      if (nextLabel !== undefined && inputValue === nextLabel) supplied = nextLabel;
      seenValue = next;
      seenInput = inputValue;
    });
  });

  function handleValueChange(next: unknown): void {
    value = singleComposedValue(next);
    onValueChange?.(value);
  }

  function handleInputValueChange(next: string): void {
    inputValue = next;
    onInputValueChange?.(next);
  }

  function handleOpenChange(next: boolean): void {
    open = next;
    onOpenChange?.(next);
  }
</script>

<Combobox.Root
  {...rest}
  {...recipe}
  class={className}
  items={selectionItems}
  value={effectiveValue}
  {...controlledInput}
  open={open ?? false}
  {placeholder}
  {nullable}
  {name}
  {form}
  {...(filter ? { filter } : {})}
  onValueChange={handleValueChange}
  onInputValueChange={handleInputValueChange}
  onOpenChange={handleOpenChange}
>
  {#if label}
    <Combobox.Label {...recipe}>{label}</Combobox.Label>
  {/if}
  <Combobox.Control {...recipe}>
    <Combobox.Input {...recipe} aria-label={ariaLabel} />
    <Combobox.Trigger {...recipe} aria-label={triggerLabel} />
  </Combobox.Control>
  <Combobox.Positioner {...recipe}>
    <Combobox.Content {...recipe} aria-label={label ? undefined : ariaLabel}>
      <!-- Combobox has no group part: grouped items keep their group order but get no heading. -->
      {#each sections as section (section.group ?? null)}
        {#each section.items as entry (entry.value)}
          <Combobox.Item {...recipe} value={entry.value}>
            {#if itemSnippet}
              {@render itemSnippet(entry)}
            {:else}
              {@render entry.icon?.()}
              <span>{entry.label}</span>
            {/if}
            <Combobox.ItemIndicator {...recipe} value={entry.value} />
          </Combobox.Item>
        {/each}
      {/each}
      <Combobox.Empty {...recipe}>{emptyText}</Combobox.Empty>
    </Combobox.Content>
  </Combobox.Positioner>
  {#if name !== undefined}
    <Combobox.HiddenInput {...recipe} />
  {/if}
</Combobox.Root>
