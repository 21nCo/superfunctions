<script lang="ts">
  import { Dialog, Field, SegmentGroup, Toast } from '../../lib/index.js';

  interface Props {
    withDescriptions?: boolean;
    withSegmentLabel?: boolean;
    segmentAriaLabel?: string;
    dialogDescribedBy?: string;
    dialogAriaLabel?: string;
  }

  let {
    withDescriptions = false,
    withSegmentLabel = false,
    segmentAriaLabel,
    dialogDescribedBy,
    dialogAriaLabel,
  }: Props = $props();

  const toasts = [{ id: 'saved', title: 'Saved' }];
</script>

<p id="app-help">Help text owned by the app</p>

<Dialog.Root open environment={{ scopeId: 'd1', hydrationSeed: 'd1' }}>
  <Dialog.Portal>
    <Dialog.Positioner>
      <Dialog.Content data-testid="dialog-content" aria-describedby={dialogDescribedBy} aria-label={dialogAriaLabel}>
        <Dialog.Title>Edit item</Dialog.Title>
        {#if withDescriptions}
          <Dialog.Description data-testid="dialog-description">Change the item name.</Dialog.Description>
        {/if}
      </Dialog.Content>
    </Dialog.Positioner>
  </Dialog.Portal>
</Dialog.Root>

<SegmentGroup.Root value="a" data-testid="segment-root" aria-label={segmentAriaLabel}>
  {#if withSegmentLabel}
    <SegmentGroup.Label data-testid="segment-label">Kind</SegmentGroup.Label>
  {/if}
  <SegmentGroup.Item value="a"><SegmentGroup.ItemText value="a">A</SegmentGroup.ItemText></SegmentGroup.Item>
  <SegmentGroup.Item value="b"><SegmentGroup.ItemText value="b">B</SegmentGroup.ItemText></SegmentGroup.Item>
</SegmentGroup.Root>

<Toast.Viewport {toasts} duration={0}>
  <Toast.Root value="saved" data-testid="toast-root">
    <Toast.Title value="saved">Saved</Toast.Title>
    {#if withDescriptions}
      <Toast.Description value="saved" data-testid="toast-description">Your changes are stored.</Toast.Description>
    {/if}
  </Toast.Root>
</Toast.Viewport>

<Field.Root>
  <Field.Label>Name</Field.Label>
  <Field.Control data-testid="field-control" />
  {#if withDescriptions}
    <Field.Description data-testid="field-description">Shown on your profile.</Field.Description>
  {/if}
</Field.Root>
