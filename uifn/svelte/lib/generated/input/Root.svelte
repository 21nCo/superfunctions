<script lang="ts">
  import type { InputProps } from '@uifn/core/primitives/input';
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { SveltePrimitiveRootProps } from '../../internal/compound.js';
  import { readSvelteTextEdit } from '../../internal/early-edits.js';
  import { emptyTextField } from '../../internal/props.js';
  import { SvelteTypedText } from '../../internal/typed-text.js';
  import { InputDefinition } from './definition.js';

  type Props = SveltePrimitiveRootProps<InputProps, 'input'>;
  let { value = $bindable(), value: given, oninput, children, render, ref = $bindable(null), ...rest }: Props = $props();
  const typedText = new SvelteTypedText();
  const handleInput = (event: Event) => {
    const field = event.currentTarget as HTMLInputElement;
    typedText.record(field, given);
    value = field.value as typeof value;
    const isTaken = given != null;
    (oninput as ((event: Event) => void) | null | undefined)?.(event);
    if (isTaken && given == null) {
      typedText.clear();
      emptyTextField(field, typedText);
    }
  };
  $effect.pre(() => typedText.follow(given));
  const runtimeProps = $derived({ ...rest, value: given == null ? undefined : value, oninput: handleInput });
</script>

<PrimitiveRoot
  definition={InputDefinition}
  element="input"
  props={runtimeProps}
  {children}
  {render}
  bind:ref
  readEarlyEdit={readSvelteTextEdit}
  {typedText}
/>
