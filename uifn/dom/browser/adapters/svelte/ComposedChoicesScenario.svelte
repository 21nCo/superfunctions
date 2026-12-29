<script lang="ts">
  import { SegmentGroup, Switch } from '@uifn/components-svelte/composed';

  const items = [
    { value: 'list', label: 'List', glyph: '☰' },
    { value: 'map', label: 'Map', glyph: '◎', disabled: true },
    { value: 'grid', label: 'Grid', glyph: '▦' },
  ];
  let checked = $state(false);
  let view = $state<string | null>('list');
  let changes = $state<boolean[]>([]);
  let cancelReset = $state(false);
  let externalChecked = $state(false);
</script>

<form id="composed-choices-form" onreset={(event) => { if (cancelReset) event.preventDefault(); }}>
  <Switch name="alerts" value="yes" label="Alerts" bind:checked onCheckedChange={(next) => changes.push(next)} />
  <SegmentGroup {items} label="View" name="view" iconOnly bind:value={view}>
    {#snippet item(entry)}<span aria-hidden="true">{entry.glyph}</span>{/snippet}
  </SegmentGroup>
  <button type="reset">Reset</button>
</form>
<Switch form="composed-choices-form" label="Reminders" bind:checked={externalChecked} />
<label><input type="checkbox" bind:checked={cancelReset} />Cancel resets</label>
<Switch label="Locked" readOnly defaultChecked onCheckedChange={(next) => changes.push(next)} />
<output data-testid="changes">{JSON.stringify(changes)}</output>
<output data-testid="app">{JSON.stringify([checked, view])}</output>
