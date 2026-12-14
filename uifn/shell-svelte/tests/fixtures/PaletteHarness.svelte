<script lang="ts">
  import { untrack } from 'svelte';
  import type { CommandRegistry, CommandResult, ShortcutRegistry } from '@uifn/shell';
  import { CommandPalette, ShortcutHint, useShortcuts } from '../../src/index.js';

  let {
    commands,
    open = $bindable(false),
    keys,
    hintId = 'open-settings',
    onRun,
    onOpenChange,
    onShortcuts,
    context = { user: 'test-user' },
    container = null,
  }: {
    commands: CommandRegistry<{ user: string }>;
    open?: boolean;
    keys?: string | false;
    hintId?: string;
    onRun?: (result: CommandResult<{ user: string }>, succeeded: boolean) => void;
    onOpenChange?: (open: boolean) => void;
    onShortcuts?: (registry: ShortcutRegistry) => void;
    context?: { user: string; section?: string };
    container?: HTMLElement | null;
  } = $props();

  const shortcuts = useShortcuts({ platform: 'other' });
  shortcuts.register({ id: 'open-settings', keys: 'Mod+,', run: () => undefined });
  untrack(() => onShortcuts)?.(shortcuts);
</script>

<button type="button">Before</button>
<button type="button" id="after">After</button>
<p data-testid="hint">Settings <ShortcutHint id={hintId} /></p>

<CommandPalette
  {commands}
  {context}
  {container}
  bind:open
  {keys}
  {onRun}
  {onOpenChange}
  groupLabel={(group) => (group === 'people' ? 'People' : group)}
>
  {#snippet icon(name)}<svg data-icon={name} viewBox="0 0 16 16"><path d="M2 8h12" /></svg>{/snippet}
</CommandPalette>
