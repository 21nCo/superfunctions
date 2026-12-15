<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export interface SidebarToggleProps {
    /** Accessible name. Its expanded state is announced through `aria-expanded`. */
    label?: string;
    /** Replaces the default icon. */
    children?: Snippet;
    class?: string;
    /** Runs before the toggle; call `preventDefault()` to keep the state. */
    onclick?: (event: MouseEvent) => void;
    [key: string]: unknown;
  }
</script>

<script lang="ts">
  import { Button } from '@uifn/components-svelte/button';
  import { styledDefaults } from './styled-defaults.js';
  import { getShellContext } from './context.js';

  let { label = 'Toggle sidebar', children, class: className, onclick: userClick, ...rest }: SidebarToggleProps = $props();

  const shell = getShellContext();
  // Stays the same when the button renders again, so the shell can return focus to this toggle's new button.
  const opener = $props.id();
  const expanded = $derived(shell.state.narrow ? shell.sidebarOverlayOpen : shell.state.sidebar === 'open');
  // On narrow screens a sidebar snippet without <Sidebar> has no overlay, so there is nothing to toggle.
  const shown = $derived(shell.hasSidebar && (!shell.state.narrow || shell.sidebarMounted));
</script>

{#if shown}
  <Button
    {...styledDefaults}
    {...rest}
    type="button"
    variant="ghost"
    class={className}
    aria-label={label}
    aria-expanded={expanded}
    aria-controls={shell.sidebarId}
    data-uifn-shell-part="sidebar-toggle"
    data-uifn-shell-opener={opener}
    onclick={(event: MouseEvent) => {
        userClick?.(event);
        if (!event.defaultPrevented) shell.toggleSidebar(event.currentTarget as HTMLElement);
      }}
  >
    {#if children}
      {@render children()}
    {:else}
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round">
        <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
        <path d="M9.5 4.5v15" />
      </svg>
    {/if}
  </Button>
{/if}
