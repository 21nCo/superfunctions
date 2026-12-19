<script lang="ts">
  import { ToolbarRoot, ToolbarButton } from '@uifn/svelte/toolbar';

  let { controls, items, onActivate }: {
    controls: { label: string; value: string; disabled?: boolean; hidden?: boolean }[];
    items?: { id: string }[];
    onActivate: () => void;
  } = $props();
  let renamed = $state(false);
</script>

<ToolbarRoot {items}>
  {#each controls as { label, value, disabled, hidden } (label)}
    <ToolbarButton value={label === 'First' && renamed ? 'new-first' : value} {disabled} {hidden} onclick={() => {
      renamed = true;
      onActivate();
    }}>{label}</ToolbarButton>
  {/each}
</ToolbarRoot>
