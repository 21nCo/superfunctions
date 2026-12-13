<script lang="ts">
  import type { CommandRegistry } from '@uifn/shell';
  import { CommandPalette, useShortcuts } from '../../src/index.js';

  let { commands, target }: { commands: CommandRegistry<{ user: string }>; target: HTMLElement } = $props();

  // svelte-ignore state_referenced_locally
  useShortcuts({ target, platform: 'other' });
</script>

<button type="button">Scoped</button>
<CommandPalette {commands} context={{ user: 'test-user' }} container={target} />
