<script lang="ts">
  import { Menu } from '../../src/composed/index.js';
  import type { ComposedTriggerProps } from '../../src/composed/items.js';

  let { onSelect, container, custom, labelMode }: {
    onSelect?: (value: string) => void;
    container?: ShadowRoot;
    custom?: boolean;
    labelMode?: 'image' | 'reference' | 'css-hidden';
  } = $props();

  const items = [
    { value: 'rename', label: 'Rename', shortcut: 'F2' },
    { value: 'duplicate', label: 'Duplicate', group: 'Copy' },
    { value: 'archive', label: 'Archive', group: 'Copy', disabled: true },
    { value: 'delete', label: 'Delete', group: 'Danger' },
  ];
</script>

{#snippet control(props: ComposedTriggerProps)}
  <button {...props}
    aria-label={labelMode ? undefined : 'Actions'}
    aria-labelledby={labelMode === 'reference' ? 'test-menu-label' : undefined}>
    <span aria-hidden="true">⋯</span>
    {#if labelMode === 'css-hidden'}
      Actions<span style="display: none">Hidden</span><span style="visibility: hidden">Invisible</span>
    {/if}
    {#if labelMode === 'image'}<img src="/test-actions.png" alt="Actions" />{/if}
  </button>
{/snippet}
{#if labelMode === 'reference'}<span id="test-menu-label">Actions</span>{/if}
<Menu {items} {container} trigger="Actions" triggerControl={custom ? control : undefined} onSelect={(value) => onSelect?.(value)} />
