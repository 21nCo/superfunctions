<script lang="ts">
  import { Dialog } from '../../lib/index.js';

  interface Props {
    container: HTMLElement;
    open?: boolean;
  }

  let { container, open = false }: Props = $props();
</script>

<Dialog.Root {open} modal={false} environment={{ scopeId: 'detached', hydrationSeed: 'detached' }}>
  <Dialog.Trigger data-testid="detached-trigger">Open</Dialog.Trigger>
  <Dialog.Portal {container}>
    <Dialog.Positioner>
      <Dialog.Content data-testid="detached-content">
        <Dialog.Title data-testid="detached-title">Edit item</Dialog.Title>
      </Dialog.Content>
    </Dialog.Positioner>
  </Dialog.Portal>
</Dialog.Root>
