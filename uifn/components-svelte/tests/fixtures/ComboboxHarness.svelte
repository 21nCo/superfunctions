<script lang="ts">
  import { Combobox } from '../../src/composed/index.js';

  let { value = $bindable(null), useFilter = false }: { value?: string | null; useFilter?: boolean } = $props();

  const items = [
    { value: 'ada', label: 'Ada Lovelace' },
    { value: 'grace', label: 'Grace Hopper' },
    { value: 'alan', label: 'Alan Turing', disabled: true },
  ];

  // Matches from the start of any word only.
  const filter = (item: { textValue: string }, query: string) => item.textValue.toLowerCase().split(' ').some((word) => word.startsWith(query.toLowerCase()));
</script>

<Combobox {items} bind:value aria-label="Teammate" placeholder="Search" {...(useFilter ? { filter } : {})} />
<output data-testid="bound">{value ?? 'none'}</output>
