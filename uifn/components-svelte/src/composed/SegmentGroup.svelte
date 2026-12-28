<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { ComposedItem, ComposedRecipeProps } from './items.js';

  export interface ComposedSegmentGroupProps<TItem extends ComposedItem = ComposedItem> extends ComposedRecipeProps {
    items: readonly TItem[];
    /** The selected key. Bindable. */
    value?: string | null;
    defaultValue?: string | null;
    /** Allow an empty selection. Otherwise the first enabled item is the fallback. */
    nullable?: boolean;
    label?: string;
    /** Keep the group name without showing the label. */
    hideLabel?: boolean;
    /** Name each button with its label while showing just the icon. */
    iconOnly?: boolean;
    'aria-label'?: string;
    disabled?: boolean;
    readOnly?: boolean;
    required?: boolean;
    name?: string;
    form?: string;
    class?: string;
    onValueChange?: (value: string | null) => void;
    /** Replaces the item's icon and text. */
    item?: Snippet<[TItem]>;
  }
</script>

<script lang="ts" generics="TItem extends ComposedItem = ComposedItem">
  import type { ComponentProps } from 'svelte';
  import type { SegmentGroupRoot } from '@uifn/svelte/segment-group';
  import { SegmentGroup } from '../generated/segment-group/index.js';
  import { composedSelectionItems, singleComposedValue } from './items.js';

  type Payload = Parameters<NonNullable<ComponentProps<typeof SegmentGroupRoot>['render']>>[0];

  let {
    items, value = $bindable(), defaultValue, nullable = false,
    label, hideLabel, iconOnly, 'aria-label': ariaLabel,
    disabled = false, readOnly = false, required = false, name, form,
    class: className, size, variant, density, onValueChange, item,
  }: ComposedSegmentGroupProps<TItem> = $props();

  const recipe = $derived({ size, variant, density });
  const choices = $derived(composedSelectionItems([{ group: undefined, items }]));
  const enabled = $derived(choices.filter((choice) => !choice.disabled).map((choice) => choice.value));
  const fallback = $derived(nullable ? null : enabled[0] ?? null);
  const initial = $derived(defaultValue != null && enabled.includes(defaultValue) ? defaultValue : fallback);
  const selected = $derived(value === null && nullable ? null : value ?? initial);
  const tabStop = $derived(selected !== null && enabled.includes(selected) ? selected : enabled[0]);
  let field = $state<HTMLElement | SVGElement | null>();

  $effect.pre(() => {
    if (value == null && selected !== null) value = selected;
  });

  function change(next: unknown): void {
    const key = singleComposedValue(next);
    if (key === selected) return;
    value = key;
    onValueChange?.(key);
  }

  // The root already listens to the surrounding form. An explicit form can live elsewhere.
  $effect(() => {
    const input = field;
    if (!form || !(input instanceof HTMLInputElement)) return;
    const owner = input.form;
    if (!owner || owner === input.closest('form')) return;
    const reset = (event: Event) => {
      if (!event.defaultPrevented) change(initial);
    };
    owner.addEventListener('reset', reset);
    return () => owner.removeEventListener('reset', reset);
  });

  function navigate(event: KeyboardEvent, current: string, { actions, bridge }: Payload): void {
    if (event.defaultPrevented || disabled || event.altKey || event.ctrlKey || event.metaKey) return;
    let key = event.key;
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    // The controller skips disabled choices and wraps. A radio group selects as focus moves.
    if (key === 'ArrowUp') key = 'ArrowLeft';
    if (key === 'ArrowDown') key = 'ArrowRight';
    if (typeof actions.handleKeyDown !== 'function' || typeof actions.select !== 'function') return;
    const next = actions.handleKeyDown(key, current);
    if (next == null) return;
    bridge.getElement('item', next)?.focus();
    actions.select(next, 'keyboard');
  }
</script>

<SegmentGroup.Root
  {...recipe} class={className} items={choices} value={selected} {defaultValue} {nullable}
  {disabled} {readOnly} {required} {name} {form} orientation="horizontal"
  aria-label={ariaLabel ?? (hideLabel ? label : undefined)} aria-readonly={readOnly || undefined}
  onValueChange={change}
>
  {#snippet render(payload: Payload)}
    {@const action = payload.action}
    <div {...payload.props} use:action={payload.actionParams}>
      {#if label && !hideLabel}<SegmentGroup.Label {...recipe}>{label}</SegmentGroup.Label>{/if}
      {#each items as entry (entry.value)}
        <SegmentGroup.Item
          {...recipe} value={entry.value}
          aria-label={iconOnly ? entry.label : undefined}
          tabindex={!disabled && entry.value === tabStop ? 0 : -1}
          onkeydown={(event: KeyboardEvent) => navigate(event, entry.value, payload)}
        >
          {#if item}
            {@render item(entry)}
          {:else}
            {@render entry.icon?.()}
            {#if !iconOnly}{entry.label}{/if}
          {/if}
        </SegmentGroup.Item>
      {/each}
      <SegmentGroup.HiddenInput {...recipe} bind:ref={field} disabled={disabled || selected === null} />
    </div>
  {/snippet}
</SegmentGroup.Root>
