<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { ComposedRecipeProps, ComposedTab } from './items.js';

  export interface ComposedTabsProps<TTab extends ComposedTab = ComposedTab> extends ComposedRecipeProps {
    tabs: readonly TTab[];
    /** The selected tab's value. Bindable; defaults to (and the binding takes) the first enabled tab. */
    value?: string;
    orientation?: 'horizontal' | 'vertical';
    activationMode?: 'automatic' | 'manual';
    /** Accessible name of the tab list. */
    'aria-label'?: string;
    class?: string;
    onValueChange?: (value: string) => void;
    /** Renders a tab's label in place of its icon and label. */
    tab?: Snippet<[TTab]>;
    /** Renders a tab's panel; without it each tab renders its own `content`. */
    panel?: Snippet<[TTab]>;
    [key: string]: unknown;
  }
</script>

<script lang="ts" generics="TTab extends ComposedTab = ComposedTab">
  import { untrack } from 'svelte';
  import { Tabs } from '../generated/tabs/index.js';

  let {
    tabs,
    value = $bindable(),
    'aria-label': ariaLabel,
    size,
    variant,
    density,
    class: className,
    onValueChange,
    tab: tabSnippet,
    panel,
    ...rest
  }: ComposedTabsProps<TTab> = $props();

  const recipe = $derived({ size, variant, density });
  const values = $derived(tabs.map((entry) => entry.value));
  const disabledValues = $derived(tabs.filter((entry) => entry.disabled).map((entry) => entry.value));
  const enabledValues = $derived(tabs.filter((entry) => !entry.disabled).map((entry) => entry.value));
  // With no enabled tab the root gets an empty value, so a tab that was just disabled does not stay selected.
  const selected = $derived(value ?? enabledValues[0] ?? '');

  // The headless root syncs a value before it takes new items, and rejects a value it does not yet know as an
  // enabled tab. A value that is new to the root waits one update, until the root has the current tabs.
  let rootEnabled = $state(untrack(() => enabledValues));
  $effect(() => {
    rootEnabled = enabledValues;
  });
  // An empty value clears the selection and goes through at once.
  const pending = $derived(selected !== undefined && selected !== '' && !rootEnabled.includes(selected));
  const rootValue = $derived(selected === undefined || pending ? {} : { value: selected });

  // The binding follows the default tab once there is one.
  $effect(() => {
    if (value === undefined && enabledValues[0] !== undefined) value = enabledValues[0];
  });

  function handleValueChange(next: string): void {
    // While a value waits for the root to learn the new tabs, the root's repair of its old value is not a choice.
    if (pending && value !== undefined && enabledValues.includes(value) && next !== value) return;
    // With no enabled tab left the root clears its value; the binding goes back to following the default tab.
    value = next === '' && enabledValues.length === 0 ? undefined : next;
    onValueChange?.(next);
  }
</script>

<Tabs.Root
  {...rest}
  {...recipe}
  class={className}
  items={values}
  disabledItems={disabledValues}
  {...rootValue}
  onValueChange={handleValueChange}
>
  <Tabs.List {...recipe} aria-label={ariaLabel}>
    {#each tabs as entry (entry.value)}
      <Tabs.Trigger {...recipe} type="button" value={entry.value}>
        {#if tabSnippet}
          {@render tabSnippet(entry)}
        {:else}
          {@render entry.icon?.()}
          {#if entry.icon}<span>{entry.label}</span>{:else}{entry.label}{/if}
        {/if}
      </Tabs.Trigger>
    {/each}
    <Tabs.Indicator {...recipe} />
  </Tabs.List>
  {#each tabs as entry (entry.value)}
    <Tabs.Content {...recipe} value={entry.value}>
      {#if panel}
        {@render panel(entry)}
      {:else}
        {@render entry.content?.()}
      {/if}
    </Tabs.Content>
  {/each}
</Tabs.Root>
