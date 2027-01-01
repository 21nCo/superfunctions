<script lang="ts">
  import { Slider } from '@uifn/components-svelte/slider';
  import { Timer } from '@uifn/components-svelte/timer';

  let value = $state(9);
</script>

<label>Sample <input type="number" bind:value /></label>

<div id="readouts">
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
</div>

<style>
  #readouts { display: grid; gap: 1rem; width: min(100%, 26rem); box-sizing: border-box; padding: 1rem; }
</style>
