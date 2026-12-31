<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export interface SidebarItemProps {
    /** The item's text. On the collapsed rail it becomes the accessible name and tooltip. */
    label: string;
    /** Renders a link; without it the item is a button. */
    href?: string;
    /** Marks the current page with `aria-current="page"`. */
    current?: boolean;
    disabled?: boolean;
    /** A decorative icon, shown on the collapsed rail. */
    icon?: Snippet;
    /** A count or short status, such as `3` or `New`. */
    badge?: string | number;
    /** Read after the label, such as "3 unread". Defaults to the badge text. */
    badgeLabel?: string;
    class?: string;
    onclick?: (event: MouseEvent) => void;
    [key: string]: unknown;
  }
</script>

<script lang="ts">
  import { Badge } from '@uifn/components-svelte/badge';
  import { styledDefaults } from './styled-defaults.js';
  import { getOptionalShellContext } from './context.js';

  let {
    label,
    href,
    current = false,
    disabled = false,
    icon,
    badge,
    badgeLabel,
    class: className,
    onclick,
    // The computed name and tooltip apply only with a badge or on the collapsed rail; otherwise the caller's stay.
    'aria-label': ariaLabel,
    title,
    ...rest
  }: SidebarItemProps = $props();

  const shell = getOptionalShellContext();
  const collapsed = $derived(shell?.collapsed ?? false);
  const hasBadge = $derived(badge !== undefined && badge !== '');
  const initial = $derived(Array.from(label.trim())[0]?.toLocaleUpperCase() ?? '');
  const accessibleName = $derived(hasBadge ? `${label}, ${badgeLabel ?? badge}` : label);

  function handleClick(event: MouseEvent): void {
    if (disabled) {
      event.preventDefault();
      return;
    }
    onclick?.(event);
    if (!event.defaultPrevented) shell?.navigated();
  }
</script>

{#snippet content()}
  {#if icon}
    <span data-uifn-shell-part="sidebar-item-icon" aria-hidden="true">{@render icon()}</span>
  {:else if collapsed}
    <!-- Without an icon the rail shows the label's first letter, so the item keeps a visible target. -->
    <span data-uifn-shell-part="sidebar-item-icon" data-initial="" aria-hidden="true">{initial}</span>
  {/if}
  <span data-uifn-shell-part="sidebar-item-label" data-visually-hidden={collapsed ? '' : undefined}>{label}</span>
  {#if hasBadge && !collapsed}
    <Badge {...styledDefaults} data-uifn-shell-part="sidebar-item-badge" variant="secondary" aria-hidden="true">{badge}</Badge>
  {/if}
{/snippet}

<li data-uifn-shell-part="sidebar-list-item">
  {#if href !== undefined && !disabled}
    <a
      {...rest}
      {href}
      class={className}
      aria-current={current ? 'page' : undefined}
      aria-label={hasBadge ? accessibleName : ariaLabel as string | undefined}
      title={collapsed ? accessibleName : title as string | undefined}
      data-uifn-shell-part="sidebar-item"
      data-current={current ? '' : undefined}
      data-badge={hasBadge ? '' : undefined}
      onclick={handleClick}
    >{@render content()}</a>
  {:else}
    <button
      {...rest}
      type="button"
      class={className}
      {disabled}
      aria-current={current ? 'page' : undefined}
      aria-label={hasBadge ? accessibleName : ariaLabel as string | undefined}
      title={collapsed ? accessibleName : title as string | undefined}
      data-uifn-shell-part="sidebar-item"
      data-current={current ? '' : undefined}
      data-badge={hasBadge ? '' : undefined}
      onclick={handleClick}
    >{@render content()}</button>
  {/if}
</li>
