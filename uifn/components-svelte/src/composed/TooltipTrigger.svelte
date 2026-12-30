<script lang="ts" module>
  import type { HTMLAttributes } from 'svelte/elements';

  /** Spread on the app's own link or button, or on a component that passes attributes and events to one. */
  export type ComposedTooltipTriggerProps = Pick<
    HTMLAttributes<HTMLElement>,
    'aria-describedby' | 'aria-label' | 'onpointerenter' | 'onpointerleave' | 'onfocus' | 'onblur' | 'onkeydown'
  > & {
    /** Marks the element that the tooltip is placed against. */
    'data-uifn-tooltip-trigger': string;
  };
</script>

<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte';
  import type { TooltipTrigger } from '@uifn/svelte/tooltip';
  import type { ComposedTriggerProps } from './items.js';

  type Payload = Parameters<NonNullable<ComponentProps<typeof TooltipTrigger>['render']>>[0];

  let { payload, root, trigger, triggerControl, describedby }: {
    /** What the headless trigger gives to a custom renderer. */
    payload: Payload;
    root: HTMLElement | SVGElement | null | undefined;
    trigger?: Snippet<[ComposedTooltipTriggerProps]>;
    triggerControl?: Snippet<[ComposedTriggerProps]>;
    /** Ids of the app's own text, given before the tooltip's id. */
    describedby?: string;
  } = $props();

  const marker = $props.id();
  const attribute = $derived(triggerControl ? 'data-uifn-trigger-control' : 'data-uifn-tooltip-trigger');
  const bridge = $derived(payload.bridge);

  // The link or button keeps its own id, class, role and type.
  const triggerProps = $derived({
    ...Object.fromEntries(Object.entries(payload.props).filter(([name]) => name.startsWith('aria-'))),
    ...(describedby ? { 'aria-describedby': [describedby, payload.props['aria-describedby']].filter(Boolean).join(' ') } : {}),
    ...Object.fromEntries(Object.entries(payload.actionParams.on ?? {}).map(([name, handler]) => [`on${name}`, (event: Event) => {
      if (triggerControl && name === 'click') {
        if (event.defaultPrevented) return;
        // A link can supply a fallback address before hydration.
        if ((event.currentTarget as Element)?.localName === 'a') event.preventDefault();
      }
      handler?.(event as never);
      payload.bridge.notifyDomCommit();
    }])),
  });

  // The popup is placed against this element. The app can replace or remove it at any time, also while the popup is open.
  $effect(() => {
    if (!root) return;
    const container = root;
    const owner = bridge;
    const name = attribute;
    let control: HTMLElement | null = null;
    const register = () => {
      // Compared as text: an app's own id prefix can hold characters that a selector cannot.
      const next = [...container.querySelectorAll<HTMLElement>(`[${name}]`)]
        .find((element) => element.getAttribute(name) === marker) ?? null;
      // A button without a type would also submit the form around it. An app's component that passes on an undefined type removes it at each change.
      if (name === 'data-uifn-trigger-control' && next?.localName === 'button' && !next.hasAttribute('type')) next.setAttribute('type', 'button');
      if (next === control) return;
      control = next;
      owner.registerElement('trigger', undefined, control);
    };
    register();
    const observer = new MutationObserver(register);
    observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: [name, 'type'] });
    return () => {
      observer.disconnect();
      if (control && owner.getElement('trigger') === control) owner.registerElement('trigger', undefined, null);
    };
  });
</script>

{#if triggerControl}
  {@render triggerControl({ ...triggerProps, 'data-uifn-trigger-control': marker })}
{:else}
  {@render trigger?.({ ...triggerProps, 'data-uifn-tooltip-trigger': marker })}
{/if}
