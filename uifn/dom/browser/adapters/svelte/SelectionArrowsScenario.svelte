<script lang="ts">
  import { Listbox, RadioGroup } from '@uifn/svelte';
  import { ARROW_CHOICES, ARROW_FRUITS } from '../selection-arrows';

  let value = $state<any>('small');
  let reports = $state<unknown[]>([]);
</script>

<Listbox.Root items={ARROW_FRUITS} defaultValue="apple">
  <Listbox.Content aria-label="Fruit">
    {#each ARROW_FRUITS as fruit (fruit.value)}
      <Listbox.Item value={fruit.value}>{fruit.label}</Listbox.Item>
    {/each}
  </Listbox.Content>
</Listbox.Root>
<RadioGroup.Root items={ARROW_CHOICES} bind:value onValueChange={(next) => reports.push(next)}>
  {#each ARROW_CHOICES as choice (choice.value)}
    <RadioGroup.Item value={choice.value}><RadioGroup.ItemControl value={choice.value} aria-label={choice.label} /></RadioGroup.Item>
  {/each}
</RadioGroup.Root>
<output data-scenario-value>{value}</output>
<output data-scenario-reports>{reports.join(' ')}</output>
