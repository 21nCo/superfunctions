<script lang="ts" module>
  import type { TooltipPositionerProps, TooltipRootProps, TooltipTriggerProps } from '@uifn/svelte/tooltip';
  import type { ComposedRecipeProps } from './items.js';

  /**
   * Mount once per document. Put plain text in data-uifn-tip on any light DOM element.
   * Anchors inside shadow roots are unsupported. Optional data-uifn-tip-keys adds a
   * keyboard hint and data-uifn-tip-side overrides the default side.
   */
  export interface ComposedTooltipLayerProps extends ComposedRecipeProps {
    /** Hover delay in milliseconds (700). Keyboard focus opens immediately. */
    openDelay?: number;
    /** Time in milliseconds after leaving a tip when a neighbour opens immediately (300). */
    skipDelay?: number;
    side?: TooltipRootProps['side'];
    /** Portal target for the shared bubble. */
    container?: TooltipPositionerProps['container'];
    /** Applied to Tooltip.Content. */
    class?: string;
  }
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { Tooltip } from '../generated/tooltip/index.js';
  import { describeAnchor, mountTooltipLayer, type LayerTip } from './tooltip-layer.js';

  let {
    openDelay = 700, skipDelay = 300, side = 'bottom', container,
    class: className, size, variant, density,
  }: ComposedTooltipLayerProps = $props();

  const recipe = $derived({ size, variant, density });
  let layer: ReturnType<typeof mountTooltipLayer>;
  let tip = $state.raw<LayerTip | null>(null);
  const anchor = $derived(tip?.anchor);
  const placement = $derived(tip?.side ?? side);
  let bubble = $state<HTMLElement | SVGElement | null>();
  let content = $state<HTMLElement | SVGElement | null>();

  onMount(() => {
    layer = mountTooltipLayer({
      get openDelay() { return openDelay; },
      get skipDelay() { return skipDelay; },
      get bubble() { return bubble; },
      render(next) { tip = next; },
    });
    return () => layer?.destroy();
  });

  // Register the actual trigger so positioning, modal isolation and dismissal share its ownership.
  type Payload = Parameters<NonNullable<TooltipTriggerProps['render']>>[0];
  function register(_node: HTMLElement, bridge: Payload['bridge']) {
    $effect(() => {
      // The bridge types triggers as HTML buttons. Positioning only needs an Element, including SVG.
      if (anchor) bridge.registerElement('trigger', undefined, anchor as HTMLElement);
    });
  }

  $effect(() => {
    if (!anchor || !bubble || !content || !tip) return;
    const trigger = anchor;
    const positioner = bubble;
    const tooltip = content;
    const description = trigger.ownerDocument.createElement('span');
    description.id = `${tooltip.id}-description`;
    description.hidden = true;
    description.textContent = tip.keys ? `${tip.text} ${tip.keys}` : tip.text;
    let clear = () => {};
    let describedBy = '';
    const sync = () => {
      observer.disconnect();
      if (positioner.parentNode) observer.observe(positioner.parentNode, { childList: true });
      const separate = trigger.getRootNode() !== tooltip.getRootNode();
      const id = separate ? description.id : tooltip.id;
      if (id === describedBy) return;
      clear();
      if (separate) trigger.ownerDocument.body.append(description);
      else description.remove();
      describedBy = id;
      clear = describeAnchor(trigger, id);
    };
    const observer = new MutationObserver(sync);
    sync();
    return () => {
      observer.disconnect();
      clear();
      description.remove();
    };
  });

  $effect(() => {
    if (!bubble) return;
    const positioner = bubble;
    const observer = new MutationObserver(() => {
      if (positioner.hasAttribute('data-reference-hidden')) layer?.close();
    });
    observer.observe(positioner, { attributeFilter: ['data-reference-hidden'] });
    return () => observer.disconnect();
  });
</script>

{#if tip}
  {@const active = tip}
  <!-- The controller reads its placement at creation. Moving between anchors on the same side reuses it. -->
  {#key placement}
    <Tooltip.Root {...recipe} open {placement} style="display: contents" onOpenChange={(next: boolean) => { if (!next) layer?.close(); }}>
      <Tooltip.Trigger>
        {#snippet render(payload: Payload)}
          <Tooltip.Positioner {...recipe} {container} bind:ref={bubble} data-uifn-tooltip-layer="">
            <Tooltip.Content {...recipe} bind:ref={content} class={className}>
              <span use:register={payload.bridge}>{active.text}{#if active.keys} <kbd>{active.keys}</kbd>{/if}</span>
            </Tooltip.Content>
          </Tooltip.Positioner>
        {/snippet}
      </Tooltip.Trigger>
    </Tooltip.Root>
  {/key}
{/if}
