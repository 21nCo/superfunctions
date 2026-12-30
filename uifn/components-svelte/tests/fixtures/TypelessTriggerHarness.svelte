<script lang="ts">
  import { Dialog, Menu } from '../../src/composed/index.js';
  import PassThroughButton from './PassThroughButton.svelte';

  let { onsubmit }: { onsubmit: (event: SubmitEvent) => void } = $props();
</script>

<form {onsubmit}>
  <Dialog title="Settings">
    {#snippet triggerControl(props)}<button {...props}>Edit</button>{/snippet}
  </Dialog>
  <Menu items={[{ value: 'copy', label: 'Copy' }]}>
    {#snippet triggerControl(props)}<button {...props}>Actions</button>{/snippet}
  </Menu>
  <Dialog title="Profile">
    {#snippet triggerControl(props)}<PassThroughButton {...props}>Edit profile</PassThroughButton>{/snippet}
  </Dialog>
  <Menu items={[{ value: 'copy', label: 'Copy' }]}>
    {#snippet triggerControl(props)}<PassThroughButton {...props}>More actions</PassThroughButton>{/snippet}
  </Menu>
</form>
