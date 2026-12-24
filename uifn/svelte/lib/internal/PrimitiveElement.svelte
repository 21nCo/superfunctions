<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { UIFnPartProps } from '@uifn/core/parts';
  import type { SvelteElementName } from './compound.js';
  import type { createSveltePartAction } from './props.js';

  interface Props {
    element: SvelteElementName;
    spreadProps: Record<string, unknown>;
    action: ReturnType<typeof createSveltePartAction>;
    actionParams: UIFnPartProps;
    children?: Snippet;
    ref?: HTMLElement | SVGElement | null;
  }

  let { element, spreadProps, action, actionParams, children, ref = $bindable(null) }: Props = $props();
  // Textareas are not void elements, but their value comes from native properties, not hydration markers.
  const childless = $derived(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'textarea', 'track', 'wbr'].includes(element));
</script>

{#if childless}
  <svelte:element this={element} {...spreadProps} use:action={actionParams} bind:this={ref} />
{:else}
  <svelte:element this={element} {...spreadProps} use:action={actionParams} bind:this={ref}>
    {@render children?.()}
  </svelte:element>
{/if}
