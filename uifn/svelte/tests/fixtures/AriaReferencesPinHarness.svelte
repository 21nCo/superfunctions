<script lang="ts">
  import { PinInput } from '../../lib/index.js';

  interface Props {
    expanded?: boolean;
  }

  let { expanded = false }: Props = $props();
</script>

<PinInput.Root length={2}>
  {#if expanded}
    <PinInput.Label data-testid="pin-label">Code</PinInput.Label>
  {/if}
  <PinInput.Control>
    <PinInput.Input value={0} data-testid="pin-input-0" />
    {#if expanded}
      <PinInput.Input value={1} data-testid="pin-input-1" />
    {/if}
  </PinInput.Control>
</PinInput.Root>
