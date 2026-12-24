<script lang="ts">
  import type { TextareaProps } from '@uifn/core/primitives/textarea';
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { SveltePrimitiveRootProps } from '../../internal/compound.js';
  import { readSvelteTextEdit } from '../../internal/early-edits.js';
  import { TextareaDefinition } from './definition.js';

  type Props = SveltePrimitiveRootProps<TextareaProps, 'textarea'>;
  let { value = $bindable(), oninput, children, render, ref = $bindable(null), ...rest }: Props = $props();
  // Text typed while the app gives no value stays the field's own, so a form reset takes it back for good.
  let typed: unknown;
  const given = () => {
    if (value !== typed) typed = undefined;
    return typed === undefined ? value : undefined;
  };
  const handleInput = (event: Event) => {
    const text = (event.currentTarget as HTMLTextAreaElement).value;
    typed = given() === undefined ? text : undefined;
    value = text as typeof value;
    (oninput as ((event: Event) => void) | null | undefined)?.(event);
  };
  const runtimeProps = $derived({ ...rest, value: given(), oninput: handleInput });
</script>

<PrimitiveRoot
  definition={TextareaDefinition}
  element="textarea"
  props={runtimeProps}
  {children}
  {render}
  bind:ref
  readEarlyEdit={readSvelteTextEdit}
/>
