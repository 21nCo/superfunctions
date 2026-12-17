<script lang="ts">
  import { Combobox } from '../../src/composed/index.js';

  let query = $state<string | undefined>('Ada');
  const items = [{ value: 'ada', label: 'Ada Lovelace' }, { value: 'grace', label: 'Grace Hopper' }];
</script>

<Combobox {items} bind:inputValue={query} aria-label="Person" />
<button type="button" data-testid="clear" onclick={() => (query = undefined)}>Clear</button>
