<script lang="ts">
  import PrimitiveRoot from '../../internal/PrimitiveRoot.svelte';
  import type { ButtonRootOwnProps } from '../../internal/button-link.js';
  import { ButtonDefinition } from './definition.js';

  let { children, render, ref = $bindable(null), ...rest }: ButtonRootOwnProps = $props();

  const link = $derived(typeof rest.href === 'string');
  // Nothing the app passes makes a disabled link reachable or active.
  const inert = { onclick: undefined, role: undefined, tabindex: undefined, tabIndex: undefined, 'aria-disabled': undefined };
  const runtimeProps = $derived(link && (rest.disabled || rest.loading) ? { ...rest, ...inert } : { ...rest });
</script>

<PrimitiveRoot
  definition={ButtonDefinition}
  element={link ? 'a' : 'button'}
  props={runtimeProps}
  {children}
  {render}
  bind:ref
/>
