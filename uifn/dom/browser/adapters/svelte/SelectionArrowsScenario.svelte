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
{#snippet choices()}
  {#each ARROW_CHOICES as choice (choice.value)}
    <RadioGroup.Item value={choice.value}><RadioGroup.ItemControl value={choice.value} aria-label={choice.label} disabled={choice.nativeDisabled} /></RadioGroup.Item>
  {/each}
{/snippet}
<section aria-label="Size">
  <RadioGroup.Root items={ARROW_CHOICES} defaultValue="small" onValueChange={(next) => reports.push(next)}>{@render choices()}</RadioGroup.Root>
</section>
<section aria-label="Controlled size">
  <RadioGroup.Root items={ARROW_CHOICES} bind:value>{@render choices()}</RadioGroup.Root>
</section>
<output data-scenario-value>{value}</output>
<output data-scenario-reports>{reports.join(' ')}</output>
