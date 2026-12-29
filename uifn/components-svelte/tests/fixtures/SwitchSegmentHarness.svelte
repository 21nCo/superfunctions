<script lang="ts">
  import Switch from '../../src/composed/Switch.svelte';
  import SegmentGroup from '../../src/composed/SegmentGroup.svelte';

  let { external, rich, readOnly, disabled, onChecked, onChoice }: {
    external?: boolean | 'nested';
    rich?: boolean;
    readOnly?: boolean;
    disabled?: boolean;
    onChecked?: (next: boolean) => void;
    onChoice?: (next: string | null) => void;
  } = $props();

  let checked = $state<boolean>();
  let value = $state<string | null>();
  const items = [
    { value: 'day', label: 'Day' },
    { value: 'week', label: 'Week', disabled: true },
    { value: 'month', label: 'Month' },
  ];
</script>

{#snippet alerts()}Email <strong>alerts</strong>{/snippet}
{#snippet icon()}<svg aria-hidden="true" width="16" height="16"><circle cx="8" cy="8" r="6" /></svg>{/snippet}
{#snippet controls(form?: string)}
  <Switch label="Alerts" children={rich ? alerts : undefined} bind:checked onCheckedChange={onChecked}
    name="alerts" value="yes" defaultChecked required {form} {readOnly} {disabled} size="sm" />
  <SegmentGroup items={items.map((entry) => ({ ...entry, icon }))} bind:value onValueChange={onChoice}
    name="period" label="Period" hideLabel={rich} iconOnly={rich} defaultValue="month"
    required {form} {readOnly} {disabled} size="sm" />
{/snippet}

<form id="settings" data-testid="form">
  {#if !external}{@render controls()}{/if}
</form>
{#if external === 'nested'}
  <form data-testid="enclosing">{@render controls('settings')}</form>
{:else if external}
  {@render controls('settings')}
{/if}
<button type="button" onclick={() => { checked = false; value = 'day'; }}>Set</button>
<output data-testid="app">{JSON.stringify([checked, value])}</output>
