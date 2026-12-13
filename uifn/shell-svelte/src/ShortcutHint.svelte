<script lang="ts" module>
  import type { ShortcutRegistry } from '@uifn/shell';

  export interface ShortcutHintProps {
    /** The registered shortcut's id. */
    id: string;
    /** The registry to read; defaults to the one `useShortcuts` shares. */
    shortcuts?: ShortcutRegistry;
    class?: string;
    [key: string]: unknown;
  }
</script>

<script lang="ts">
  import { getShortcuts, shortcutLabels } from './shortcuts.svelte.js';

  let { id, shortcuts, class: className, ...rest }: ShortcutHintProps = $props();

  const shared = getShortcuts();
  const labels = shortcutLabels(() => shortcuts ?? shared);
  const label = $derived(labels.describe(id));
</script>

{#if label}
  <kbd {...rest} class={className} data-uifn-shell-part="shortcut">{label}</kbd>
{/if}
