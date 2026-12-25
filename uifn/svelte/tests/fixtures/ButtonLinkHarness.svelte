<script lang="ts">
  import { Button as HeadlessButton } from '../../lib/index.js';

  /** `rendered` draws the element through the render snippet; the styled components' tests pass their Button. */
  let { Button = HeadlessButton, rendered = false, ...props }: Record<string, any> = $props();
</script>

{#if rendered}
  <Button.Root {...props}>
    {#snippet render({ props: attributes, action, actionParams }: any)}<a {...attributes} use:action={actionParams}>Open</a>{/snippet}
  </Button.Root>
{:else}
  <Button.Root {...props}><Button.Label>Open</Button.Label></Button.Root>
{/if}
