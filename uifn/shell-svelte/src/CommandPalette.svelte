<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { CommandRegistry, CommandResult, ShortcutRegistry } from '@uifn/shell';

  export interface CommandPaletteProps<Context = void> {
    /** The registry from `createCommands`: its commands and search sources fill the palette. */
    commands: CommandRegistry<Context>;
    /** Registers the open shortcut and labels command shortcuts; defaults to the one `useShortcuts` shares. */
    shortcuts?: ShortcutRegistry;
    /** Passed to each command's `when` and `run`, and to the search sources. Pass a new object to search again. */
    context?: Context;
    /** Whether the palette is open. Bindable. */
    open?: boolean;
    /** Keys that open and close the palette (default `Mod+K`); `false` registers none. */
    keys?: string | false;
    /** Id of the open shortcut in the registry (default `command-palette`). */
    shortcutId?: string;
    /** Accessible name of the dialog and its search field. */
    label?: string;
    /** Accessible name of the close button. */
    closeLabel?: string;
    placeholder?: string;
    /** Shown when nothing matches. */
    emptyText?: string;
    /** Shown while search sources load and nothing has matched yet. */
    loadingText?: string;
    /** The announced result count. */
    resultsText?: (count: number) => string;
    /** The heading shown for a group; a result's group, or its source's id when it has none. */
    groupLabel?: (group: string) => string;
    /** Renders a result's icon from its `icon` name. Render `aria-hidden` artwork. */
    icon?: Snippet<[name: string, result: CommandResult<Context>]>;
    class?: string;
    /** Where the palette is portalled (default the document body); put it inside a scoped `useShortcuts` target. */
    container?: HTMLElement | null;
    onOpenChange?: (open: boolean) => void;
    /** Called after a chosen result ran, with whether it succeeded. */
    onRun?: (result: CommandResult<Context>, succeeded: boolean) => void;
  }
</script>

