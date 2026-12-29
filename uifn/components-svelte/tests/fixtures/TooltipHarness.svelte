<script lang="ts">
  import { Tooltip } from '../../src/composed/index.js';

  let { open = $bindable(false), container }: { open?: boolean; container?: ShadowRoot } = $props();
</script>

<Tooltip content="Copy project link" aria-label="Copy link" bind:open arrow {container}>
  <svg aria-hidden="true" width="16" height="16"></svg>
</Tooltip>
<output data-testid="open">{open ? 'open' : 'closed'}</output>
