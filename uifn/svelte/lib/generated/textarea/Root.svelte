<script lang="ts">
  import type { TextareaProps } from '@uifn/core/primitives/textarea';
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { SveltePrimitiveRootProps } from '../../internal/compound.js';
  import { readSvelteTextEdit } from '../../internal/early-edits.js';
  import { emptyTextField } from '../../internal/props.js';
  import { SvelteTypedText } from '../../internal/typed-text.js';
  import { TextareaDefinition } from './definition.js';

  type Props = SveltePrimitiveRootProps<TextareaProps, 'textarea'>;
  let { value = $bindable(), value: given, oninput, children, render, ref = $bindable(null), ...rest }: Props = $props();
  const typedText = new SvelteTypedText();
  const handleInput = (event: Event) => {
    const field = event.currentTarget as HTMLTextAreaElement;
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
  const runtimeProps = $derived({ ...rest, value: given ?? undefined, oninput: handleInput });
</script>

<PrimitiveRoot
  definition={TextareaDefinition}
  element="textarea"
  props={runtimeProps}
  {children}
  {render}
  bind:ref
  readEarlyEdit={readSvelteTextEdit}
  {typedText}
/>
