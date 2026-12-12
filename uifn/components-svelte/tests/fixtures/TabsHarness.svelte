<script lang="ts">
  import { Tabs } from '../../src/composed/index.js';

  let { value = $bindable() }: { value?: string } = $props();
</script>

{#snippet overview()}<p>Overview panel</p>{/snippet}
{#snippet usage()}<p>Usage panel</p>{/snippet}
{#snippet billing()}<p>Billing panel</p>{/snippet}

<Tabs
  aria-label="Workspace"
  tabs={[
    { value: 'overview', label: 'Overview', content: overview },
    { value: 'usage', label: 'Usage', content: usage },
    { value: 'billing', label: 'Billing', content: billing, disabled: true },
  ]}
  bind:value
/>
<output data-testid="bound">{value ?? 'none'}</output>
