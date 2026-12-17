<script lang="ts">
  import { Menu } from '../../src/composed/index.js';

  let { onSelect }: { onSelect?: (value: string) => void } = $props();

  const items = [
    { value: 'rename', label: 'Rename', shortcut: 'F2' },
    { value: 'duplicate', label: 'Duplicate', group: 'Copy' },
    { value: 'archive', label: 'Archive', group: 'Copy', disabled: true },
    { value: 'delete', label: 'Delete', group: 'Danger' },
  ];
</script>

<Menu {items} trigger="Actions" onSelect={(value) => onSelect?.(value)} />
