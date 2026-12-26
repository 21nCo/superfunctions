<script lang="ts" module>
  import type { HTMLAttributes } from 'svelte/elements';

  /** Spread on the app's own link or button, or on a component that passes attributes and events to one. */
  export type ComposedTooltipTriggerProps = Pick<
    HTMLAttributes<HTMLElement>,
    'aria-describedby' | 'aria-label' | 'onpointerenter' | 'onpointerleave' | 'onfocus' | 'onblur' | 'onkeydown'
  >;
</script>

<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte';
  import type { TooltipTrigger } from '@uifn/svelte/tooltip';

  type Payload = Parameters<NonNullable<ComponentProps<typeof TooltipTrigger>['render']>>[0];

  let { payload, root, open, trigger }: {
    /** What Tooltip.Trigger gives to a custom renderer. */
    payload: Payload;
    root: HTMLElement | SVGElement | null | undefined;
    open: boolean;
    trigger: Snippet<[ComposedTooltipTriggerProps]>;
  } = $props();

  const marker = $props.id();

  // The link or button keeps its own id, class, role and type: only what the tooltip needs is added.
  const triggerProps = $derived({
    'data-uifn-tooltip-trigger': marker,
    ...Object.fromEntries(Object.entries(payload.props).filter(([name]) => name.startsWith('aria-'))),
    ...Object.fromEntries(Object.entries(payload.actionParams.on ?? {}).map(([name, handler]) => [`on${name}`, (event: Event) => {
      handler?.(event as never);
      payload.bridge.notifyDomCommit();
    }])),
  } as ComposedTooltipTriggerProps);

  // The popup is placed against this element. Looked up again on opening, because the app can have replaced it.
  $effect(() => {
    void open;
    payload.bridge.registerElement('trigger', undefined, root?.querySelector<HTMLElement>(`[data-uifn-tooltip-trigger="${marker}"]`) ?? null);
  });
</script>

{@render trigger(triggerProps)}
