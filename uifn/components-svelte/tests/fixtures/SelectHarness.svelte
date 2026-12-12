<script lang="ts">
  import { Select } from '../../src/composed/index.js';

  let { value = $bindable(null), onValueChange, custom = false }: { value?: string | null; onValueChange?: (value: string | null) => void; custom?: boolean } = $props();

  const items = [
    { value: 'viewer', label: 'Viewer', group: 'Read' },
    { value: 'editor', label: 'Editor', group: 'Write' },
    { value: 'auditor', label: 'Auditor', group: 'Read' },
    { value: 'owner', label: 'Owner', group: 'Write', disabled: true },
  ];
</script>

{#if custom}
  <Select {items} bind:value label="Role" placeholder="Choose a role" size="sm" {onValueChange}>
    {#snippet item(entry)}<em data-testid="custom-item">{entry.label}!</em>{/snippet}
  </Select>
{:else}
  <Select {items} bind:value label="Role" placeholder="Choose a role" {onValueChange} />
{/if}
<output data-testid="bound">{value ?? 'none'}</output>
<button type="button" data-testid="reset" onclick={() => (value = 'auditor')}>Set auditor</button>
