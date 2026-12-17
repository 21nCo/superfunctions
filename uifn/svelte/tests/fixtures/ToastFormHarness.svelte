<script lang="ts">
  import { Toast } from '../../lib/index.js';

  interface Props {
    onsubmit?: (event: SubmitEvent) => void;
  }

  let { onsubmit }: Props = $props();
  const toasts = [{ id: 'a', title: 'Saved', duration: null }];
</script>

<form data-testid="form" onsubmit={(event) => { event.preventDefault(); onsubmit?.(event); }}>
  <Toast.Viewport {toasts}>
    <Toast.Root value="a">
      <Toast.Title value="a">Saved</Toast.Title>
      <Toast.Action value="a">Undo</Toast.Action>
      <Toast.Close value="a">Close</Toast.Close>
    </Toast.Root>
  </Toast.Viewport>
</form>
