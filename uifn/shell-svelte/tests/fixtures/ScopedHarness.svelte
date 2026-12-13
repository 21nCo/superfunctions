<script lang="ts">
  import type { CommandRegistry } from '@uifn/shell';
  import { CommandPalette, useShortcuts } from '../../src/index.js';

  let { commands, target, container = null }: {
    commands: CommandRegistry<{ user: string }>;
    target: HTMLElement;
    container?: HTMLElement | null;
  } = $props();

  // svelte-ignore state_referenced_locally
  useShortcuts({ target, platform: 'other' });
</script>

<button type="button">Scoped</button>
<CommandPalette {commands} context={{ user: 'test-user' }} {container} />
