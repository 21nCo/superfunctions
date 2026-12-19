<script lang="ts">
  import { ToolbarRoot, ToolbarButton } from '@uifn/svelte/toolbar';

  let { controls, onActivate }: { controls: string[]; onActivate: () => void } = $props();
</script>

<ToolbarRoot>
  {#each controls as label (label)}
    <ToolbarButton value={label} disabled={label === 'Unavailable'} onclick={onActivate}>{label}</ToolbarButton>
  {/each}
</ToolbarRoot>
