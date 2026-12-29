<script lang="ts">
  import { Dialog, type ComposedDialogProps } from '../../src/composed/index.js';

  let { open = $bindable(false), container, title = 'Edit profile' }: {
    open?: boolean; container?: ComposedDialogProps['container']; title?: string;
  } = $props();
</script>

<Dialog {title} data-test-title={title} description="Update your details." trigger="Edit" bind:open {container}>
  <p>Body text</p>
  {#snippet footer()}<button type="button" data-testid="save" onclick={() => (open = false)}>Save</button>{/snippet}
</Dialog>
<output data-testid="open">{open ? 'open' : 'closed'}</output>
