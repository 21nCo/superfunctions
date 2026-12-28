<script lang="ts">
  import { Menu } from '../../src/composed/index.js';

  let { onSelect }: { onSelect?: (value: string) => void } = $props();

  let disabled = $state(false);
  const items = $derived([{ value: 'rename', label: 'Rename', disabled }]);
</script>

<Menu {items} trigger="Actions" {onSelect}>
  {#snippet item(entry)}
    <span role="presentation" onclickcapture={() => { disabled = true; }}>{entry.label}</span>
  {/snippet}
</Menu>
