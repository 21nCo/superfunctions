<script lang="ts" module>
  import type { ComponentProps, Snippet } from 'svelte';
  import type { DialogPortalProps } from '@uifn/svelte/dialog';
  import type { ComposedRecipeProps, ComposedTriggerProps } from './items.js';

  export interface ComposedDialogProps extends ComposedRecipeProps {
    /** The dialog's heading; it also names the dialog. */
    title: string;
    description?: string;
    /** Whether the dialog is open. Bindable. */
    open?: boolean;
    /** Content of a trigger button that opens the dialog; leave it out to open the dialog only through `open`. */
    trigger?: string | Snippet;
    /** Spread the props on your own button or link. Takes precedence over trigger. */
    triggerControl?: Snippet<[ComposedTriggerProps]>;
    container?: DialogPortalProps['container'];
    /** Accessible name for a trigger without text, such as an icon. */
    triggerLabel?: string;
    /** Accessible name of the close button; `false` leaves the button out. */
    closeLabel?: string | false;
    class?: string;
    onOpenChange?: (open: boolean) => void;
    /** The dialog body. */
    children?: Snippet;
    /** Actions below the body, such as Cancel and Save buttons. */
    footer?: Snippet;
    [key: string]: unknown;
  }
</script>

<script lang="ts">
  import { Dialog } from '../generated/dialog/index.js';
  import TooltipTrigger from './TooltipTrigger.svelte';

  let {
    title,
    description,
    open = $bindable(),
    trigger,
    triggerControl,
    container,
    triggerLabel,
    closeLabel = 'Close',
    size,
    variant,
    density,
    class: className,
    onOpenChange,
    children,
    footer,
    ...rest
  }: ComposedDialogProps = $props();

  const recipe = $derived({ size, variant, density });
  let root = $state<HTMLElement | SVGElement | null>();

  function handleOpenChange(next: boolean): void {
    open = next;
    onOpenChange?.(next);
  }
</script>

<Dialog.Root {...rest} {...recipe} bind:ref={root} open={open ?? false} onOpenChange={handleOpenChange}>
  {#if triggerControl}
    <Dialog.Trigger aria-label={triggerLabel}>
      {#snippet render(payload: ComponentProps<typeof TooltipTrigger>['payload'])}
        <TooltipTrigger {payload} {root} {triggerControl} />
      {/snippet}
    </Dialog.Trigger>
  {:else if trigger !== undefined}
    <Dialog.Trigger {...recipe} type="button" aria-label={triggerLabel}>
      {#if typeof trigger === 'function'}
        {@render trigger()}
      {:else}
        {trigger}
      {/if}
    </Dialog.Trigger>
  {/if}
  <Dialog.Portal {...recipe} {container}>
    <Dialog.Backdrop {...recipe} />
    <Dialog.Positioner {...recipe}>
      <Dialog.Content {...recipe} class={className}>
        <Dialog.Title {...recipe}>{title}</Dialog.Title>
        {#if description}
          <Dialog.Description {...recipe}>{description}</Dialog.Description>
        {/if}
        {@render children?.()}
        {@render footer?.()}
        {#if closeLabel !== false}
          <Dialog.Close {...recipe} type="button" aria-label={closeLabel}>
            <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"></path></svg>
          </Dialog.Close>
        {/if}
      </Dialog.Content>
    </Dialog.Positioner>
  </Dialog.Portal>
</Dialog.Root>
