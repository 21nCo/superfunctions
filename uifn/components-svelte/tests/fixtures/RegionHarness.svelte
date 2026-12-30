<script lang="ts">
  import { Combobox, RadioGroup, Select } from '../../src/composed/index.js';

  let { kind, nullable = true, onValueChange }: { kind: 'Select' | 'Combobox' | 'RadioGroup'; nullable?: boolean; onValueChange?: (value: string | null) => void } = $props();

  const Control = $derived({ Select, Combobox, RadioGroup }[kind]);
  const german = [{ value: 'berlin', label: 'Berlin' }, { value: 'munich', label: 'Munich' }];
  const french = [{ value: 'paris', label: 'Paris' }, { value: 'lyon', label: 'Lyon' }];
  let items = $state(german);
  let value = $state<string | null>('berlin');
  const move = (next: string | null) => {
    items = french;
    value = next;
  };
</script>

<Control {items} bind:value {nullable} {onValueChange} label="Region" name="region" />
<button type="button" data-testid="lyon" onclick={() => move('lyon')}>Lyon</button>
<button type="button" data-testid="unknown" onclick={() => move('rome')}>Unknown</button>
<button type="button" data-testid="items" onclick={() => (items = french)}>Items only</button>
<button type="button" data-testid="more" onclick={() => (items = [...items, { value: 'nice', label: 'Nice' }])}>More</button>
<output data-testid="bound">{value ?? 'none'}</output>
