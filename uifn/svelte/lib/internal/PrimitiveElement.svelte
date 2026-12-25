<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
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
  const childless = $derived(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'].includes(element));
  // A textarea's text is its content. It is set once: afterwards the part action writes the live value.
  const text = untrack(() => {
    const initial = String(spreadProps.value ?? spreadProps.defaultValue ?? '');
    // The HTML parser drops a line break right after the opening tag.
    return typeof globalThis.document === 'undefined' && /^[\r\n]/.test(initial) ? `\n${initial}` : initial;
  });
  const textareaProps = $derived.by(() => {
    const { value: _value, defaultValue: _defaultValue, ...rest } = spreadProps;
    return rest;
  });
</script>

{#if childless}
  <svelte:element this={element} {...spreadProps} use:action={actionParams} bind:this={ref} />
{:else if element === 'textarea'}
  <svelte:element this={element} {...textareaProps} use:action={actionParams} bind:this={ref}>{text}</svelte:element>
{:else}
  <svelte:element this={element} {...spreadProps} use:action={actionParams} bind:this={ref}>
    {@render children?.()}
  </svelte:element>
{/if}
