<script lang="ts">
  import { Dialog } from '../../lib/index.js';
  import type { SveltePrimitiveRenderPayload } from '../../lib/index.js';

  interface Props {
    asLink?: boolean;
    withContent?: boolean;
    onBridge?: (bridge: SveltePrimitiveRenderPayload['bridge']) => void;
  }

  let { asLink = false, withContent = false, onBridge }: Props = $props();
</script>

{#snippet trigger(payload: SveltePrimitiveRenderPayload)}
  {@const triggerAction = payload.action}
  {@const _bridge = onBridge?.(payload.bridge)}
  {#if asLink}
    <a href="#dialog" {...payload.props} use:triggerAction={payload.actionParams} data-testid="swapped-trigger">Open</a>
  {:else}
    <button {...payload.props} use:triggerAction={payload.actionParams} data-testid="swapped-trigger">Open</button>
  {/if}
{/snippet}

<Dialog.Root open modal={false}>
  <Dialog.Trigger render={trigger} />
  {#if withContent}
    <Dialog.Portal>
      <Dialog.Positioner>
        <Dialog.Content data-testid="swapped-content">
          <Dialog.Title>Title</Dialog.Title>
        </Dialog.Content>
      </Dialog.Positioner>
    </Dialog.Portal>
  {/if}
</Dialog.Root>
