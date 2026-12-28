<script lang="ts">
  import { RadioGroup } from '../../src/composed/index.js';

  interface Props {
    bound?: boolean;
    start?: string | null;
    defaultValue?: string;
    nullable?: boolean;
    required?: boolean;
    onRegion?: (value: unknown) => void;
  }

  let { bound = true, start, defaultValue, nullable, required, onRegion }: Props = $props();

  const regions = [
    { value: 'moon', label: 'Moon', disabled: true },
    { value: 'eu', label: 'Europe' },
    { value: 'us', label: 'United States' },
  ];
  // svelte-ignore state_referenced_locally
  let region = $state<string | null | undefined>(start);
</script>

<form data-testid="form">
  {#if bound}
    <RadioGroup items={regions} label="Region" name="region" {defaultValue} {nullable} {required} bind:value={region} onValueChange={onRegion} />
  {:else}
    <RadioGroup items={regions} label="Region" name="region" {defaultValue} {nullable} {required} onValueChange={onRegion} />
  {/if}
</form>
<button type="button" data-testid="clear" onclick={() => { region = start; }}>Clear</button>
<output data-testid="app">{JSON.stringify([region ?? null])}</output>
