<script lang="ts">
  import { Dialog } from '../../lib/index.js';
  import type { SveltePrimitiveRenderPayload } from '../../lib/index.js';

  interface Props {
    withContent?: boolean;
    onBridge?: (bridge: SveltePrimitiveRenderPayload['bridge']) => void;
  }

  let { withContent = false, onBridge }: Props = $props();
</script>

{#snippet root(payload: SveltePrimitiveRenderPayload)}
  {@const rootAction = payload.action}
  {@const _bridge = onBridge?.(payload.bridge)}
  <div use:rootAction={payload.actionParams}>
    {#if withContent}
      <Dialog.Portal>
        <Dialog.Positioner>
          <Dialog.Content data-testid="custom-content">
            <Dialog.Title>Title</Dialog.Title>
          </Dialog.Content>
        </Dialog.Positioner>
      </Dialog.Portal>
    {/if}
  </div>
{/snippet}

<Dialog.Root open modal={false} render={root} />
