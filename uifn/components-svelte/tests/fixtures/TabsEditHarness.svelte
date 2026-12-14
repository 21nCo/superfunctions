<script lang="ts">
  import { Tabs } from '../../src/composed/index.js';
  import type { ComposedTab } from '../../src/composed/index.js';

  let value = $state<string | undefined>();
  let tabs = $state<ComposedTab[]>([
    { value: 'one', label: 'One' },
    { value: 'two', label: 'Two', disabled: true },
  ]);
  const add = () => { tabs = [...tabs, { value: 'three', label: 'Three' }]; };
  const enableTwo = () => { tabs = tabs.map((tab) => (tab.value === 'two' ? { ...tab, disabled: false } : tab)); };
</script>

{#snippet panel(tab: ComposedTab)}<input aria-label={`${tab.label} notes`} />{/snippet}
<Tabs {tabs} {panel} bind:value aria-label="Edit" />
<button type="button" data-testid="add" onclick={add}>Add</button>
<button type="button" data-testid="enable" onclick={enableTwo}>Enable</button>
<button type="button" data-testid="pick-two" onclick={() => (value = 'two')}>Pick two</button>
<output data-testid="bound">{value ?? 'none'}</output>
