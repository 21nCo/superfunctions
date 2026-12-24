<script lang="ts">
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { ButtonRootOwnProps } from '../../internal/button-link.js';
  import { ButtonDefinition } from './definition.js';

  let { children, render, ref = $bindable(null), ...rest }: ButtonRootOwnProps = $props();

  const link = $derived(typeof rest.href === 'string');
  const runtimeProps = $derived(link && (rest.disabled || rest.loading) ? { ...rest, onclick: undefined } : { ...rest });
</script>

<PrimitiveRoot
  definition={ButtonDefinition}
  element={link ? 'a' : 'button'}
  props={runtimeProps}
  {children}
  {render}
  bind:ref
/>
