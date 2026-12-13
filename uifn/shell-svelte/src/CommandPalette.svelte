<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { CommandRegistry, CommandResult, ShortcutRegistry } from '@uifn/shell';

  export interface CommandPaletteProps<Context = void> {
    /** The registry from `createCommands`: its commands and search sources fill the palette. */
    commands: CommandRegistry<Context>;
    /** Registers the open shortcut and labels command shortcuts; defaults to the one `useShortcuts` shares. */
    shortcuts?: ShortcutRegistry;
    /** Passed to each command's `when` and `run`, and to the search sources. */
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
    onOpenChange?: (open: boolean) => void;
    /** Called after a chosen result ran, with whether it succeeded. */
    onRun?: (result: CommandResult<Context>, succeeded: boolean) => void;
  }
</script>

<script lang="ts" generics="Context = void">
  import { tick, untrack } from 'svelte';
  import { Command } from '@uifn/components-svelte/command';
  import { Dialog } from '@uifn/components-svelte/dialog';
  import type { CommandSnapshot } from '@uifn/shell';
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
  let snapshot = $state.raw<CommandSnapshot<Context>>(untrack(() => commands.getSnapshot()));

  // Reads every field of plain objects and arrays, so an effect that calls it depends on all of them.
  function readDeep(value: unknown, seen = new Set<unknown>()): void {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return;
    seen.add(value);
    for (const field of Object.values(value)) readDeep(field, seen);
  }

  function setOpen(next: boolean): void {
    if (open === next) return;
    open = next;
    onOpenChange?.(next);
  }

  // The open shortcut also closes the palette, from its search field too.
  $effect(() => {
    const target = shortcutRegistry;
    const shortcutKeys = keys;
    const id = shortcutId;
    if (!target || shortcutKeys === false) return;
    return target.register({ id, keys: shortcutKeys, allowInInput: true, run: () => setOpen(!untrack(() => open)) });
  });

  // Each result gets a short token for its key, so two results never share a key or an element id, and a result
  // keeps its key (and its highlight) while the query changes.
  const tokens = new Map<string, string>();

  // The command list keeps the value and text it last reported until the values passed to it change, so the palette
  // mirrors both and clears them on each opening: nothing chosen or typed in an earlier opening carries over.
  let selection = $state<string | null>(null);
  let fieldText = $state('');

  // The list gets its results only once mounted and open: it highlights the first result when they arrive, and
  // nothing is selected until a result is chosen.
  let mounted = $state(false);
  $effect(() => {
    mounted = true;
  });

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
      }
      wasOpen = isOpen;
    });
  });

  // Searching before the DOM updates means a reopened palette never shows the results of its last session.
  $effect.pre(() => {
    if (!open) return;
    const source = commands;
    const text = query;
    const value = context;
    // A change to any field of a `$state` context searches again; what the registry and its sources read or write
    // while searching is not tracked, so their own bookkeeping never reruns the search.
    readDeep(value);
    untrack(() => {
      void source.search(text, value);
      snapshot = source.getSnapshot();
    });
  });

  // Search sources answer later; their results arrive through the subscription.
  $effect(() => {
    if (!open) return;
    return commands.subscribe((next) => { snapshot = next; });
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
    ...(section.group === undefined ? {} : { group: section.group }),
  }))));

  const commandsOnly = $derived(query.trimStart().startsWith('>'));
  const loading = $derived(snapshot.loading && entries.length === 0);
  const status = $derived(loading ? loadingText : entries.length ? resultsText(entries.length) : emptyText);

  // The palette ranks and filters; the command list shows every result it is given.
  const showAll = () => true;

  let committing = false;
  let discarding = false;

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
    if (discarding) {
      // Put the list back as it was: nothing selected and the field showing the query.
      committing = true;
      queueMicrotask(() => {
        committing = false;
        selection = null;
        fieldText = query;
      });
      return;
    }
    if (typeof key !== 'string') return;
    // The command list also writes the chosen label into the field; the query stays.
    committing = true;
    queueMicrotask(() => { committing = false; });
    void choose(key);
  }

  const navigationKeys = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp']);

  // Results are reached from the search field, never by Tab, so the palette marks the active result itself: the
  // one the field names as its aria-activedescendant.
  let activeId = $state<string | null>(null);
  let watched: { input: HTMLInputElement; observer: MutationObserver } | null = null;

  function watchField(event: FocusEvent): void {
    const input = event.currentTarget as HTMLInputElement;
    if (watched?.input === input) return;
    watched?.observer.disconnect();
    const read = () => { activeId = input.getAttribute('aria-activedescendant'); };
    const observer = new MutationObserver(read);
    observer.observe(input, { attributes: true, attributeFilter: ['aria-activedescendant'] });
    watched = { input, observer };
    read();
  }

  $effect(() => () => {
    watched?.observer.disconnect();
    watched = null;
  });

  const isActive = (key: string) => activeId !== null && activeId.endsWith(`-item-${key}`);

  function handleInputKeydown(event: KeyboardEvent): void {
    const input = event.currentTarget as HTMLInputElement;
    // Space types a space in the search field and never runs the highlighted result, with or without modifiers;
    // a Space that is part of an input method composition is left to it.
    if (event.key === ' ' && !event.isComposing) {
      // Ctrl or Meta with Space stays uncancelled so a shortcut bound to it still sees it; the selection the
      // command list makes from it is discarded.
      if (event.ctrlKey || event.metaKey) {
        discarding = true;
        queueMicrotask(() => { discarding = false; });
        return;
      }
      event.preventDefault();
      input.setRangeText(' ', input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, 'end');
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: ' ', inputType: 'insertText' }));
      return;
    }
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

