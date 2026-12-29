<script lang="ts">
  import { Menu } from '../../src/composed/index.js';
  import type { ComposedTriggerProps } from '../../src/composed/items.js';

  let { onSelect, container, custom }: {
    onSelect?: (value: string) => void;
    container?: ShadowRoot;
    custom?: boolean;
  } = $props();

  const items = [
    { value: 'rename', label: 'Rename', shortcut: 'F2' },
    { value: 'duplicate', label: 'Duplicate', group: 'Copy' },
    { value: 'archive', label: 'Archive', group: 'Copy', disabled: true },
    { value: 'delete', label: 'Delete', group: 'Danger' },
  ];
</script>

{#snippet control(props: ComposedTriggerProps)}
  <button {...props} aria-label="Actions"><span aria-hidden="true">⋯</span></button>
{/snippet}
<Menu {items} {container} trigger="Actions" triggerControl={custom ? control : undefined} onSelect={(value) => onSelect?.(value)} />
