<script lang="ts">
  import { Tooltip, type ComposedTooltipTriggerProps } from '../../src/composed/index.js';

  let {
    open = $bindable(false), container, custom = false, description, text = 'Copy project link',
  }: { open?: boolean; container?: ShadowRoot; custom?: boolean; description?: string; text?: string } = $props();
</script>

{#snippet content()}{text}{/snippet}
{#snippet customTrigger(props: ComposedTooltipTriggerProps)}
  <button type="button" data-testid="custom-trigger" {...props}>Copy link</button>
{/snippet}
<Tooltip {content} aria-label="Copy link" aria-describedby={description} bind:open arrow {container}
  trigger={custom ? customTrigger : undefined}>
  <svg aria-hidden="true" width="16" height="16"></svg>
</Tooltip>
{#if description}
  <span id="test-copy-target">Project link</span>
  <span id="test-copy-format">Plain text</span>
{/if}
<output data-testid="open">{open ? 'open' : 'closed'}</output>
