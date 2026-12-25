<script lang="ts">
  import { Input } from '../../lib/index.js';

  interface Props {
    field?: Record<string, unknown>;
    /** The app draws the element itself, with these attributes of its own. */
    drawn?: Record<string, unknown>;
  }

  let { field = {}, drawn }: Props = $props();
  // svelte-ignore state_referenced_locally
  let current = $state.raw(field);
  /** Gives the field other props after hydration. */
  export const set = (next: Record<string, unknown>) => { current = next; };
</script>

<form data-testid="form">
  {#if drawn}
    <Input.Root {...current as object} name="field" data-testid="field">
      {#snippet render({ props, action, actionParams }: any)}<input {...drawn} {...props} use:action={actionParams} />{/snippet}
    </Input.Root>
  {:else}
    <Input.Root {...current as object} name="field" data-testid="field" />
  {/if}
</form>
