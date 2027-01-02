<script lang="ts">
  import { Slider } from '@uifn/components-svelte/slider';
  import { Timer } from '@uifn/components-svelte/timer';

  let value = $state(9);
</script>

<label>Sample <input type="number" bind:value /></label>

<div id="readouts">
  <Slider.Root value={[value]} max={Math.max(100, value)} locale="en">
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

{#each [false, true] as withUnit}
  <Slider.Root value={[value]} locale="en">
    <div class="slider-header" data-testid={withUnit ? 'slider-header-with-unit' : 'plain-slider-header'}>
      <Slider.Label>Volume</Slider.Label>
      {#if withUnit}
        <Slider.ValueText value={0}><span class="unit">vol</span></Slider.ValueText>
      {:else}
        <Slider.ValueText value={0} />
      {/if}
    </div>
  </Slider.Root>
{/each}

<style>
  #readouts { display: grid; gap: 1rem; width: min(100%, 26rem); box-sizing: border-box; padding: 1rem; }
  .slider-header { grid-column: 1 / -1; line-height: 24px; }
  .unit { color: black; font-size: 12px; }
</style>
