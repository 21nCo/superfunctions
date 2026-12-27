<script lang="ts">
  import type { InputProps } from '@uifn/core/primitives/input';
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { SveltePrimitiveRootProps } from '../../internal/compound.js';
  import { readSvelteTextEdit } from '../../internal/early-edits.js';
  import { callInputHandler, emptyTextField } from '../../internal/props.js';
  import { SvelteTypedText } from '../../internal/typed-text.js';
  import { InputDefinition } from './definition.js';

  type Props = SveltePrimitiveRootProps<Omit<InputProps, 'value'> & { value?: InputProps['value'] | null }, 'input'>;
  let { value = $bindable(), value: given, oninput, children, render, ref = $bindable(null), ...rest }: Props = $props();
  const typedText = new SvelteTypedText();
  const handleInput = (event: Event) => {
    const field = event.currentTarget as HTMLInputElement;
    typedText.record(field, given);
    value = field.value as typeof value;
    typedText.follow(given);
    callInputHandler(event, { ...rest, oninput });
    typedText.follow(given);
    if (typedText.isCleared) emptyTextField(field, typedText);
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
