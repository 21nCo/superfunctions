<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';

  export interface SidebarSectionProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
    /** The section heading. It stays available to screen readers on the collapsed rail. */
    label?: string;
    children: Snippet;
  }
</script>

<script lang="ts">
  import { getOptionalShellContext } from './context.js';

  // Without a label the section is not a group, so the caller's role and labelling apply.
  let { label, children, class: className, role, 'aria-labelledby': labelledBy, ...rest }: SidebarSectionProps = $props();

  const shell = getOptionalShellContext();
  const id = $props.id();
  const headingId = `${id}-label`;
</script>

<div
  {...rest}
  class={className}
  role={label ? 'group' : role}
  aria-labelledby={label ? headingId : labelledBy}
  data-uifn-shell-part="sidebar-section"
>
  {#if label}
    <div id={headingId} data-uifn-shell-part="sidebar-section-label" data-visually-hidden={shell?.collapsed ? '' : undefined}>{label}</div>
  {/if}
  <ul data-uifn-shell-part="sidebar-list">
    {@render children()}
  </ul>
</div>
