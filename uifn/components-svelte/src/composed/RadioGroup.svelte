<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import type { ComposedItem, ComposedRecipeProps } from './items.js';

  /** Reads the app's own fields of a choice. `value` and `onValueChange` then use the key. */
  export interface ComposedRadioItemAdapter<TItem extends ComposedItem = ComposedItem> {
    getKey(item: TItem): string | number;
    getTextValue(item: TItem): string;
    /** Without it, the item's `disabled` counts. */
    isDisabled?(item: TItem): boolean;
    /** What the form sends for the choice; without it, the key. */
    serialize?(item: TItem): string;
  }

  export interface ComposedRadioGroupProps<TItem extends ComposedItem = ComposedItem> extends ComposedRecipeProps {
    /** The choices. `group` and `shortcut` are not shown. */
    items: readonly TItem[];
    itemAdapter?: ComposedRadioItemAdapter<TItem>;
    /** The chosen item's value, or null. Bindable. */
    value?: string | null;
    /** The value chosen at the start, when `value` is not set. */
    defaultValue?: string | null;
    /** Whether the group may be empty (default true). With `false`, the first enabled choice is chosen when none is. */
    nullable?: boolean;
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
    /** Called when the circle of a choice gets or loses focus. */
    onfocus?: HTMLAttributes<HTMLElement>['onfocus'];
    onblur?: HTMLAttributes<HTMLElement>['onblur'];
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
    itemAdapter,
    value = $bindable(),
    defaultValue,
    nullable = true,
    label,
    size,
    variant,
    density,
    class: className,
    onValueChange,
    onfocus,
    onblur,
    item: itemSnippet,
    ...rest
  }: ComposedRadioGroupProps<TItem> = $props();

  const recipe = $derived({ size, variant, density });
  const instanceId = $props.id();
  // Each choice as the root reads it. The adapter gets the app's own item, and its key is the choice's value from here on.
  const radioItems = $derived(itemAdapter
    ? items.map((entry) => ({
      value: String(itemAdapter.getKey(entry)),
      label: itemAdapter.getTextValue(entry),
      disabled: itemAdapter.isDisabled?.(entry) ?? entry.disabled ?? false,
      serializedValue: itemAdapter.serialize?.(entry),
    }))
    : composedSelectionItems([{ group: undefined, items }]));

  // Without a value, the group starts on its enabled default choice, and a non-nullable one otherwise on its first
  // enabled choice: rendered from the first pass (also on the server), and written to the binding once mounted.
  // An explicit null keeps a nullable group empty.
  const startValue = $derived.by(() => {
    if (nullable && value === null) return null;
    const enabled = radioItems.filter((entry) => !entry.disabled);
    return (enabled.find((entry) => entry.value === defaultValue) ?? (nullable ? undefined : enabled[0]))?.value ?? null;
  });
  const effectiveValue = $derived(value ?? startValue);
  $effect.pre(() => {
    if (value == null && startValue != null) value = startValue;
  });

  function handleValueChange(next: unknown): void {
    value = singleComposedValue(next);
    onValueChange?.(value);
  }
</script>

<RadioGroup.Root {...rest} {...recipe} class={className} items={radioItems} value={effectiveValue} {defaultValue} {nullable} onValueChange={handleValueChange}>
  {#if label}
    <RadioGroup.Label {...recipe}>{label}</RadioGroup.Label>
  {/if}
  {#each items as entry, index (radioItems[index]!.value)}
    {@const key = radioItems[index]!.value}
    <RadioGroup.Item {...recipe} value={key}>
      <!-- First in the label, so that a click on the text reaches it, also before the scripts load. -->
      <RadioGroup.HiddenInput {...recipe} value={key} />
      <RadioGroup.ItemControl {...recipe} value={key} aria-labelledby={`${instanceId}-${index}`} {onfocus} {onblur}>
        <RadioGroup.ItemIndicator {...recipe} value={key} />
      </RadioGroup.ItemControl>
      {#if !itemSnippet}{@render entry.icon?.()}{/if}
      <span id={`${instanceId}-${index}`}>
        {#if itemSnippet}{@render itemSnippet(entry)}{:else}{radioItems[index]!.label}{/if}
      </span>
    </RadioGroup.Item>
  {/each}
</RadioGroup.Root>
