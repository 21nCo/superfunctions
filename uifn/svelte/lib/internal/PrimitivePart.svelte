<script lang="ts">
  import { DEV } from 'esm-env';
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
  const isSwitchLabel = initialDefinition.name === 'Switch' && initialPart === 'label';
  // The id reference a snippet's element gets only while the app writes none itself: the label's id
  // on the control, and the control's id on the label, so that a native label toggles the switch.
  const attribute = isSwitchLabel ? 'for' : 'aria-labelledby';
  function referenceOf(params: UIFnPartProps): unknown {
    return isSwitchLabel ? params.attributes?.for : params.aria?.labelledby;
  }
  function generatedReference(params: UIFnPartProps): string | null {
    const reference = referenceOf(params);
    if (isSwitchLabel) return reference == null ? bridge!.getPartId('control') ?? null : null;
    return userProps.aria?.labelledby == null && typeof reference === 'string' ? reference : null;
  }
  // Only the control's projection carries its generated reference; the default label span shows none.
  function withoutGeneratedReference(params: UIFnPartProps): UIFnPartProps {
    if (isSwitchLabel || generatedReference(params) === null) return params;
    return { ...params, aria: { ...params.aria, labelledby: undefined } };
  }
  function renderedProps(): Record<string, unknown> {
    if (isSwitchControl) return toSvelteSpreadProps(withoutGeneratedReference(partProps));
    const reference = isSwitchLabel ? generatedReference(partProps) : null;
    return reference === null ? spreadProps : { ...spreadProps, for: reference };
  }
  function watchReferences(node: HTMLElement, onChange?: () => void): MutationObserver {
    const observer = new MutationObserver(() => {
      onChange?.();
      bridge!.scheduleNameCheck(initialPart);
    });
    observer.observe(node, { attributes: true, attributeFilter: ['aria-label', attribute] });
    return observer;
  }
  // The app can change a name attribute on the element itself, through `bind:ref`. Only the development warning needs to know.
  const defaultAction = isSwitchControl && DEV ? (node: HTMLElement, initial: UIFnPartProps = {}) => {
    const inner = action(node, initial);
    const observer = watchReferences(node);
    return {
      update: inner.update,
      destroy() {
        observer.disconnect();
        inner.destroy();
      },
    };
  } : action;
  // The snippet owns these attributes. Apply the fallback only after its node exists.
  const renderAction = isSwitchControl || isSwitchLabel ? (node: HTMLElement, initial: UIFnPartProps = {}) => {
    let fallback = untrack(() => generatedReference(initial));
    let applied: string | null = null;
    const sync = () => {
      const current = node.getAttribute(attribute);
      if (current !== null && current !== applied) {
        applied = null;
        return;
      }
      const next = isSwitchControl && node.getAttribute('aria-label')?.trim() ? null : fallback;
      if (next !== current) {
        if (next === null) node.removeAttribute(attribute);
        else node.setAttribute(attribute, next);
      }
      applied = next;
    };
    const inner = action(node, untrack(() => withoutGeneratedReference(initial)));
    // The snippet can update its attributes without changing the part's projection.
    const observer = watchReferences(node, sync);
    sync();
    return {
      update(params: UIFnPartProps = {}) {
        fallback = untrack(() => generatedReference(params));
        if (applied !== null && referenceOf(params) === applied && fallback === null) applied = null;
        inner.update(untrack(() => withoutGeneratedReference(params)));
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
      props: renderedProps(),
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
  <PrimitiveElement {element} {spreadProps} action={defaultAction} actionParams={partProps} bind:ref>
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
