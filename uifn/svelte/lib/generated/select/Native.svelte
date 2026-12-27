<script lang="ts">
  import type { SelectController } from '@uifn/core/primitives/select';
  import PrimitivePart from '../../internal/PrimitivePart.svelte';
  import type { SveltePrimitivePartProps } from '../../internal/compound.js';
  import { svelteNativeSelectBehavior } from '../../internal/native-select.js';
  import { readSvelteSelectEdit } from '../../internal/early-edits.js';
  import { SelectDefinition } from './definition.js';

  type Props = SveltePrimitivePartProps<SelectController['parts']['native'], 'select', false>;
  let {
    value,
    forceMount = false,
    container,
    children,
    render,
    ref = $bindable(null),
    ...rest
  }: Props = $props();
</script>

<PrimitivePart
  definition={SelectDefinition}
  part="native"
  element="select"
  many={false}
  props={rest}
  {value}
  {forceMount}
  {container}
  {children}
  {render}
  bind:ref
  behavior={svelteNativeSelectBehavior}
  readEarlyEdit={readSvelteSelectEdit}
/>
