<script lang="ts">
  import { untrack } from 'svelte';
  import { Combobox } from '../../src/composed/index.js';

  const people = [{ value: 'ada', label: 'Ada Lovelace' }, { value: 'grace', label: 'Grace Hopper' }];
  let { initial = null, initialText, loaded = 'all' }: { initial?: string | null; initialText?: string; loaded?: 'all' | 'ada' | 'none' } = $props();
  let value = $state<string | null>(untrack(() => initial));
  let text = $state<string | undefined>(untrack(() => initialText));
  let items = $state(untrack(() => (loaded === 'all' ? people : loaded === 'ada' ? people.slice(0, 1) : [])));
</script>

<Combobox {items} bind:value bind:inputValue={text} aria-label="Person" />
<button type="button" data-testid="pick-grace" onclick={() => (value = 'grace')}>Grace</button>
<button type="button" data-testid="clear" onclick={() => (value = null)}>Clear</button>
<button type="button" data-testid="pick-with-text" onclick={() => { value = 'ada'; text = 'Countess'; }}>Both</button>
<button type="button" data-testid="load" onclick={() => (items = people)}>Load</button>
<button type="button" data-testid="rename" onclick={() => (items = people.map((entry) => (entry.value === 'grace' ? { ...entry, label: 'Rear Admiral Hopper' } : entry)))}>Rename</button>
<output data-testid="bound">{value ?? 'none'}</output>
