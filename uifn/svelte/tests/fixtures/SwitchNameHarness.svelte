<script lang="ts">
  import { Switch } from '../../lib/index.js';

  interface Props {
    label?: 'before' | 'after';
    ariaLabel?: string;
    ariaLabelledby?: string;
    customRenderer?: boolean;
  }

  let { label, ariaLabel, ariaLabelledby, customRenderer = false }: Props = $props();
  let control = $state<HTMLElement | SVGElement | null>(null);
  /** The element an app reaches through `bind:ref`. */
  export function controlElement(): HTMLElement | SVGElement | null { return control; }
</script>

<Switch.Root>
  {#if label === 'before'}<Switch.Label data-testid="label">Notify me</Switch.Label>{/if}
  <Switch.HiddenInput />
  {#if customRenderer}
    <Switch.Control>
      {#snippet render(payload)}
        <button {...payload.props} use:payload.action={payload.actionParams} aria-label={ariaLabel} aria-labelledby={ariaLabelledby}></button>
      {/snippet}
    </Switch.Control>
  {:else}
    <Switch.Control bind:ref={control} aria-label={ariaLabel} aria-labelledby={ariaLabelledby}><Switch.Thumb /></Switch.Control>
  {/if}
  {#if label === 'after'}<Switch.Label data-testid="label">Notify me</Switch.Label>{/if}
</Switch.Root>
