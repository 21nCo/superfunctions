<script lang="ts">
  import { Tabs } from '../../src/composed/index.js';
  import type { ComposedTab } from '../../src/composed/index.js';

  let { allDisabled = false }: { allDisabled?: boolean } = $props();
  let tabs = $state<ComposedTab[]>([]);
  const load = () => {
    tabs = [
      { value: 'one', label: 'One', disabled: allDisabled },
      { value: 'two', label: 'Two', disabled: allDisabled },
    ];
  };
</script>

{#snippet panel(tab: ComposedTab)}<p>{tab.label} panel</p>{/snippet}
<Tabs {tabs} {panel} aria-label="Loaded" />
<button type="button" data-testid="load" onclick={load}>Load</button>
