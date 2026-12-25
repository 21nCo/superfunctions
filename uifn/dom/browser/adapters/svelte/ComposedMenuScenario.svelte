<script lang="ts">
  import { Menu } from '@uifn/components-svelte/composed';

  const items = [{ value: 'copy', label: 'Copy' }, { value: 'paste', label: 'Paste' }];
  let events = $state<string[]>([]);
</script>

<Menu {items} trigger="Actions" onSelect={(value) => events.push(`select ${value}`)}>
  {#snippet item(entry)}
    <span>{entry.label}</span>
    <button type="button" onclick={() => events.push(`pin ${entry.value}`)}>Pin {entry.label}</button>
  {/snippet}
</Menu>
<output data-scenario-value>{events.join(', ')}</output>
