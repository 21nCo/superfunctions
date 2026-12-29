<script lang="ts">
  import { Dialog, Menu } from '../../src/composed/index.js';

  let { onsubmit }: { onsubmit: (event: SubmitEvent) => void } = $props();
</script>

<form {onsubmit}>
  <Dialog title="Settings">
    {#snippet triggerControl(props)}<button {...props}>Edit</button>{/snippet}
  </Dialog>
  <Menu items={[{ value: 'copy', label: 'Copy' }]}>
    {#snippet triggerControl(props)}<button {...props}>Actions</button>{/snippet}
  </Menu>
</form>
