<script lang="ts">
  import { Button } from '../../src/generated/button/index.js';
  import { Checkbox, FileUpload, Tooltip } from '../../src/composed/index.js';

  let { open = $bindable(false), onclick, component = false, swapped = false, removed = false, choice, own = false, describedby }: { open?: boolean; onclick?: () => void; component?: boolean; swapped?: boolean; removed?: boolean; choice?: 'checkbox' | 'button'; own?: boolean; describedby?: string } = $props();
</script>

{#if own}
  <Tooltip content="Opens the guide" openDelay={0} aria-describedby={describedby} bind:open>Guide</Tooltip>
{:else}
<Tooltip content="Opens the guide" openDelay={0} aria-describedby={describedby} bind:open>
  {#snippet trigger(props)}
    {#if removed}
      <span>No guide</span>
    {:else if choice === 'checkbox'}
      <Checkbox label="Guide" {...props} />
    {:else if choice === 'button'}
      <FileUpload label="Guide" {...props} />
    {:else if component}
      <Button.Root type="button" {onclick} {...props}>Guide</Button.Root>
    {:else if swapped}
      <a href="#swapped" {onclick} {...props}>Guide</a>
    {:else}
      <a id="guide" class="app-link" href="#guide" {onclick} {...props}>Guide</a>
    {/if}
  {/snippet}
</Tooltip>
{/if}
<output data-testid="open">{open ? 'open' : 'closed'}</output>
