<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { ComposedItem, ComposedRecipeProps } from './items.js';

  export interface ComposedRadioGroupProps<TItem extends ComposedItem = ComposedItem> extends ComposedRecipeProps {
    /** The choices. `group` and `shortcut` are not shown. */
    items: readonly TItem[];
    /** The chosen item's value, or null. Bindable. */
    value?: string | null;
    /** The value chosen at the start, when `value` is not set. */
    defaultValue?: string | null;
    /** Visible label of the group; without one, pass `aria-label`. */
    label?: string;
    'aria-label'?: string;
    disabled?: boolean;
    readOnly?: boolean;
    required?: boolean;
    name?: string;
    form?: string;
    class?: string;
    onValueChange?: (value: string | null) => void;
    /** Renders a choice's text in place of its icon and label. */
    item?: Snippet<[TItem]>;
    [key: string]: unknown;
  }
</script>

<script lang="ts" generics="TItem extends ComposedItem = ComposedItem">
  import { RadioGroup } from '../generated/radio-group/index.js';
  import { composedSelectionItems, singleComposedValue } from './items.js';

  let {
    items,
    value = $bindable(),
    label,
    size,
    variant,
    density,
    class: className,
    onValueChange,
    item: itemSnippet,
    ...rest
  }: ComposedRadioGroupProps<TItem> = $props();

  const recipe = $derived({ size, variant, density });
  const instanceId = $props.id();
  const radioItems = $derived(composedSelectionItems([{ group: undefined, items }]));

  function handleValueChange(next: unknown): void {
    value = singleComposedValue(next);
    onValueChange?.(value);
  }
</script>

<RadioGroup.Root {...rest} {...recipe} class={className} items={radioItems} {value} onValueChange={handleValueChange}>
  {#if label}
    <RadioGroup.Label {...recipe}>{label}</RadioGroup.Label>
  {/if}
  {#each items as entry, index (entry.value)}
    <RadioGroup.Item {...recipe} value={entry.value}>
      <!-- First in the label, so that a click on the text reaches it, also before the scripts load. -->
      <RadioGroup.HiddenInput {...recipe} value={entry.value} />
      <RadioGroup.ItemControl {...recipe} value={entry.value} aria-labelledby={`${instanceId}-${index}`}>
        <RadioGroup.ItemIndicator {...recipe} value={entry.value} />
      </RadioGroup.ItemControl>
      {#if !itemSnippet}{@render entry.icon?.()}{/if}
      <span id={`${instanceId}-${index}`}>
        {#if itemSnippet}{@render itemSnippet(entry)}{:else}{entry.label}{/if}
      </span>
    </RadioGroup.Item>
  {/each}
</RadioGroup.Root>
