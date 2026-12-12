<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { ComposedItem, ComposedRecipeProps } from './items.js';

  export interface ComposedSelectProps<TItem extends ComposedItem = ComposedItem> extends ComposedRecipeProps {
    items: readonly TItem[];
    /** The chosen item's value, or null. Bindable. */
    value?: string | null;
    /** Whether the list is open. Bindable. */
    open?: boolean;
    /** Shown in the trigger while nothing is chosen. */
    placeholder?: string;
    /** Visible label; without one, pass `aria-label`. */
    label?: string;
    'aria-label'?: string;
    disabled?: boolean;
    required?: boolean;
    /** Whether the value may be empty (default true). With `false`, the first enabled item is chosen when none is. */
    nullable?: boolean;
    name?: string;
    form?: string;
    class?: string;
    onValueChange?: (value: string | null) => void;
    onOpenChange?: (open: boolean) => void;
    /** Renders an item's content in place of its icon and label; the selected indicator stays. */
    item?: Snippet<[TItem]>;
    [key: string]: unknown;
  }
</script>

<script lang="ts" generics="TItem extends ComposedItem = ComposedItem">
  import { Select } from '../generated/select/index.js';
  import { composedSections, composedSelectionItems, singleComposedValue } from './items.js';

  let {
    items,
    value = $bindable(null),
    open = $bindable(false),
    placeholder,
    nullable = true,
    label,
    'aria-label': ariaLabel,
    size,
    variant,
    density,
    class: className,
    onValueChange,
    onOpenChange,
    item: itemSnippet,
    ...rest
  }: ComposedSelectProps<TItem> = $props();

  const recipe = $derived({ size, variant, density });
  const sections = $derived(composedSections(items));
  const selectionItems = $derived(composedSelectionItems(sections));
  const selected = $derived(value != null && items.some((entry) => entry.value === value));

  function handleValueChange(next: unknown): void {
    value = singleComposedValue(next);
    onValueChange?.(value);
  }

  function handleOpenChange(next: boolean): void {
    open = next;
    onOpenChange?.(next);
  }
</script>

<Select.Root
  {...rest}
  {...recipe}
  class={className}
  items={selectionItems}
  value={value ?? null}
  {open}
  {placeholder}
  {nullable}
  onValueChange={handleValueChange}
  onOpenChange={handleOpenChange}
>
  {#if label}
    <Select.Label {...recipe}>{label}</Select.Label>
  {/if}
  <Select.Control {...recipe}>
    <Select.Trigger {...recipe} aria-label={ariaLabel}>
      {#if selected}
        <Select.ValueText {...recipe} />
      {:else}
        <Select.ValueText {...recipe}>{placeholder ?? ''}</Select.ValueText>
      {/if}
    </Select.Trigger>
  </Select.Control>
  <Select.Positioner {...recipe}>
    <Select.Content {...recipe}>
      {#each sections as section, sectionIndex (section.group ?? `ungrouped-${sectionIndex}`)}
        {#if section.group === undefined}
          {@render options(section.items)}
        {:else}
          <Select.Group {...recipe} value={section.group} aria-label={section.group}>
            <Select.GroupLabel {...recipe} value={section.group} aria-hidden="true">{section.group}</Select.GroupLabel>
            {@render options(section.items)}
          </Select.Group>
        {/if}
      {/each}
    </Select.Content>
  </Select.Positioner>
</Select.Root>

{#snippet options(sectionItems: readonly TItem[])}
  {#each sectionItems as entry (entry.value)}
    <Select.Item {...recipe} value={entry.value}>
      {#if itemSnippet}
        {@render itemSnippet(entry)}
      {:else}
        {@render entry.icon?.()}
        <Select.ItemText {...recipe} value={entry.value}>{entry.label}</Select.ItemText>
      {/if}
      <Select.ItemIndicator {...recipe} value={entry.value} />
    </Select.Item>
  {/each}
{/snippet}
