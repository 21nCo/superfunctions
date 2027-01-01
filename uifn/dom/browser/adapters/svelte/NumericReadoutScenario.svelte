<script lang="ts">
  import { Meter } from '@uifn/components-svelte/meter';
  import { Pagination } from '@uifn/components-svelte/pagination';
  import { Table } from '@uifn/components-svelte/table';
  import { Progress } from '@uifn/components-svelte/progress';
  import { Slider } from '@uifn/components-svelte/slider';
  import { Timer } from '@uifn/components-svelte/timer';

  let value = $state(9);
  const percent = new Intl.NumberFormat('en', { style: 'percent' });
  const lastPage = $derived(Math.max(1, Math.floor(value)));
</script>

<label>Sample <input type="number" bind:value /></label>

<div id="readouts">
  <Progress.Root {value} locale="en">
    <Progress.Label>Files uploaded for the current project and its archive</Progress.Label>
    <Progress.ValueText>{percent.format(value / 100).replace('%', ' %')}</Progress.ValueText>
    <Progress.Track><Progress.Range /></Progress.Track>
  </Progress.Root>
  <Meter.Root {value} locale="en">
    <Meter.Label>Storage in use for the current project and its archive</Meter.Label>
    <Meter.ValueText>{percent.format(value / 100).replace('%', ' %')}</Meter.ValueText>
    <Meter.Track><Meter.Range /></Meter.Track>
  </Meter.Root>
  <Slider.Root value={[value]} locale="en">
    <Slider.Label>Volume</Slider.Label>
    <Slider.ValueText value={0} />
    <Slider.Control>
      <Slider.Track><Slider.Range /></Slider.Track>
      <Slider.Thumb value={0} />
    </Slider.Control>
  </Slider.Root>
  <Timer.Root duration={120_000} remaining={value * 1000} locale="en">
    <Timer.Value>
      {#snippet render({ props, state, action, actionParams })}
        <time {...props} use:action={actionParams}>{state.displayValue}</time>
      {/snippet}
    </Timer.Value>
    <Timer.Start>Start</Timer.Start>
    <Timer.Pause>Pause</Timer.Pause>
    <Timer.Reset>Reset</Timer.Reset>
  </Timer.Root>
  <Pagination.Root count={lastPage} pageSize={1} page={lastPage}>
    <Pagination.Previous>Previous</Pagination.Previous>
    <Pagination.PageTrigger value={lastPage}>{lastPage}</Pagination.PageTrigger>
    <Pagination.Next>Next</Pagination.Next>
  </Pagination.Root>
  {#each ['auto', 'fixed'] as layout}
    <Table.Root data-testid={layout}>
      <Table.Table style={{ tableLayout: layout }}>
        <colgroup><col style:width={layout === 'fixed' ? '96px' : undefined} /><col /></colgroup>
        <Table.Body>
          <Table.Row value="summary">
            <Table.Cell value="amount" data-numeric>{value}</Table.Cell>
            <Table.Cell value="label">Balance</Table.Cell>
          </Table.Row>
        </Table.Body>
      </Table.Table>
    </Table.Root>
  {/each}
</div>

<style>
  #readouts { display: grid; gap: 1rem; width: min(100%, 26rem); box-sizing: border-box; padding: 1rem; }
</style>
