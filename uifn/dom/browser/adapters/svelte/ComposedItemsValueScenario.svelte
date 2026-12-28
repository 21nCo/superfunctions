<script lang="ts">
  import { Combobox, RadioGroup, Select } from '@uifn/components-svelte/composed';

  const first = [
    { value: 'berlin', label: 'Berlin' },
    { value: 'paris', label: 'Paris' },
  ];
  let items = $state.raw(first);
  let select = $state<string | null>('berlin');
  let combobox = $state<string | null>('berlin');
  let radio = $state<string | null>('berlin');

  function moveToFrance(): void {
    items = [
      { value: 'paris', label: 'Paris' },
      { value: 'lyon', label: 'Lyon' },
      { value: 'nice', label: 'Nice' },
    ];
    select = combobox = radio = 'lyon';
  }
</script>

<Select {items} label="Select city" bind:value={select} />
<Combobox {items} label="Combobox city" bind:value={combobox} />
<button type="button">Before</button>
<RadioGroup {items} label="Radio city" bind:value={radio} />
<button type="button" onclick={moveToFrance}>New items and value</button>
<button type="button" onclick={() => (radio = 'nice')}>Radio value only</button>
<output data-testid="app">{JSON.stringify([select, combobox, radio])}</output>
