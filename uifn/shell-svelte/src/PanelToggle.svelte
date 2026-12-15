<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export interface PanelToggleProps {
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

  let { label = 'Toggle details panel', children, class: className, onclick: userClick, ...rest }: PanelToggleProps = $props();

  const shell = getShellContext();
  // Stays the same when the button renders again, so the shell can return focus to this toggle's new button.
  const opener = $props.id();
</script>

{#if shell.hasPanel}
  <Button
    {...styledDefaults}
    {...rest}
    type="button"
    variant="ghost"
    class={className}
    aria-label={label}
    aria-expanded={shell.panelOpen}
    aria-controls={shell.panelId}
    data-uifn-shell-part="panel-toggle"
    data-uifn-shell-opener={opener}
    onclick={(event: MouseEvent) => {
      userClick?.(event);
      if (!event.defaultPrevented) shell.togglePanel(event.currentTarget as HTMLElement);
    }}
  >
    {#if children}
      {@render children()}
    {:else}
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round">
        <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
        <path d="M14.5 4.5v15" />
      </svg>
    {/if}
  </Button>
{/if}