<script lang="ts" generics="Context = void">
  import { tick, untrack } from 'svelte';
  import { Command } from '@uifn/components-svelte/command';
  import { Dialog } from '@uifn/components-svelte/dialog';
  import { styledDefaults } from './styled-defaults.js';
  import { ShortcutError, type CommandSearch, type CommandSnapshot } from '@uifn/shell';
  import { getShortcuts, shortcutLabels } from './shortcuts.svelte.js';

  let {
    commands,
    shortcuts,
    context = undefined as Context,
    open = $bindable(false),
    keys = 'Mod+K',
    shortcutId = 'command-palette',
    label = 'Command palette',
    closeLabel = 'Close',
    placeholder = 'Search or type > for commands',
    emptyText = 'No results',
    loadingText = 'Searching…',
    resultsText = (count: number) => (count === 1 ? '1 result' : `${count} results`),
    groupLabel = (group: string) => group,
    icon,
    class: className,
    container,
    onOpenChange,
    onRun,
  }: CommandPaletteProps<Context> = $props();

  const shared = getShortcuts();
  const shortcutRegistry = $derived(shortcuts ?? shared);
  const labels = shortcutLabels(() => shortcutRegistry);

  interface Entry {
    readonly key: string;
    readonly label: string;
    readonly group: string | undefined;
    readonly icon: string | undefined;
    readonly shortcut: string | undefined;
    readonly result: CommandResult<Context>;
  }

  let query = $state('');
  // Filled only from the palette's own search session.
  let snapshot = $state.raw<CommandSnapshot<Context>>({ query: '', commandsOnly: false, loading: false, results: [] });

  function setOpen(next: boolean): void {
    if (open === next) return;
    open = next;
    onOpenChange?.(next);
  }

  // An Escape pressed while the palette is open, which the modal dialog dismisses it on wherever focus is. The palette's
  // own shortcut, when it binds Escape, skips it, so the key closes the palette once instead of closing and reopening
  // it; other shortcuts follow the registry's usual dispatch. The dialog listens on the document its root element is
  // in, which is the document the palette is mounted in, not its portal target's, so only an Escape that passes
  // through that document is marked; one sent to the window alone never reaches the dialog and still runs the
  // shortcut. The styled dialog root does not hand out its element, so an empty marker inside it reads that document.
  let dismissedBy: Event | null = null;
  let mountMarker = $state.raw<HTMLElement | null>(null);
  $effect(() => {
    const root = mountMarker?.ownerDocument;
    if (!open || !root) return;
    const mark = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismissedBy = event;
    };
    root.addEventListener('keydown', mark, true);
    return () => root.removeEventListener('keydown', mark, true);
  });

  // The open shortcut also closes the palette, from its search field too. Keys the palette handles itself run only
  // their own action: the command list cancels the Enter that runs a result, which the shortcut registry skips.
  $effect(() => {
    const target = shortcutRegistry;
    const shortcutKeys = keys;
    const id = shortcutId;
    if (!target || shortcutKeys === false) return;
    try {
      return target.register({
        id,
        keys: shortcutKeys,
        allowInInput: true,
        run: (event) => {
          if (event === dismissedBy) return;
          setOpen(!untrack(() => open));
        },
      });
    } catch (error) {
      // A duplicate id (two palettes sharing a registry during a route change) or unparsable keys: this palette
      // registers no shortcut, and the app hears why.
      if (!(error instanceof ShortcutError) && (error as { code?: unknown } | null)?.code !== 'UIFN_SHORTCUT_INVALID') throw error;
      console.error(`UIfn command palette could not register its shortcut "${id}".`, error);
      return undefined;
    }
  });

  // Each result gets a short token for its key, so two results never share a key or an element id, and a result
  // keeps its key (and its highlight) while the query changes.
  const tokens = new Map<string, string>();

  // Groups get tokens too: the list derives element ids from them, and different names (two non-Latin names, or
  // "Go to" and "Go-to") can normalize to the same id.
  const groupTokens = new Map<string, string>();
  function groupToken(group: string): string {
    let token = groupTokens.get(group);
    if (!token) {
      token = `group-${groupTokens.size + 1}`;
      groupTokens.set(group, token);
    }
    return token;
  }


  // The command list keeps the value and text it last reported until the values passed to it change, so the palette
  // mirrors both and clears them on each opening: nothing chosen or typed in an earlier opening carries over.
  let selection = $state<string | null>(null);
  let fieldText = $state('');

  // Each opening starts from an empty query.
  let wasOpen = false;
  $effect.pre(() => {
    const isOpen = open;
    untrack(() => {
      if (isOpen && !wasOpen) {
        query = '';
        fieldText = '';
        selection = null;
        tokens.clear();
        groupTokens.clear();
      }
      wasOpen = isOpen;
    });
  });

  // A new container takes effect while the palette is closed or as it opens, so an open palette never loses its
  // state.
  let portalTarget = $state.raw(untrack(() => container));
  let portalOpen = false;
  // A new portal mounts closed and opens on the next tick, so the dialog never opens while its portal remounts.
  let portalReady = $state(true);
  $effect.pre(() => {
    const next = container;
    const isOpen = open;
    untrack(() => {
      if ((!isOpen || !portalOpen) && next !== portalTarget) {
        portalTarget = next;
        portalReady = false;
        void tick().then(() => { portalReady = true; });
      }
      portalOpen = isOpen;
    });
  });

  // The palette searches in a session of its own while it is open, so another consumer of the registry can neither
  // replace its results nor cancel its sources, and closing it cancels the sources it is waiting on.
  let session = $state.raw<CommandSearch<Context> | null>(null);
  $effect.pre(() => {
    if (!open) {
      session = null;
      return;
    }
    const created = commands.createSearch();
    session = created;
    return () => created.destroy();
  });

  // Searching before the DOM updates means a reopened palette never shows the results of its last session.
  $effect.pre(() => {
    if (!open || !session) return;
    const source = session;
    const text = query;
    const value = context;
    // Only the query, the session and the context object itself are tracked: pass a new context to search again.
    // What commands and sources read or write while searching never reruns the search.
    untrack(() => {
      void source.search(text, value);
      snapshot = source.getSnapshot();
    });
  });

  // Search sources answer later; their results arrive through the subscription.
  $effect(() => {
    if (!open || !session) return;
    return session.subscribe((next) => { snapshot = next; });
  });

  function tokenFor(result: CommandResult<Context>): string {
    const identity = JSON.stringify(result.kind === 'command' ? ['command', result.item.id] : ['source', result.source, result.item.id]);
    let token = tokens.get(identity);
    if (!token) {
      token = `result-${tokens.size + 1}`;
      tokens.set(identity, token);
    }
    return token;
  }

  const entries = $derived.by(() => {
    const seen = new Set<string>();
    const list: Entry[] = [];
    for (const result of snapshot.results) {
      const key = untrack(() => tokenFor(result));
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        key,
        label: result.item.label,
        group: result.item.group || (result.kind === 'source' ? result.source : undefined),
        icon: result.item.icon,
        shortcut: result.kind === 'command' ? result.item.shortcut : undefined,
        result,
      });
    }
    return list;
  });

  // Groups keep the order in which each first appears, so keyboard order matches the rendered order.
  const sections = $derived.by(() => {
    const map = new Map<string | undefined, Entry[]>();
    for (const entry of entries) {
      const section = map.get(entry.group);
      if (section) section.push(entry);
      else map.set(entry.group, [entry]);
    }
    return [...map].map(([group, items]) => ({ group, items }));
  });

  const items = $derived(sections.flatMap((section) => section.items.map((entry) => ({
    value: entry.key,
    label: entry.label,
    ...(section.group === undefined ? {} : { group: untrack(() => groupToken(section.group!)) }),
  }))));

  const commandsOnly = $derived(query.trimStart().startsWith('>'));
  const loading = $derived(snapshot.loading && entries.length === 0);
  const status = $derived(loading ? loadingText : entries.length ? resultsText(entries.length) : emptyText);

  // The palette ranks and filters; the command list shows every result it is given.
  const showAll = () => true;

  let committing = false;

  async function choose(key: string): Promise<void> {
    // A second Enter or click before the palette has closed runs nothing.
    if (!open) return;
    const entry = entries.find((candidate) => candidate.key === key);
    if (!entry) return;
    const registry = commands;
    const value = context;
    // Close first, so focus is back where it was before the command moves it. The registry reports a failing
    // command to its onError and resolves false.
    setOpen(false);
    await tick();
    const succeeded = await registry.run(entry.result, value);
    onRun?.(entry.result, succeeded);
  }

  function handleValueChange(value: unknown): void {
    const key = Array.isArray(value) ? value[0] : value;
    selection = typeof key === 'string' ? key : null;
    if (typeof key !== 'string') return;
    // The command list also writes the chosen label into the field; the query stays.
    committing = true;
    queueMicrotask(() => { committing = false; });
    void choose(key);
  }

  const navigationKeys = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp']);

  function handleInputKeydown(event: KeyboardEvent): void {
    const input = event.currentTarget as HTMLInputElement;
    // Keep the highlighted result in view as the keyboard moves through a long list.
    if (navigationKeys.has(event.key)) {
      void tick().then(() => {
        const id = input.getAttribute('aria-activedescendant');
        const option = id ? input.ownerDocument.getElementById(id) : null;
        option?.scrollIntoView?.({ block: 'nearest' });
      });
    }
  }

  function handleInputValueChange(value: string): void {
    fieldText = value;
    if (committing) {
      committing = false;
      return;
    }
    query = value;
  }