<Dialog.Root open={open} onOpenChange={setOpen}>
  <Dialog.Portal>
    <Dialog.Backdrop data-uifn-shell-part="command-palette-backdrop" />
    <Dialog.Positioner data-uifn-shell-part="command-palette-positioner">
      <Dialog.Content aria-label={label} class={className} data-uifn-shell-part="command-palette">
        <Command.Root
          items={open && mounted ? items : []}
          filter={showAll}
          nullable
          {open}
          value={selection}
          inputValue={fieldText}
          onValueChange={handleValueChange}
          onInputValueChange={handleInputValueChange}
          data-uifn-shell-part="command-palette-command"
          data-mode={commandsOnly ? 'commands' : 'search'}
        >
          <Command.Label>{label}</Command.Label>
          <Command.Input {placeholder} onfocus={watchField} onkeydown={handleInputKeydown} />
          <Command.List>
            {#each sections as section (section.group ?? null)}
              {#if section.group === undefined}
                {#each section.items as entry (entry.key)}
                  {@render row(entry)}
                {/each}
              {:else}
                <Command.Group value={section.group} aria-label={groupLabel(section.group)}>
                  <Command.GroupHeading value={section.group}>{groupLabel(section.group)}</Command.GroupHeading>
                  {#each section.items as entry (entry.key)}
                    {@render row(entry)}
                  {/each}
                </Command.Group>
              {/if}
            {/each}
            {#if loading}
              <Command.Loading aria-live="off">{loadingText}</Command.Loading>
            {:else if entries.length === 0}
              <Command.Empty aria-live="off">{emptyText}</Command.Empty>
            {/if}
          </Command.List>
        </Command.Root>
        <Dialog.Close aria-label={closeLabel} data-uifn-shell-part="command-palette-close">
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </Dialog.Close>
        <div role="status" data-uifn-shell-part="command-palette-status">{open ? status : ''}</div>
      </Dialog.Content>
    </Dialog.Positioner>
  </Dialog.Portal>
</Dialog.Root>

{#snippet row(entry: Entry)}
  <Command.Item value={entry.key} tabindex={-1} data-highlighted={isActive(entry.key)}>
    {#if entry.icon && icon}
      <span data-uifn-shell-part="command-palette-icon" aria-hidden="true">{@render icon(entry.icon, entry.result)}</span>
    {/if}
    <span data-uifn-shell-part="command-palette-label">{entry.label}</span>
    {#if entry.shortcut}
      {@const hint = labels.describe(entry.shortcut)}
      {#if hint}
        <Command.Shortcut value={entry.key}>{hint}</Command.Shortcut>
      {/if}
    {/if}
  </Command.Item>
{/snippet}
