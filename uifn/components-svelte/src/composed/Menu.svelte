<script lang="ts" module>
  import type { ComponentProps, Snippet } from 'svelte';
  import type { MenuItemProps, MenuPositionerProps } from '@uifn/svelte/menu';
  import type { ComposedItem, ComposedRecipeProps, ComposedTriggerProps } from './items.js';

  export interface ComposedMenuProps<TItem extends ComposedItem = ComposedItem> extends ComposedRecipeProps {
    items: readonly TItem[];
    /** Called when an enabled item is chosen with the pointer, Enter or Space. */
    onSelect?: (value: string, item: TItem) => void;
    /** The trigger button's content: text, or a snippet such as an icon with `aria-hidden`. */
    trigger?: string | Snippet;
    /** Spread the props on your own button or link. Takes precedence over trigger. */
    triggerControl?: Snippet<[ComposedTriggerProps]>;
    container?: MenuPositionerProps['container'];
    /** Preferred placement before collision handling. Defaults to bottom-start. */
    placement?: 'bottom-start' | 'bottom-end' | 'top-start' | 'top-end';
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
  import TooltipTrigger from './TooltipTrigger.svelte';
  import { composedSections } from './items.js';

  type ItemPayload = Parameters<NonNullable<MenuItemProps['render']>>[0];

  let {
    items,
    onSelect,
    trigger,
    triggerControl,
    container,
    placement,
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
  let root = $state<HTMLElement | SVGElement | null>();
  let labelSource = $state<HTMLSpanElement>();
  let popup = $state<HTMLElement | SVGElement | null>();
  let crossRootLabel = $state<string | null>(null);
  // The popup is named by the trigger's content, whatever the trigger renders.
  const instanceId = $props.id();
  const triggerLabelId = `${instanceId}-trigger-label`;
  const sections = $derived(composedSections(items));
  const menuItems = $derived(sections.flatMap((section) => section.items.map((entry) => ({
    id: entry.value,
    textValue: entry.label,
    disabled: entry.disabled ?? false,
  }))));

  function triggerText(node: Node, referenced = false): string {
    if (!(node instanceof Element)) return '';
    const style = getComputedStyle(node);
    if (!referenced && (style.display === 'none' || node.matches('[hidden], [aria-hidden="true"]'))) return '';
    const visible = referenced || (style.visibility !== 'hidden' && style.visibility !== 'collapse');
    const label = node.getAttribute('aria-label')?.trim();
    if (visible && label) return label;
    if (node.localName === 'img') return visible ? node.getAttribute('alt') ?? '' : '';
    if (node.localName === 'svg') return visible ? node.querySelector('title')?.textContent ?? '' : '';
    return Array.from(node.childNodes, (child) =>
      child.nodeType === Node.TEXT_NODE ? (visible ? child.textContent ?? '' : '') : triggerText(child),
    ).join('');
  }

  $effect(() => {
    const origin = root;
    const source = labelSource;
    const content = popup;
    if (!open || !origin || !source || !content) return;
    const labelChanges: MutationObserverInit = {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['aria-label', 'aria-labelledby', 'aria-hidden', 'alt', 'hidden', 'id', 'class', 'style'],
    };
    const syncLabel = () => {
      observer.disconnect();
      observer.observe(origin, { childList: true });
      observer.observe(source, labelChanges);
      const sourceRoot = source.getRootNode() as Document | ShadowRoot;
      if (sourceRoot === content.getRootNode()) {
        crossRootLabel = null;
        return;
      }
      const control = source.querySelector<HTMLElement>('[data-uifn-trigger-control]') ?? source;
      const references = control.getAttribute('aria-labelledby')?.trim().split(/\s+/) ?? [];
      const referenceText = references.flatMap((id) => {
        const label = sourceRoot.getElementById(id);
        if (!label) return [];
        observer.observe(label, labelChanges);
        if (label.parentNode && !source.contains(label)) observer.observe(label.parentNode, { childList: true });
        return triggerText(label, true).trim();
      }).filter(Boolean).join(' ');
      crossRootLabel = (referenceText || triggerText(control)).replace(/\s+/g, ' ').trim();
    };
    // Portals move the existing nodes after render. Observe their departure and changes to the trigger text.
    const observer = new MutationObserver(syncLabel);
    syncLabel();
    const view = origin.ownerDocument.defaultView;
    view?.addEventListener('resize', syncLabel);
    return () => {
      observer.disconnect();
      view?.removeEventListener('resize', syncLabel);
    };
  });

  // The menu reports each click, Enter or Space that activates an enabled item once.
  function handleItemSelect({ value }: { readonly value: string }): void {
    const entry = items.find((candidate) => candidate.value === value);
    // An app's handler of the same click can have disabled the item; the menu learns that only on the next update.
    if (entry && !entry.disabled) onSelect?.(entry.value, entry);
  }

  // Without a caller's handler on the part, the menu still acts on a click or key that the app has cancelled.
  function respectCancelled(): void {}

  // A disabled link can still take focus. Don't activate the previously highlighted item.
  function blockActivation(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === ' ') event.preventDefault();
  }

  function handleOpenChange(next: boolean): void {
    open = next;
    onOpenChange?.(next);
  }
</script>

<Menu.Root {...rest} {...recipe} bind:ref={root} class={className} items={menuItems} open={open ?? false} onOpenChange={handleOpenChange} onItemSelect={handleItemSelect}>
  {#if triggerControl}
    <Menu.Trigger aria-label={ariaLabel}>
      {#snippet render(payload: ComponentProps<typeof TooltipTrigger>['payload'])}
        <span id={triggerLabelId} bind:this={labelSource} style="display: contents">
          <TooltipTrigger {payload} {root} {triggerControl} />
        </span>
      {/snippet}
    </Menu.Trigger>
  {:else}
    <Menu.Trigger {...recipe} type="button" aria-label={ariaLabel}>
      <span id={triggerLabelId} bind:this={labelSource} style="display: contents">
        {#if typeof trigger === 'function'}
          {@render trigger()}
        {:else}
          {trigger ?? ''}
        {/if}
      </span>
    </Menu.Trigger>
  {/if}
  <Menu.Positioner {...recipe} {container} dir={rest.dir}>
    <Menu.Content {...recipe} bind:ref={popup} data-uifn-menu-placement={placement}
      aria-label={ariaLabel ?? (crossRootLabel || undefined)}
      aria-labelledby={ariaLabel || crossRootLabel !== null ? undefined : triggerLabelId}
      onkeydown={respectCancelled}>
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
    {#snippet link({ props, action, actionParams, bridge }: ItemPayload)}
      <a
        {...props} use:action={actionParams}
        href={entry.disabled ? undefined : entry.href} target={entry.target} rel={entry.rel}
        onauxclick={(event) => {
          // Middle-click opens a tab without firing click. Let the browser navigate.
          if (event.button !== 1 || event.defaultPrevented || entry.disabled) return;
          actionParams.on?.click?.(event);
          bridge.notifyDomCommit();
        }}
      >{@render itemContent(entry)}</a>
    {/snippet}
    <Menu.Item
      {...recipe} value={entry.value} data-tone={entry.tone} onclick={respectCancelled}
      onkeydown={entry.disabled && entry.href !== undefined ? blockActivation : undefined}
      render={entry.href === undefined ? undefined : link}
    >
      {@render itemContent(entry)}
    </Menu.Item>
  {/each}
{/snippet}

{#snippet itemContent(entry: TItem)}
  {#if itemSnippet}
    {@render itemSnippet(entry)}
  {:else}
    {@render entry.icon?.()}
    <span>{entry.label}</span>
    {#if entry.shortcut}
      <kbd>{entry.shortcut}</kbd>
    {/if}
  {/if}
{/snippet}
