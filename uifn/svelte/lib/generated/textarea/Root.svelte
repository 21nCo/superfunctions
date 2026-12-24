<script lang="ts">
  import type { TextareaProps } from '@uifn/core/primitives/textarea';
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { SveltePrimitiveRootProps } from '../../internal/compound.js';
  import { readSvelteTextEdit } from '../../internal/early-edits.js';
  import { emptyTextField } from '../../internal/props.js';
  import { TextareaDefinition } from './definition.js';

  type Props = SveltePrimitiveRootProps<TextareaProps, 'textarea'>;
  let { value = $bindable(), value: held, oninput, children, render, ref = $bindable(null), ...rest }: Props = $props();
  // Text typed while the app gives no value stays the field's own, so a form reset takes it back for good.
  let typed: unknown;
  let edited: HTMLTextAreaElement | undefined;
  let isHeld = false;
  const given = () => {
    if (value !== typed) typed = undefined;
    return typed === undefined ? value : undefined;
  };
  const handleInput = (event: Event) => {
    edited = event.currentTarget as HTMLTextAreaElement;
    const text = edited.value;
    typed = given() === undefined ? text : undefined;
    value = text as typeof value;
    (oninput as ((event: Event) => void) | null | undefined)?.(event);
  };
  // The part action never gets that text as a value. Once the app held it and takes it away, the field is emptied here.
  $effect(() => {
    if (isHeld && held == null) emptyTextField(edited);
    isHeld = held != null && held === typed;
  });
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
