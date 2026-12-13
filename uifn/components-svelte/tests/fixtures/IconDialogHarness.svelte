<script lang="ts">
  import { Dialog } from '../../src/composed/index.js';
</script>

{#snippet icon()}<svg aria-hidden="true" width="16" height="16"></svg>{/snippet}
<Dialog title="Settings" trigger={icon} triggerLabel="Open settings">Body</Dialog>
