<script lang="ts">
  import { Button } from '../../src/generated/button/index.js';
  import { Tooltip } from '../../src/composed/index.js';

  let { open = $bindable(false), onclick, component = false, swapped = false }: { open?: boolean; onclick?: () => void; component?: boolean; swapped?: boolean } = $props();
</script>

<Tooltip content="Opens the guide" openDelay={0} bind:open>
  {#snippet trigger(props)}
    {#if component}
      <Button.Root type="button" {onclick} {...props}>Guide</Button.Root>
    {:else if swapped}
      <a href="#swapped" {onclick} {...props}>Guide</a>
    {:else}
      <a id="guide" class="app-link" href="#guide" {onclick} {...props}>Guide</a>
    {/if}
  {/snippet}
</Tooltip>
<output data-testid="open">{open ? 'open' : 'closed'}</output>
