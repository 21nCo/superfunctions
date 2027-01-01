<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements';

  // An app's own button that passes on a type it was not given.
  let { type, children, ...rest }: HTMLButtonAttributes = $props();
</script>

<button {type} {...rest}>{@render children?.()}</button>
