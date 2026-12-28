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
  // Switch only: the label names the control through `aria-labelledby`, and a label the app renders itself
  // points at the control through `for`. An attribute the app gives the part or writes on the element wins, so
  // the generated one is set on the element, and only while the app has none there.
  const isSwitchControl = initialDefinition.name === 'Switch' && initialPart === 'control';
  const isSwitchLabel = initialDefinition.name === 'Switch' && initialPart === 'label';
  const referenceAttribute = isSwitchLabel ? 'for' : 'aria-labelledby';
  const generatedReferenceSource = {};
  onDestroy(() => bridge.releaseIdReferenceSource(generatedReferenceSource));
  const ownReference = $derived((isSwitchLabel ? userProps.attributes?.for : userProps.aria?.labelledby) ?? null);
  const generatedReference = $derived.by((): string | null => {
    epoch;
    if (!isSwitchControl && !isSwitchLabel) return null;
    // Projected without the app's props, so it is known while an app's name hides it.
    const control = bridge.getPartProps('control', undefined, {}, generatedReferenceSource);
    const reference = isSwitchLabel ? control.id : control.aria?.labelledby;
    return typeof reference === 'string' ? reference : null;
  });
  // Leave the generated reference to the action before handing props to a snippet.
  const actionParams = $derived.by(() => {
    if (!isSwitchControl || ownReference !== null || partProps.aria?.labelledby === undefined) return partProps;
    const { labelledby: _labelledby, ...aria } = partProps.aria;
    return { ...partProps, aria };
  });
  const referenceAction = isSwitchControl || isSwitchLabel ? (node: HTMLElement, initial: UIFnPartProps = {}) => {
    const readOwn = () => untrack(() => ownReference);
    const readGenerated = () => untrack(() => generatedReference);
    // Adopt the server's generated reference while preserving a name the app wrote before hydration.
    let applied: string | null = null;
    if (isSwitchControl && untrack(() => !render) && readOwn() === null) {
      const current = node.getAttribute(referenceAttribute);
      if (current === bridge.getPartProps('label', undefined, {}).id) applied = current;
    }
    const sync = () => {
      const current = node.getAttribute(referenceAttribute);
      if (current !== null && current !== applied) {
        applied = null;
        return;
      }
      const next = isSwitchControl && node.getAttribute('aria-label')?.trim() ? null : readGenerated();
      if (next !== current) {
        if (next === null) node.removeAttribute(referenceAttribute);
        else node.setAttribute(referenceAttribute, next);
      }
      applied = next;
    };
    const inner = action(node, initial);
    // The app can change these attributes on the element, in its snippet or through `bind:ref`.
    const observer = new MutationObserver(sync);
    observer.observe(node, { attributes: true, attributeFilter: ['aria-label', referenceAttribute] });
    sync();
    return {
      update(params: UIFnPartProps = {}) {
        // From here on the attribute is the app's, also when it equals the generated one.
        if (readOwn() !== null || (isSwitchControl && (params.aria?.labelledby != null || params.attributes?.['aria-labelledby'] != null))) {
          applied = null;
        }
        inner.update(params);
        sync();
      },
      destroy() {
        observer.disconnect();
        inner.destroy();
      },
    };
  } : action;
  // The server runs no action, so the default control's output keeps the generated reference there.
  const defaultSpreadProps = $derived(isSwitchControl && typeof globalThis.document !== 'undefined'
    ? toSvelteSpreadProps(actionParams)
    : spreadProps);
  function renderedProps(): Record<string, unknown> {
    if (isSwitchControl) return toSvelteSpreadProps(actionParams);
    return isSwitchLabel && ownReference === null ? { ...spreadProps, for: generatedReference } : spreadProps;
  }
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
      action: referenceAction,
      actionParams,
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
  <PrimitiveElement {element} spreadProps={defaultSpreadProps} action={isSwitchControl ? referenceAction : action} {actionParams} bind:ref>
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
