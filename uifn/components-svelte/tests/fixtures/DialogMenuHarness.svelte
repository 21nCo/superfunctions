<script lang="ts">
  import { Dialog, Menu, Tooltip, type ComposedMenuProps } from '../../src/composed/index.js';

  let { link = false, placement, onSelect }: {
    link?: boolean;
    placement?: ComposedMenuProps['placement'];
    onSelect?: ComposedMenuProps['onSelect'];
  } = $props();

  const items = [
    { value: 'guide', label: 'Guide', href: '#guide', target: '_self', rel: 'help' },
    { value: 'blocked', label: 'Blocked', href: '#blocked', disabled: true },
    { value: 'delete', label: 'Delete', tone: 'danger' },
  ] as const;
</script>

<div id="popups"></div>
<Dialog title="Settings" trigger="Default dialog" container="#popups">
  {#snippet triggerControl(props)}
    <button type="button" id="settings" {...props}>Edit</button>
  {/snippet}
</Dialog>
<Menu {items} {placement} {onSelect} trigger="Default menu" container="#popups">
  {#snippet triggerControl(props)}
    {#if link}
      <a href="#fallback" {...props}>Actions</a>
    {:else}
      <button type="button" {...props}>Actions</button>
    {/if}
  {/snippet}
</Menu>
<Tooltip content="Copy this link" container="#popups" openDelay={0}>Copy</Tooltip>
