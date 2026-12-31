<script lang="ts" module>
  import type { ComponentProps, Snippet } from 'svelte';
  import type { TooltipPositionerProps } from '@uifn/svelte/tooltip';
  import type { ComposedRecipeProps } from './items.js';
  import type { ComposedTooltipTriggerProps } from './TooltipTrigger.svelte';

  export interface ComposedTooltipProps extends ComposedRecipeProps {
    /** The tooltip text, or a snippet for richer content. */
    content: string | Snippet;
    container?: TooltipPositionerProps['container'];
    /** Whether the tooltip is shown. Bindable. */
    open?: boolean;
    /** Accessible name for a trigger without text, such as an icon button. */
    'aria-label'?: string;
    /** Ids of the app's own text that explains the control. They stay beside the tooltip's own id while it is open. */
    'aria-describedby'?: string;
    /** Draws an arrow pointing at the trigger. */
    arrow?: boolean;
    disabled?: boolean;
    class?: string;
    onOpenChange?: (open: boolean) => void;
    /** The content of the button the tooltip makes. */
    children?: Snippet;
    /** The app's own link or button, in place of that button: spread the given props on it. */
    trigger?: Snippet<[ComposedTooltipTriggerProps]>;
    [key: string]: unknown;
  }
</script>

<script lang="ts">
  import { Tooltip } from '../generated/tooltip/index.js';
  import TooltipTrigger from './TooltipTrigger.svelte';

  let {
    content,
    container,
    open = $bindable(),
    'aria-label': ariaLabel,
    'aria-describedby': ariaDescribedby,
    arrow = false,
    size,
    variant,
    density,
    class: className,
    onOpenChange,
    children,
    trigger,
    ...rest
  }: ComposedTooltipProps = $props();

  const recipe = $derived({ size, variant, density });
  let root = $state<HTMLElement | SVGElement | null>();

  let bubble = $state<HTMLElement | SVGElement | null>();
  let description = $state<string | null>(null);
  let descriptionId = $state<string>();

  $effect(() => {
    const origin = root;
    const tooltip = bubble;
    if (!origin || !tooltip || !open) {
      description = null;
      return;
    }
    const sync = () => {
      descriptionId = tooltip.id;
      description = origin.getRootNode() === tooltip.getRootNode() ? null : tooltip.textContent;
    };
    const observer = new MutationObserver(sync);
    observer.observe(origin, { childList: true, subtree: true });
    observer.observe(tooltip, { childList: true, subtree: true, characterData: true, attributeFilter: ['id'] });
    sync();
    return () => observer.disconnect();
  });

  function handleOpenChange(next: boolean): void {
    open = next;
    onOpenChange?.(next);
  }
</script>

<Tooltip.Root {...rest} {...recipe} bind:ref={root} open={open ?? false} onOpenChange={handleOpenChange}>
  <!-- This outer part makes no element: it gives the generated reference to the tooltip, also on the server. -->
  <Tooltip.Trigger aria-label={ariaLabel}>
    {#snippet render(payload: ComponentProps<typeof TooltipTrigger>['payload'])}
      {#if trigger}
        <TooltipTrigger {payload} {root} {trigger} describedby={ariaDescribedby} />
      {:else}
        <!-- An own description replaces the generated one, so both ids go in together. -->
        <Tooltip.Trigger
          {...recipe}
          type="button"
          aria-label={ariaLabel}
          aria-describedby={[ariaDescribedby, payload.props['aria-describedby']].filter(Boolean).join(' ') || undefined}
        >
          {@render children?.()}
        </Tooltip.Trigger>
      {/if}
    {/snippet}
  </Tooltip.Trigger>
  <Tooltip.Positioner {...recipe} {container}>
    <Tooltip.Content {...recipe} bind:ref={bubble} class={className}>
      {#if typeof content === 'function'}
        {@render content()}
      {:else}
        {content}
      {/if}
      {#if arrow}
        <Tooltip.Arrow {...recipe} />
      {/if}
    </Tooltip.Content>
  </Tooltip.Positioner>
  {#if description !== null}<span hidden id={descriptionId}>{description}</span>{/if}
</Tooltip.Root>
