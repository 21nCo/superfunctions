<script lang="ts">
  import { getContext, onDestroy, untrack } from 'svelte';
  import { resolveUIFnDefaultPartContent, observeUIFnNativeSelectOptions, syncUIFnNativeSelectOptions } from '@uifn/core/parts';
  import {
    type AnyRecord,
    type SvelteElementName,
    type SveltePrimitiveBridge,
    type SveltePrimitiveDefinition,
    type SveltePrimitiveRenderPayload,
  } from './compound.js';
  import {
    createSveltePartAction,
    toSvelteSpreadProps,
    toSvelteUserPartProps,
  } from './props.js';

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
  const spreadProps = $derived(toSvelteSpreadProps(partProps));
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
  // Textareas are not HTML void elements, but their value must not be
  // represented by Svelte child/slot hydration markers. UIFn projects their
  // value through native attributes/properties instead.
  const childlessElement = $derived(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'textarea', 'track', 'wbr'].includes(element));
  const nativeSelect = initialDefinition.name === 'Select' && initialPart === 'native';
  let mountedNode: HTMLElement | null = null;
  const syncNativeOptions = (): void => {
    if (mountedNode instanceof HTMLSelectElement) syncUIFnNativeSelectOptions(mountedNode, bridge.getSnapshot().state);
  };
  let stopObservingOptions: (() => void) | undefined;
  const action = createSveltePartAction((node) => {
    stopObservingOptions?.();
    stopObservingOptions = undefined;
    mountedNode = node as HTMLElement | null;
    bridge.registerElement(
      part,
      many ? value : undefined,
      mountedNode,
      part === 'portal' ? container : undefined,
    );
    // Options added or removed later (the app's own) follow the selection too.
    if (nativeSelect && mountedNode) stopObservingOptions = observeUIFnNativeSelectOptions(mountedNode, syncNativeOptions);
  }, () => bridge.notifyDomCommit());
  // A native select's options (generated or the app's own) follow the
  // selection: live selectedness and the form-reset default, matched by item.
  $effect(() => {
    epoch;
    fallbackContent;
    if (nativeSelect) untrack(syncNativeOptions);
  });
  const payload = $derived.by((): SveltePrimitiveRenderPayload => {
    epoch;
    return {
      props: spreadProps,
      action,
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
  {#if childlessElement}
    <svelte:element this={element} {...spreadProps} use:action={partProps} bind:this={ref} />
  {:else}
    <svelte:element this={element} {...spreadProps} use:action={partProps} bind:this={ref}>
      {@render children?.()}
      {#if fallbackContent && typeof fallbackContent === 'object' && fallbackContent.kind === 'svg-path'}
        <path d={fallbackContent.d} fill="currentColor"></path>
      {:else if fallbackContent && typeof fallbackContent === 'object' && fallbackContent.kind === 'select-options'}
        {#each fallbackContent.options as entry (entry.kind === 'optgroup' ? `group:${entry.label}` : `option:${entry.key ?? ''}`)}
          {#if entry.kind === 'optgroup'}
            <optgroup label={entry.label}>
              {#each entry.options as option (option.key)}
                <option value={option.value} data-uifn-key={option.key} selected={option.selected} disabled={option.disabled}>{option.label}</option>
              {/each}
            </optgroup>
          {:else}
            <option value={entry.value} data-uifn-key={entry.key} selected={entry.selected} disabled={entry.disabled}>{entry.label}</option>
          {/if}
        {/each}
      {:else}
        {fallbackContent ?? ''}
      {/if}
    </svelte:element>
  {/if}
{/if}
