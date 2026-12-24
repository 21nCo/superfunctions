<script lang="ts">
  import { Listbox, Select } from '@uifn/svelte';
  import { TYPEAHEAD_FRUITS } from '../typeahead';

  let value = $state('apple');
</script>

<Select.Root items={TYPEAHEAD_FRUITS} bind:value>
  <Select.Label>Fruit select</Select.Label>
  <Select.Trigger><Select.ValueText /></Select.Trigger>
  <Select.Content aria-label="Fruit select options">
    {#each TYPEAHEAD_FRUITS as fruit (fruit.value)}
      <Select.Item value={fruit.value}>{fruit.label}</Select.Item>
    {/each}
  </Select.Content>
</Select.Root>
<Listbox.Root items={TYPEAHEAD_FRUITS} defaultValue="apple">
  <Listbox.Content aria-label="Fruit listbox">
    {#each TYPEAHEAD_FRUITS as fruit (fruit.value)}
      <Listbox.Item value={fruit.value}>{fruit.label}</Listbox.Item>
    {/each}
  </Listbox.Content>
</Listbox.Root>
<output data-scenario-value>{value}</output>
