<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { ComposedItem, ComposedRecipeProps } from './items.js';

  export interface ComposedMenuProps<TItem extends ComposedItem = ComposedItem> extends ComposedRecipeProps {
    items: readonly TItem[];
    /** Called when an enabled item is chosen with the pointer, Enter or Space. */
    onSelect?: (value: string, item: TItem) => void;
    /** The trigger button's content: text, or a snippet such as an icon with `aria-hidden`. */
    trigger?: string | Snippet;
    /** Accessible name for a trigger without text. */
    'aria-label'?: string;
    /** Whether the menu is open. Bindable. */
    open?: boolean;
    class?: string;
    onOpenChange?: (open: boolean) => void;
    /** Renders an item's content in place of its icon, label and shortcut. */
    item?: Snippet<[TItem]>;
    [key: string]: unknown;
  }
</script>

<script lang="ts" generics="TItem extends ComposedItem = ComposedItem">
  import { Menu } from '../generated/menu/index.js';
  import { composedSections } from './items.js';

  let {
    items,
    onSelect,
    trigger,
    'aria-label': ariaLabel,
    open = $bindable(),
    size,
    variant,
    density,
    class: className,
    onOpenChange,
    item: itemSnippet,
    ...rest
  }: ComposedMenuProps<TItem> = $props();

  const recipe = $derived({ size, variant, density });
  // The popup is named by the trigger's content, whatever the trigger renders.
  const instanceId = $props.id();
  const triggerLabelId = `${instanceId}-trigger-label`;
  const sections = $derived(composedSections(items));
  const menuItems = $derived(sections.flatMap((section) => section.items.map((entry) => ({
    id: entry.value,
    textValue: entry.label,
    disabled: entry.disabled ?? false,
  }))));

  function choose(value: string | null): void {
    if (value === null) return;
    const entry = items.find((candidate) => candidate.value === value);
    if (entry && !entry.disabled) onSelect?.(entry.value, entry);
  }

  // The menu activates its highlighted item on Enter or Space, wherever focus sits inside the content.
  function handleContentKeydown(event: KeyboardEvent): void {
    if ((event.key !== 'Enter' && event.key !== ' ') || event.isComposing || event.defaultPrevented) return;
    const content = event.currentTarget as HTMLElement | null;
    choose(content?.getAttribute('data-active-item') ?? null);
  }

  function handleOpenChange(next: boolean): void {
    open = next;
    onOpenChange?.(next);
  }
</script>

<Menu.Root {...rest} {...recipe} class={className} items={menuItems} open={open ?? false} onOpenChange={handleOpenChange}>
  <Menu.Trigger {...recipe} type="button" aria-label={ariaLabel}>
    <span id={triggerLabelId} style="display: contents">
      {#if typeof trigger === 'function'}
        {@render trigger()}
      {:else}
        {trigger ?? ''}
      {/if}
    </span>
  </Menu.Trigger>
  <Menu.Positioner {...recipe}>
    <Menu.Content {...recipe} aria-label={ariaLabel} aria-labelledby={ariaLabel ? undefined : triggerLabelId} onkeydown={handleContentKeydown}>
      {#each sections as section, sectionIndex (section.group ?? null)}
        {#if sectionIndex > 0}
          <Menu.Separator {...recipe} value={`separator-${sectionIndex}`} />
        {/if}
        {#if section.group === undefined}
          {@render entries(section.items)}
        {:else}
          <Menu.Group {...recipe} value={section.group}>
            <Menu.GroupLabel {...recipe} value={section.group}>{section.group}</Menu.GroupLabel>
            {@render entries(section.items)}
          </Menu.Group>
        {/if}
      {/each}
    </Menu.Content>
  </Menu.Positioner>
</Menu.Root>

{#snippet entries(sectionItems: readonly TItem[])}
  {#each sectionItems as entry (entry.value)}
    <Menu.Item {...recipe} value={entry.value} onclick={(event: MouseEvent) => { if (!event.defaultPrevented) choose(entry.value); }}>
      {#if itemSnippet}
        {@render itemSnippet(entry)}
      {:else}
        {@render entry.icon?.()}
        <span>{entry.label}</span>
        {#if entry.shortcut}
          <kbd>{entry.shortcut}</kbd>
        {/if}
      {/if}
    </Menu.Item>
  {/each}
{/snippet}
