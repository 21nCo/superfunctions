<script lang="ts">
  import type { TextareaProps } from '@uifn/core/primitives/textarea';
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { SveltePrimitiveRootProps } from '../../internal/compound.js';
  import { readSvelteTextEdit } from '../../internal/early-edits.js';
  import { TextareaDefinition } from './definition.js';

  type Props = SveltePrimitiveRootProps<TextareaProps, 'textarea'>;
  let { value = $bindable(), oninput, children, render, ref = $bindable(null), ...rest }: Props = $props();
  const handleInput = (event: Event) => {
    value = (event.currentTarget as HTMLTextAreaElement).value as typeof value;
    (oninput as ((event: Event) => void) | null | undefined)?.(event);
  };
  const runtimeProps = $derived({ ...rest, value, oninput: handleInput });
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
