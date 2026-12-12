<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { ComposedRecipeProps } from './items.js';

  export interface ComposedTooltipProps extends ComposedRecipeProps {
    /** The tooltip text, or a snippet for richer content. */
    content: string | Snippet;
    /** Whether the tooltip is shown. Bindable. */
    open?: boolean;
    /** Accessible name for a trigger without text, such as an icon button. */
    'aria-label'?: string;
    /** Draws an arrow pointing at the trigger. */
    arrow?: boolean;
    disabled?: boolean;
    class?: string;
    onOpenChange?: (open: boolean) => void;
    /** The trigger button's content. */
    children?: Snippet;
    [key: string]: unknown;
  }
</script>

<script lang="ts">
  import { Tooltip } from '../generated/tooltip/index.js';

  let {
    content,
    open = $bindable(),
    'aria-label': ariaLabel,
    arrow = false,
    size,
    variant,
    density,
    class: className,
    onOpenChange,
    children,
    ...rest
  }: ComposedTooltipProps = $props();

  const recipe = $derived({ size, variant, density });

  function handleOpenChange(next: boolean): void {
    open = next;
    onOpenChange?.(next);
  }
</script>

<Tooltip.Root {...rest} {...recipe} open={open ?? false} onOpenChange={handleOpenChange}>
  <Tooltip.Trigger {...recipe} type="button" aria-label={ariaLabel}>
    {@render children?.()}
  </Tooltip.Trigger>
  <Tooltip.Positioner {...recipe}>
    <Tooltip.Content {...recipe} class={className}>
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
</Tooltip.Root>
