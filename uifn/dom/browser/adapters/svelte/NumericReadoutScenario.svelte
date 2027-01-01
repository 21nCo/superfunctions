<script lang="ts">
  import { Meter } from '@uifn/components-svelte/meter';
  import { Progress } from '@uifn/components-svelte/progress';
  import { Slider } from '@uifn/components-svelte/slider';
  import { Timer } from '@uifn/components-svelte/timer';

  let value = $state(9);
  const percent = new Intl.NumberFormat('en', { style: 'percent' });
  const timerValue = new Intl.NumberFormat('en', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
</script>

<label>Sample <input type="number" bind:value /></label>

<div id="readouts" data-uifn-theme="light">
  <Progress.Root {value} locale="en">
    <Progress.Label>Files uploaded for the current project and its archive</Progress.Label>
    <Progress.ValueText>{percent.format(value / 100)}</Progress.ValueText>
    <Progress.Track><Progress.Range /></Progress.Track>
  </Progress.Root>
  <Meter.Root {value} locale="en">
    <Meter.Label>Storage in use for the current project and its archive</Meter.Label>
    <Meter.ValueText>{value}</Meter.ValueText>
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
    <Timer.Value>{timerValue.format(value)}</Timer.Value>
    <Timer.Start>Start</Timer.Start>
    <Timer.Pause>Pause</Timer.Pause>
    <Timer.Reset>Reset</Timer.Reset>
  </Timer.Root>
</div>

<style>
  #readouts { display: grid; gap: 1rem; width: 300px; padding: 1rem; }
</style>
