<script lang="ts">
  import { getContext, onDestroy, setContext, untrack } from 'svelte';
  import { getFieldControlBinding, type FieldControlBinding } from '@uifn/core/primitives/field';
  import type { UIFnEnvironment } from '@uifn/core/environment';
  import PrimitiveElement from './PrimitiveElement.svelte';
  import {
    SVELTE_FIELD_CONTEXT,
    SveltePrimitiveBridge,
    splitSvelteRootProps,
    type AnyRecord,
    type SvelteElementName,
    type SvelteGeneratedDefinition,
    type SveltePrimitiveRenderPayload,
  } from './compound.js';
  import {
    createSveltePartAction,
    isTicked,
    toSvelteElementProps,
    toSvelteSpreadProps,
    toSvelteUserPartProps,
  } from './props.js';
  import type { SvelteEarlyEditReader } from './early-edits.js';
  import type { SvelteTypedText } from './typed-text.js';

  interface Props {
    definition: SvelteGeneratedDefinition<any>;
    element: SvelteElementName;
    props?: AnyRecord;
    children?: import('svelte').Snippet;
    render?: import('svelte').Snippet<[SveltePrimitiveRenderPayload]>;
    ref?: HTMLElement | SVGElement | null;
    readEarlyEdit?: SvelteEarlyEditReader;
    typedText?: SvelteTypedText;
  }

  let {
    definition,
    element,
    props: runtimeProps = {},
    children,
    render,
    ref = $bindable(null),
    readEarlyEdit,
    typedText,
  }: Props = $props();

  const instanceId = $props.id();
  const initialDefinition = untrack(() => definition);
  const inputNames = initialDefinition.inputNames;

  // A control rendered inside a field claims it and adopts the field's
  // control binding (id, name, state, describing ids) as its `field` input.
  const field = initialDefinition.fieldRole === 'control'
    ? getContext<SveltePrimitiveBridge<any> | undefined>(SVELTE_FIELD_CONTEXT)
    : undefined;
  const fieldOwner = {};
  const fieldControlName = `${initialDefinition.name}.Root`;
  // A hidden input carries a value, not the field's visible control, so it does not claim the field.
  const isHidden = (props: AnyRecord) => String(props.type ?? '').toLowerCase() === 'hidden';
  if (!isHidden(untrack(() => runtimeProps))) field?.claimFieldControl(fieldOwner, fieldControlName);
  // Ownership can move to this control later, when the control before it unmounts.
  const readFieldBinding = (): FieldControlBinding | undefined => (field?.isFieldControlOwner(fieldOwner)
    ? getFieldControlBinding(field.getPartProps('control', undefined, {}, fieldOwner))
    : undefined);
  const withField = (props: AnyRecord, binding: FieldControlBinding | undefined): AnyRecord => {
    if (initialDefinition.fieldRole !== 'control') return props;
    // The native `readonly` spelling shares the `readOnly` input, so a field's read-only state is not bypassed.
    const { readonly, ...rest } = props;
    const normalized = readonly === undefined ? props : { ...rest, readOnly: rest.readOnly ?? readonly };
    return binding ? { ...normalized, field: binding } : normalized;
  };

  const initial = splitSvelteRootProps(withField(untrack(() => runtimeProps), readFieldBinding()), inputNames);
  const environment: UIFnEnvironment = {
    ...initial.environment,
    scopeId: initial.environment?.scopeId ?? `${initialDefinition.name}-${instanceId}`,
    hydrationSeed: initial.environment?.hydrationSeed ?? instanceId,
  };
  const bridge = new SveltePrimitiveBridge(
    initialDefinition, initial.inputs, environment, initialDefinition.domMount, initialDefinition.formResetPart,
  );
  if (typeof globalThis.document !== 'undefined') bridge.connect();
  setContext(initialDefinition.contextKey, bridge);
  if (initialDefinition.fieldRole === 'field') setContext(SVELTE_FIELD_CONTEXT, bridge);
  if (field) onDestroy(() => field.releaseFieldControl(fieldOwner));

  const referenceSource = {};

  let epoch = $state(0);
  let fieldEpoch = $state(0);
  const fieldBinding = $derived.by(() => {
    fieldEpoch;
    return readFieldBinding();
  });
  const split = $derived(splitSvelteRootProps(withField(runtimeProps, fieldBinding), inputNames));
  const userProps = $derived(toSvelteUserPartProps(split.dom));
  const partProps = $derived.by(() => {
    epoch;
    const props = bridge.getPartProps(initialDefinition.rootPart, undefined, userProps, referenceSource);
    if (!typedText?.isOwn(props.attributes?.value)) return props;
    // An Input's contract leaves the defaultValue out beside a value, but a reset still goes back to it.
    return { ...props, attributes: { ...props.attributes, defaultValue: split.inputs.defaultValue as string | undefined } };
  });
  // Input and Textarea: only the action writes the live value, so typing is never written back.
  // An Input's default is the value the app gives, or else its defaultValue; text the field owns is not a default. Once it
  // had a defaultValue the prop stays: the renderer turns a defaultValue that goes away into the text "null".
  let hasDefault = false;
  const spreadProps = $derived.by(() => {
    if (initialDefinition.fieldRole !== 'control') return toSvelteSpreadProps(partProps);
    const props = toSvelteElementProps(partProps);
    if (element === 'input' && (hasDefault ||= 'defaultValue' in props)) {
      props.defaultValue = (typedText?.isOwn(props.value) ? undefined : props.value) ?? props.defaultValue ?? '';
    }
    return props;
  });
  let rootNode: Element | null = null;
  const action = createSveltePartAction((node) => {
    rootNode = node;
    bridge.registerElement(initialDefinition.rootPart, undefined, node as HTMLElement | null);
  }, () => bridge.notifyDomCommit(), untrack(() => readEarlyEdit), untrack(() => typedText));
  // A checkbox or radio without a value sends `on`: not the empty default that stays, and not the text somebody typed
  // before the type changed, which the browser moves to the value attribute. An effect runs after the renderer.
  if (untrack(() => element) === 'input' && initialDefinition.fieldRole === 'control') {
    let typed: string | undefined;
    $effect(() => {
      const input = rootNode as HTMLInputElement | null;
      const keepTyped = () => { typed = isTicked(input?.type) ? undefined : input?.value; };
      input?.addEventListener('input', keepTyped, true);
      return () => input?.removeEventListener('input', keepTyped, true);
    });
    $effect(() => {
      const { type, value, defaultValue } = partProps.attributes ?? {};
      if (!isTicked(type) && (rootNode as HTMLInputElement | null)?.value !== typed) typed = undefined;
      if (!isTicked(type) || value != null) return;
      const sent = rootNode?.getAttribute('value');
      const isDefault = sent === String(defaultValue ?? '');
      // The default was for the text field: with typed text in it, the box sends neither.
      const isLeftover = typed === undefined ? sent === '' && isDefault && defaultValue == null : sent === typed || isDefault;
      if (isLeftover) rootNode?.removeAttribute('value');
      typed = undefined;
    });
  }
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

  $effect(() => bridge.subscribe(() => {
    untrack(() => {
      epoch += 1;
    });
  }));

  if (initialDefinition.fieldRole === 'control') {
    // Before the DOM is updated: a render with the inputs of the previous one would write the old text over an edit.
    $effect.pre(() => {
      bridge.update(split.inputs);
    });
  } else {
    $effect(() => {
      bridge.update(split.inputs);
    });
  }

  // The field re-projects when its state or rendered description and error change.
  $effect(() => (field
    ? field.subscribe(() => {
      untrack(() => {
        fieldEpoch += 1;
      });
    })
    : undefined));

  // A type change to or from hidden releases or claims the field (a new claim joins the end of the line).
  const hidden = $derived(isHidden(runtimeProps));
  $effect(() => {
    if (!field) return;
    if (hidden) field.releaseFieldControl(fieldOwner);
    else field.claimFieldControl(fieldOwner, fieldControlName);
    untrack(() => {
      fieldEpoch += 1;
    });
  });

  // An app-supplied id wins over the field's control id; the label follows it.
  $effect(() => {
    if (!field) return;
    fieldBinding;
    const id = typeof partProps.id === 'string' ? partProps.id : null;
    field.setFieldControlId(fieldOwner, id !== null && id !== fieldBinding?.id ? id : null);
  });

  onDestroy(() => bridge.destroy());
</script>

{#if render}
  {@render render(payload)}
{:else}
  <PrimitiveElement {element} {spreadProps} {action} actionParams={partProps} {children} bind:ref />
{/if}
