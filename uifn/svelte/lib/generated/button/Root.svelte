<script lang="ts">
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { ButtonRootOwnProps } from '../../internal/button-link.js';
  import { ButtonDefinition } from './definition.js';

  let { children, render, ref = $bindable(null), ...rest }: ButtonRootOwnProps = $props();

  const link = $derived(typeof rest.href === 'string');
  // Nothing the app passes makes a disabled link reachable or active.
  const enabledOnly = /^(?:on:?click|role|tabindex|aria-disabled)$/i;
  const runtimeProps = $derived(link && (rest.disabled || rest.loading)
    ? Object.fromEntries(Object.entries(rest).filter(([name]) => !enabledOnly.test(name)))
    : { ...rest });
</script>

<PrimitiveRoot
  definition={ButtonDefinition}
  element={link ? 'a' : 'button'}
  props={runtimeProps}
  {children}
  {render}
  bind:ref
/>
