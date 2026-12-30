<script lang="ts">
  import { getContext } from 'svelte';
  import type { MenuController } from '@uifn/core/primitives/menu';
  import PrimitivePart from '../../internal/PrimitivePart.svelte';
  import type { SvelteItemSelectProps, SveltePrimitiveBridge, SveltePrimitivePartProps } from '../../internal/compound.js';
  import { MenuDefinition } from './definition.js';

  type Props = SveltePrimitivePartProps<MenuController['parts']['item'], 'div', true> & SvelteItemSelectProps;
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

  const handlers = getContext<SveltePrimitiveBridge<any> | undefined>(MenuDefinition.contextKey)?.itemSelect;
  $effect(() => (onSelect ? handlers?.add(value, onSelect) : undefined));
</script>

<PrimitivePart
  definition={MenuDefinition}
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
