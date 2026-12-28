<script lang="ts">
  import { getContext } from 'svelte';
  import type { MenubarController } from '@uifn/core/primitives/menubar';
  import PrimitivePart from '../../internal/PrimitivePart.svelte';
  import type { SvelteItemSelectProps, SveltePrimitiveBridge, SveltePrimitivePartProps } from '../../internal/compound.js';
  import { MenubarDefinition } from './definition.js';

  type Props = SveltePrimitivePartProps<MenubarController['parts']['item'], 'div', true> & SvelteItemSelectProps;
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

  const handlers = getContext<SveltePrimitiveBridge<any> | undefined>(MenubarDefinition.contextKey)?.itemSelect;
  $effect(() => (onSelect ? handlers?.add(value, onSelect) : undefined));
</script>

<PrimitivePart
  definition={MenubarDefinition}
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
