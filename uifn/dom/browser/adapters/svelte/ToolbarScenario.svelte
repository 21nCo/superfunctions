<script lang="ts">
  import { ToolbarRoot, ToolbarButton } from '@uifn/svelte/toolbar';
  import { installToolbarStyles, TOOLBAR_CONTROLS, toolbarItems, type ToolbarFixtureOptions } from '../toolbar';

  let { options }: { options: ToolbarFixtureOptions } = $props();
  installToolbarStyles();
  let count = $state(0);
  let renamed = $state(false);
</script>

<button type="button">Before toolbar</button>
<div id="toolbar-panel" hidden>
  <fieldset disabled>
    <ToolbarRoot items={toolbarItems(options)}>
      {#each TOOLBAR_CONTROLS as { label, value, disabled } (label)}
        <ToolbarButton value={label === 'First' && renamed ? 'new-first' : value} {disabled} onclick={() => {
          renamed = true;
          count += 1;
        }}>{label}</ToolbarButton>
      {/each}
    </ToolbarRoot>
  </fieldset>
</div>
<button type="button">After toolbar</button>
<output aria-label="Activations">{count}</output>
