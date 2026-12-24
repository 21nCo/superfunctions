<script lang="ts">
  import type { InputProps } from '@uifn/core/primitives/input';
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { SveltePrimitiveRootProps } from '../../internal/compound.js';
  import { readSvelteTextEdit } from '../../internal/early-edits.js';
  import { emptyTextField } from '../../internal/props.js';
  import { InputDefinition } from './definition.js';

  type Props = SveltePrimitiveRootProps<InputProps, 'input'>;
  let { value = $bindable(), value: held, oninput, children, render, ref = $bindable(null), ...rest }: Props = $props();
  // Text typed while the app gives no value stays the field's own, so a form reset takes it back for good.
  let typed: unknown;
  let edited: HTMLInputElement | undefined;
  let isHeld = false;
  const given = () => {
    if (value !== typed) typed = undefined;
    return typed === undefined ? value : undefined;
  };
  const handleInput = (event: Event) => {
    edited = event.currentTarget as HTMLInputElement;
    const text = edited.value;
    typed = rest.defaultValue !== undefined && given() === undefined ? text : undefined;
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
  definition={InputDefinition}
  element="input"
  props={runtimeProps}
  {children}
  {render}
  bind:ref
  readEarlyEdit={readSvelteTextEdit}
/>
