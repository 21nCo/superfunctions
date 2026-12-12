<script lang="ts">
  import { untrack } from 'svelte';
  import { Combobox } from '../../src/composed/index.js';

  let { initial = null }: { initial?: string | null } = $props();
  let value = $state<string | null>(untrack(() => initial));
  let text = $state<string | undefined>();
  const people = [{ value: 'ada', label: 'Ada Lovelace' }, { value: 'grace', label: 'Grace Hopper' }];
</script>

<Combobox items={people} bind:value bind:inputValue={text} aria-label="Person" />
<button type="button" data-testid="pick-grace" onclick={() => (value = 'grace')}>Grace</button>
<button type="button" data-testid="clear" onclick={() => (value = null)}>Clear</button>
<button type="button" data-testid="pick-with-text" onclick={() => { value = 'ada'; text = 'Countess'; }}>Both</button>
<output data-testid="bound">{value ?? 'none'}</output>
