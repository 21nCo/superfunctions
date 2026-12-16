<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import type { TopBarMode } from '@uifn/shell';

  export interface TopBarProps extends Omit<HTMLAttributes<HTMLElement>, 'children' | 'title'> {
    title?: string;
    /** Overrides the layout's top bar mode. `minimal` keeps the sidebar toggle and actions only. */
    mode?: TopBarMode;
    /** Shows the sidebar toggle at the start. */
    sidebarToggle?: boolean;
    sidebarToggleLabel?: string;
    /** Shown after the title, such as breadcrumbs or search. Hidden in minimal mode. */
    children?: Snippet;
    /** Shown at the end, such as buttons and the account menu. */
    actions?: Snippet;
  }
</script>

<script lang="ts">
  import { getShellContext } from './context.js';
  import SidebarToggle from './SidebarToggle.svelte';

  let {
    title,
    mode,
    sidebarToggle = true,
    sidebarToggleLabel,
    children,
    actions,
    class: className,
    ...rest
  }: TopBarProps = $props();

  const shell = getShellContext();
  const effectiveMode = $derived(mode ?? shell.state.topBar);
</script>

<header {...rest} class={className} data-uifn-shell-part="topbar" data-mode={effectiveMode}>
  {#if sidebarToggle}
    <SidebarToggle label={sidebarToggleLabel} />
  {/if}
  {#if effectiveMode === 'full'}
    {#if title}
      <span data-uifn-shell-part="topbar-title">{title}</span>
    {/if}
    {#if children}
      <div data-uifn-shell-part="topbar-content">{@render children()}</div>
    {/if}
  {/if}
  {#if actions}
    <div data-uifn-shell-part="topbar-actions">{@render actions()}</div>
  {/if}
</header>
