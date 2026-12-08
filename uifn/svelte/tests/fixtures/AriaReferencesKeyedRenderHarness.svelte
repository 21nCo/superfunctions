<script lang="ts">
  import { Dialog } from '../../lib/index.js';
  import type { SveltePrimitiveRenderPayload } from '../../lib/index.js';

  interface Props {
    onMount: () => void;
  }

  let { onMount }: Props = $props();

  function counted(_node: HTMLElement) {
    onMount();
  }
</script>

{#snippet keyedTrigger(payload: SveltePrimitiveRenderPayload)}
  {@const triggerAction = payload.action}
  {#key payload.props}
    <button {...payload.props} use:triggerAction={payload.actionParams} use:counted data-testid="keyed-trigger">Open</button>
  {/key}
{/snippet}

<Dialog.Root>
  <Dialog.Trigger render={keyedTrigger} />
</Dialog.Root>
