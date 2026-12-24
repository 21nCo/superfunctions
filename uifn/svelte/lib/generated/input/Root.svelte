<script lang="ts">
  import type { InputProps } from '@uifn/core/primitives/input';
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { SveltePrimitiveRootProps } from '../../internal/compound.js';
  import { readSvelteTextEdit } from '../../internal/early-edits.js';
  import { createSvelteTypedText } from '../../internal/typed-text.js';
  import { InputDefinition } from './definition.js';

  type Props = SveltePrimitiveRootProps<InputProps, 'input'>;
  let { value = $bindable(), oninput, children, render, ref = $bindable(null), ...rest }: Props = $props();
  const typedText = createSvelteTypedText({
    read: () => value,
    store: (text) => { value = text as typeof value; },
    hasDefault: () => rest.defaultValue !== undefined,
  });
  $effect(() => typedText.follow(ref));
  const handleInput = (event: Event) => {
    typedText.take(event.currentTarget as HTMLInputElement);
    (oninput as ((event: Event) => void) | null | undefined)?.(event);
  };
  const runtimeProps = $derived({ ...rest, value: typedText.handOn(value), oninput: handleInput });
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
