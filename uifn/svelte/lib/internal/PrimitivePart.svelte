<script lang="ts">
  import { getContext, onDestroy, untrack } from 'svelte';
  import { resolveUIFnDefaultPartContent, type UIFnPartProps } from '@uifn/core/parts';
  import PrimitiveElement from './PrimitiveElement.svelte';
  import {
    type AnyRecord,
    type SvelteElementName,
    type SveltePrimitiveBridge,
    type SveltePartBehavior,
    type SveltePrimitiveDefinition,
    type SveltePrimitiveRenderPayload,
  } from './compound.js';
  import {
    createSveltePartAction,
    toSvelteElementProps,
    toSvelteSpreadProps,
    toSvelteUserPartProps,
  } from './props.js';
  import type { SvelteEarlyEditReader } from './early-edits.js';

  interface Props {
    definition: SveltePrimitiveDefinition<any>;
    part: string;
    element: SvelteElementName;
    many: boolean;
    props?: AnyRecord;
    value?: unknown;
    forceMount?: boolean;
    container?: import('@uifn/dom').UIFnPortalTarget;
    children?: import('svelte').Snippet;
    render?: import('svelte').Snippet<[SveltePrimitiveRenderPayload]>;
    ref?: HTMLElement | SVGElement | null;
    behavior?: SveltePartBehavior;
    readEarlyEdit?: SvelteEarlyEditReader;
  }

  let {
    definition,
    part,
    element,
    many,
    props = {},
    value,
    forceMount = false,
    container,
    children,
    render,
    ref = $bindable(null),
    behavior,
    readEarlyEdit,
  }: Props = $props();

  const initialDefinition = untrack(() => definition);
  const initialPart = untrack(() => part);
  const bridge = getContext<SveltePrimitiveBridge<any> | undefined>(initialDefinition.contextKey);
  if (!bridge) {
    throw new TypeError(`${initialDefinition.name}.${initialPart} MUST be rendered inside ${initialDefinition.name}.Root.`);
  }

  // Identifies this part instance's tracked ARIA reference targets across
  // node replacements and value changes; released when the part is destroyed.
  const referenceSource = {};
  // A field's own control part claims the field like a control rendered inside it.
  const claimsField = initialDefinition.fieldRole === 'field' && initialPart === 'control';
  if (claimsField) bridge.claimFieldControl(referenceSource, `${initialDefinition.name}.Control`);
  onDestroy(() => (claimsField ? bridge.releaseFieldControl(referenceSource) : bridge.releaseIdReferenceSource(referenceSource)));

  let epoch = $state(0);
  const userProps = $derived(toSvelteUserPartProps(props));
  const partProps = $derived.by(() => {
    epoch;
    if (many && value === undefined) {
      throw new TypeError(`${initialDefinition.name}.${initialPart} requires a value prop.`);
    }
    const projected = bridge.getPartProps(part, many ? value : undefined, userProps, referenceSource);
    if (!forceMount || projected.hidden === undefined) return projected;
    const forced = { ...projected };
    delete forced.hidden;
    return forced;
  });
  const earlyEditReader = untrack(() => readEarlyEdit);
  const spreadProps = $derived((earlyEditReader ? toSvelteElementProps : toSvelteSpreadProps)(partProps));
  const fallbackContent = $derived.by(() => {
    epoch;
    return children === undefined
      ? resolveUIFnDefaultPartContent(
        initialDefinition.name,
        initialPart,
        bridge.getSnapshot().state,
      )
      : undefined;
  });
  const partBehavior = untrack(() => behavior);
  let mountedNode: HTMLElement | null = null;
  let registeredValue: unknown;
  let registeredContainer: Props['container'];
  let detachBehavior: (() => void) | undefined;
  function unregister(node: HTMLElement) {
    if (bridge?.getElement(initialPart, registeredValue) === node) {
      bridge.registerElement(initialPart, registeredValue, null, registeredContainer);
    }
  }
  const action = createSveltePartAction((node) => {
    detachBehavior?.();
    detachBehavior = undefined;
    if (mountedNode) unregister(mountedNode);
    mountedNode = node as HTMLElement | null;
    if (!mountedNode) return;
    registeredValue = many ? value : undefined;
    registeredContainer = initialPart === 'portal' ? container : undefined;
    bridge.registerElement(initialPart, registeredValue, mountedNode, registeredContainer);
    if (partBehavior && mountedNode) detachBehavior = partBehavior.attach(mountedNode, bridge);
  }, () => bridge.notifyDomCommit(), earlyEditReader && ((node) => (
    // A read-only control can still be ticked until the scripts load; that is not an edit.
    bridge.getSnapshot().state.readOnly ? undefined : earlyEditReader(node)
  )));
  const isSwitchControl = initialDefinition.name === 'Switch' && initialPart === 'control';
  function generatedLabelledBy(params: UIFnPartProps): string | null {
    const reference = params.aria?.labelledby;
    return userProps.aria?.labelledby == null && typeof reference === 'string' ? reference : null;
  }
  function withoutGeneratedLabelledBy(params: UIFnPartProps): UIFnPartProps {
    return generatedLabelledBy(params) === null ? params : { ...params, aria: { ...params.aria, labelledby: undefined } };
  }
  // The snippet owns its name attributes. Apply the fallback only after its node exists.
  const renderAction = isSwitchControl ? (node: HTMLElement, initial: UIFnPartProps = {}) => {
    const attribute = 'aria-labelledby';
    let fallback = untrack(() => generatedLabelledBy(initial));
    let applied: string | null = null;
    const sync = () => {
      const current = node.getAttribute(attribute);
      if (current !== null && current !== applied) {
        applied = null;
        return;
      }
      const next = node.getAttribute('aria-label')?.trim() ? null : fallback;
      if (next !== current) {
        if (next === null) node.removeAttribute(attribute);
        else node.setAttribute(attribute, next);
      }
      applied = next;
    };
    const inner = action(node, untrack(() => withoutGeneratedLabelledBy(initial)));
    // The snippet can update its name without changing the part's projection.
    const observer = new MutationObserver(() => {
      sync();
      bridge.scheduleNameCheck(initialPart);
    });
    observer.observe(node, { attributes: true, attributeFilter: ['aria-label', attribute] });
    sync();
    return {
      update(params: UIFnPartProps = {}) {
        fallback = untrack(() => generatedLabelledBy(params));
        if (applied !== null && params.aria?.labelledby === applied && fallback === null) applied = null;
        inner.update(untrack(() => withoutGeneratedLabelledBy(params)));
        sync();
      },
      destroy() {
        observer.disconnect();
        fallback = null;
        sync();
        inner.destroy();
      },
    };
  } : action;
  $effect(() => {
    const nextValue = many ? value : undefined;
    const nextContainer = initialPart === 'portal' ? container : undefined;
    if (!mountedNode || (Object.is(nextValue, registeredValue) && Object.is(nextContainer, registeredContainer))) return;
    unregister(mountedNode);
    registeredValue = nextValue;
    registeredContainer = nextContainer;
    bridge.registerElement(initialPart, registeredValue, mountedNode, registeredContainer);
  });
  $effect(() => {
    epoch;
    fallbackContent;
    if (partBehavior && mountedNode) untrack(() => partBehavior.update(mountedNode!, bridge));
  });
  const payload = $derived.by((): SveltePrimitiveRenderPayload => {
    epoch;
    return {
      props: isSwitchControl ? toSvelteSpreadProps(withoutGeneratedLabelledBy(partProps)) : spreadProps,
      action: renderAction,
      actionParams: partProps,
      state: bridge.getSnapshot().state,
      actions: bridge.getActions(),
      status: bridge.getStatus(),
      bridge,
    };
  });

  // The field's own control part with an app-supplied id: the label follows it while this part is the control.
  $effect(() => {
    if (!claimsField) return;
    bridge.setFieldControlId(referenceSource, typeof userProps.id === 'string' && typeof partProps.id === 'string' ? partProps.id : null);
  });

  $effect(() => bridge.subscribe(() => {
    untrack(() => {
      epoch += 1;
    });
  }));
</script>

{#if render}
  {@render render(payload)}
{:else}
  <PrimitiveElement {element} {spreadProps} {action} actionParams={partProps} bind:ref>
    {@render children?.()}
    <!-- Svelte drops the whitespace here inside a component, and inline layout such as table columns depends on it. -->
    {' '}
    {#if fallbackContent && typeof fallbackContent === 'object' && fallbackContent.kind === 'svg-path'}
      <path d={fallbackContent.d} fill="currentColor"></path>
    {:else if partBehavior && fallbackContent && typeof fallbackContent === 'object' && fallbackContent.kind === partBehavior.contentKind}
      <partBehavior.Content content={fallbackContent} />
    {:else}
      {fallbackContent ?? ''}
    {/if}
  </PrimitiveElement>
{/if}
