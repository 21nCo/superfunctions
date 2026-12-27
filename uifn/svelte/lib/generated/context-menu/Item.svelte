<script lang="ts">
  import { getContext } from 'svelte';
  import type { ContextMenuController } from '@uifn/core/primitives/context-menu';
  import PrimitivePart from '../../internal/PrimitivePart.svelte';
  import type { SvelteItemSelectProps, SveltePrimitiveBridge, SveltePrimitivePartProps } from '../../internal/compound.js';
  import { ContextMenuDefinition } from './definition.js';

  type Props = SveltePrimitivePartProps<ContextMenuController['parts']['item'], 'div', true> & SvelteItemSelectProps;
  let {
    value,
    onSelect,
    forceMount = false,
    container,
    children,
    render,
    ref = $bindable(null),
    ...rest
  }: Props = $props();

  const handlers = getContext<SveltePrimitiveBridge<any> | undefined>(ContextMenuDefinition.contextKey)?.itemSelect;
  $effect(() => (onSelect ? handlers?.add(value, onSelect) : undefined));
</script>

<PrimitivePart
  definition={ContextMenuDefinition}
  part="item"
  element="div"
  many={true}
  props={rest}
  {value}
  {forceMount}
  {container}
  {children}
  {render}
  bind:ref
/>
