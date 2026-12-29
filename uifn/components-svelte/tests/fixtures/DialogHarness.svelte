<script lang="ts">
  import { Dialog, type ComposedDialogProps } from '../../src/composed/index.js';

  let { open = $bindable(false), container }: { open?: boolean; container?: ComposedDialogProps['container'] } = $props();
</script>

<Dialog title="Edit profile" description="Update your details." trigger="Edit" bind:open {container}>
  <p>Body text</p>
  {#snippet footer()}<button type="button" data-testid="save" onclick={() => (open = false)}>Save</button>{/snippet}
</Dialog>
<output data-testid="open">{open ? 'open' : 'closed'}</output>
