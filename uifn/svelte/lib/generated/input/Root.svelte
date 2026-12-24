<script lang="ts">
  import type { InputProps } from '@uifn/core/primitives/input';
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { SveltePrimitiveRootProps } from '../../internal/compound.js';
  import { readSvelteTextEdit } from '../../internal/early-edits.js';
  import { InputDefinition } from './definition.js';

  type Props = SveltePrimitiveRootProps<InputProps, 'input'>;
  let { value = $bindable(), oninput, children, render, ref = $bindable(null), ...rest }: Props = $props();
  // Text typed while the app gives no value stays the field's own, so a form reset takes it back for good.
  let typed: unknown;
  const given = () => {
    if (value !== typed) typed = undefined;
    return typed === undefined ? value : undefined;
  };
  const handleInput = (event: Event) => {
    const text = (event.currentTarget as HTMLInputElement).value;
    typed = rest.defaultValue !== undefined && given() === undefined ? text : undefined;
    value = text as typeof value;
    (oninput as ((event: Event) => void) | null | undefined)?.(event);
  };
  const runtimeProps = $derived({ ...rest, value: given(), oninput: handleInput });
</script>

<PrimitiveRoot
  definition={InputDefinition}
  element="input"
  props={runtimeProps}
  {children}
  {render}
  bind:ref
  readEarlyEdit={readSvelteTextEdit}
/>
