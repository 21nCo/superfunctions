<script lang="ts">
  import type { UIFnEnvironment } from '@uifn/core/environment';
  import { Switch } from '../../lib/index.js';

  interface Props {
    label?: 'before' | 'after';
    ariaLabel?: string;
    ariaLabelledby?: string;
    customRenderer?: boolean;
    environment?: UIFnEnvironment;
  }

  let { label, ariaLabel, ariaLabelledby, customRenderer = false, environment }: Props = $props();
</script>

<Switch.Root {environment}>
  {#if label === 'before'}<Switch.Label data-testid="label">Notify me</Switch.Label>{/if}
  <Switch.HiddenInput />
  {#if customRenderer}
    <Switch.Control>
      {#snippet render(payload)}
        <button {...payload.props} use:payload.action={payload.actionParams} aria-label="Notify me"></button>
      {/snippet}
    </Switch.Control>
  {:else}
    <Switch.Control aria-label={ariaLabel} aria-labelledby={ariaLabelledby}><Switch.Thumb /></Switch.Control>
  {/if}
  {#if label === 'after'}<Switch.Label data-testid="label">Notify me</Switch.Label>{/if}
</Switch.Root>
