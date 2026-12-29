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

  type Payload = Parameters<NonNullable<ComponentProps<typeof TooltipTrigger>['render']>>[0];

  let { payload, root, trigger, describedby }: {
    /** What Tooltip.Trigger gives to a custom renderer. */
    payload: Payload;
    root: HTMLElement | SVGElement | null | undefined;
    trigger: Snippet<[ComposedTooltipTriggerProps]>;
    /** Ids of the app's own text, given before the tooltip's id. */
    describedby: string | undefined;
  } = $props();

  const marker = $props.id();
  const bridge = $derived(payload.bridge);

  // The link or button keeps its own id, class, role and type: only what the tooltip needs is added.
  const triggerProps = $derived({
    'data-uifn-tooltip-trigger': marker,
    ...Object.fromEntries(Object.entries(payload.props).filter(([name]) => name.startsWith('aria-'))),
    ...(describedby ? { 'aria-describedby': [describedby, payload.props['aria-describedby']].filter(Boolean).join(' ') } : {}),
    ...Object.fromEntries(Object.entries(payload.actionParams.on ?? {}).map(([name, handler]) => [`on${name}`, (event: Event) => {
      handler?.(event as never);
      payload.bridge.notifyDomCommit();
    }])),
  } as ComposedTooltipTriggerProps);

  // The popup is placed against this element. The app can replace or remove it at any time, also while the popup is open.
  $effect(() => {
    if (!root) return;
    const container = root;
    const owner = bridge;
    let control: HTMLElement | null = null;
    const register = () => {
      // Compared as text: an app's own id prefix can hold characters that a selector cannot.
      const next = [...container.querySelectorAll<HTMLElement>('[data-uifn-tooltip-trigger]')]
        .find((element) => element.dataset.uifnTooltipTrigger === marker) ?? null;
      if (next === control) return;
      control = next;
      owner.registerElement('trigger', undefined, control);
    };
    register();
    const observer = new MutationObserver(register);
    observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-uifn-tooltip-trigger'] });
    return () => {
      observer.disconnect();
      if (control && owner.getElement('trigger') === control) owner.registerElement('trigger', undefined, null);
    };
  });
</script>

{@render trigger(triggerProps)}
