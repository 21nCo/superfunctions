<script lang="ts">
  import type { UIFnEnvironment } from '@uifn/core/environment';
  import { Switch } from '../../lib/index.js';

  interface Props {
    label?: 'before' | 'after';
    ariaLabel?: string;
    ariaLabelledby?: string;
    customRenderer?: boolean;
    nativeLabelText?: string;
    externalLabelText?: string;
    withHiddenInput?: boolean;
    environment?: UIFnEnvironment;
  }

  let {
    label, ariaLabel, ariaLabelledby, customRenderer = false, nativeLabelText, externalLabelText,
    withHiddenInput = true, environment,
  }: Props = $props();
  let hiddenInputMounted = $state(false);
  /** Mounts the hidden input from local state, so that no prop of another part changes with it. */
  export function mountHiddenInput(): void { hiddenInputMounted = true; }
  let control = $state<HTMLElement | SVGElement | null>(null);
  /** The element an app reaches through `bind:ref`. */
  export function controlElement(): HTMLElement | SVGElement | null { return control; }
</script>

{#if externalLabelText}<label for={control?.id}>{externalLabelText}</label>{/if}
<Switch.Root {environment}>
  {nativeLabelText}
  {#if label === 'before'}<Switch.Label data-testid="label">Notify me</Switch.Label>{/if}
  {#if withHiddenInput || hiddenInputMounted}<Switch.HiddenInput />{/if}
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
