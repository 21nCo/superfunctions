<script lang="ts">
  import { Dialog } from '../../src/composed/index.js';

  let { open = $bindable(false) }: { open?: boolean } = $props();
</script>

<Dialog title="Edit profile" description="Update your details." trigger="Edit" bind:open>
  <p>Body text</p>
  {#snippet footer()}<button type="button" data-testid="save" onclick={() => (open = false)}>Save</button>{/snippet}
</Dialog>
<output data-testid="open">{open ? 'open' : 'closed'}</output>
