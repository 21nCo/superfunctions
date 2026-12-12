<script lang="ts">
  import { Tabs } from '../../src/composed/index.js';
  import type { ComposedTab } from '../../src/composed/index.js';

  let value = $state<string | undefined>('a');
  let tabs = $state<ComposedTab[]>([{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]);
  const swap = () => {
    tabs = [{ value: 'b', label: 'B' }, { value: 'c', label: 'C' }];
    value = 'c';
  };
</script>

<Tabs {tabs} bind:value aria-label="Swap" />
<button type="button" data-testid="swap" onclick={swap}>Swap</button>
<button type="button" data-testid="clear" onclick={() => (value = '')}>Clear</button>
<output data-testid="bound">{value ?? 'none'}</output>
