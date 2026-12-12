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
    value = $bindable(),
    open = $bindable(),
    placeholder,
    nullable = true,
    name,
    form,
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

  // A non-nullable Select starts on its first enabled item: rendered from the first pass (also on the server),
  // and written to the binding once mounted.
  const effectiveValue = $derived(value ?? (nullable ? null : sections.flatMap((section) => section.items).find((entry) => !entry.disabled)?.value ?? null));
  $effect.pre(() => {
    if (value == null && effectiveValue != null) value = effectiveValue;
  });
  const selectionItems = $derived(composedSelectionItems(sections));
  const selected = $derived(effectiveValue != null && items.some((entry) => entry.value === effectiveValue));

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
  value={effectiveValue}
  open={open ?? false}
  {placeholder}
  {nullable}
  {name}
  {form}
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
    <Select.Content {...recipe} aria-label={label ? undefined : ariaLabel}>
      {#each sections as section (section.group ?? null)}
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
  {#if name !== undefined}
    <!-- Submits the chosen value with the form; a single Select uses one input whatever its value. -->
    <Select.HiddenInput {...recipe} value="value" />
  {/if}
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