</script>

<Dialog.Root {...styledDefaults} open={open && portalReady} onOpenChange={setOpen}>
  <span hidden data-uifn-shell-part="command-palette-mount" bind:this={mountMarker}></span>
  <!-- The portal reads its container when it mounts, so a new container mounts a new portal. -->
  {#key portalTarget}
  <Dialog.Portal {...styledDefaults} container={portalTarget}>
    <Dialog.Backdrop {...styledDefaults} data-uifn-shell-part="command-palette-backdrop" />
    <Dialog.Positioner {...styledDefaults} data-uifn-shell-part="command-palette-positioner">
      <Dialog.Content {...styledDefaults} aria-label={label} class={className} data-uifn-shell-part="command-palette">
        <Command.Root
          {...styledDefaults}
          items={open && portalReady ? items : []}
          filter={showAll}
          {open}
          value={selection}
          inputValue={fieldText}
          onValueChange={handleValueChange}
          onInputValueChange={handleInputValueChange}
          data-uifn-shell-part="command-palette-command"
          data-mode={commandsOnly ? 'commands' : 'search'}
        >
          <Command.Label {...styledDefaults}>{label}</Command.Label>
          <Command.Input {...styledDefaults} {placeholder} onkeydown={handleInputKeydown} />
          <Command.List {...styledDefaults}>
            {#each sections as section (section.group ?? null)}
              {#if section.group === undefined}
                {#each section.items as entry (entry.key)}
                  {@render row(entry)}
                {/each}
              {:else}
                {@const token = untrack(() => groupToken(section.group!))}
                <Command.Group {...styledDefaults} value={token} aria-label={groupLabel(section.group)}>
                  <Command.GroupHeading {...styledDefaults} value={token}>{groupLabel(section.group)}</Command.GroupHeading>
                  {#each section.items as entry (entry.key)}
                    {@render row(entry)}
                  {/each}
                </Command.Group>
              {/if}
            {/each}
            {#if loading}
              <Command.Loading {...styledDefaults} aria-live="off">{loadingText}</Command.Loading>
            {:else if entries.length === 0}
              <Command.Empty {...styledDefaults} aria-live="off">{emptyText}</Command.Empty>
            {/if}
          </Command.List>
        </Command.Root>
        <Dialog.Close {...styledDefaults} aria-label={closeLabel} data-uifn-shell-part="command-palette-close">
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </Dialog.Close>
        <div role="status" data-uifn-shell-part="command-palette-status">{open ? status : ''}</div>
      </Dialog.Content>
    </Dialog.Positioner>
  </Dialog.Portal>
  {/key}
</Dialog.Root>

{#snippet row(entry: Entry)}
  <Command.Item {...styledDefaults} value={entry.key}>
    {#if entry.icon && icon}
      <span data-uifn-shell-part="command-palette-icon" aria-hidden="true">{@render icon(entry.icon, entry.result)}</span>
    {/if}
    <span data-uifn-shell-part="command-palette-label">{entry.label}</span>
    {#if entry.shortcut}
      {@const hint = labels.describe(entry.shortcut)}
      {#if hint}
        <Command.Shortcut {...styledDefaults} value={entry.key}>{hint}</Command.Shortcut>
      {/if}
    {/if}
  </Command.Item>
{/snippet}
