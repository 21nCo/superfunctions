// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { createCommands, type CommandOptions, type CommandSource, type ShortcutRegistry } from '@uifn/shell';
import PaletteHarness from './fixtures/PaletteHarness.svelte';
import { createReactiveCounter } from './fixtures/reactive-counter.svelte.js';
import ScopedHarness from './fixtures/ScopedHarness.svelte';

afterEach(() => cleanup());

type Context = { user: string };

/** Lets the dialog's deferred focus work and the registry's async runs settle. */
async function settle(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function setup(options: {
  open?: boolean;
  keys?: string | false;
  hintId?: string;
  registry?: CommandOptions;
  source?: CommandSource<Context>;
  onRun?: (result: unknown, succeeded: boolean) => void;
  onShortcuts?: (registry: ShortcutRegistry) => void;
} = {}) {
  const commands = createCommands<Context>({ groupOrder: ['Navigation', 'Create'], ...options.registry });
  const runs: string[] = [];
  const record = (id: string) => (context: Context) => { runs.push(`${id}:${context.user}`); };
  commands.register({ id: 'go-inbox', label: 'Go to inbox', group: 'Navigation', icon: 'inbox', keywords: ['mail'], run: record('go-inbox') });
  commands.register({ id: 'open-settings', label: 'Open settings', group: 'Navigation', icon: 'gear', shortcut: 'open-settings', run: record('open-settings') });
  commands.register({ id: 'new-issue', label: 'New issue', group: 'Create', run: record('new-issue') });
  if (options.source) commands.registerSource(options.source);
  const result = render(PaletteHarness, {
    props: {
      commands,
      open: options.open,
      keys: options.keys,
      hintId: options.hintId,
      onRun: options.onRun,
      onShortcuts: options.onShortcuts,
    },
  });
  return { ...result, commands, runs };
}

const before = () => screen.getByRole('button', { name: 'Before' });
const field = () => screen.getByRole('combobox', { name: 'Command palette' });
const options = () => screen.getAllByRole('option');
const highlighted = () => document.getElementById(field().getAttribute('aria-activedescendant') ?? '');
const status = () => document.querySelector('[data-uifn-shell-part="command-palette-status"]')?.textContent;

async function openWithShortcut(target: HTMLElement = before()): Promise<void> {
  target.focus();
  await fireEvent.keyDown(target, { key: 'k', ctrlKey: true });
  await settle();
}

async function type(text: string): Promise<void> {
  await fireEvent.input(field(), { target: { value: text } });
  await settle();
}

describe('CommandPalette', () => {
  it('opens on Mod+K with grouped, labelled results and focus in the search field', async () => {
    setup();
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    await openWithShortcut();

    const dialog = screen.getByRole('dialog', { name: 'Command palette' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(field());
    expect(field().getAttribute('aria-expanded')).toBe('true');
    const listbox = screen.getByRole('listbox', { name: 'Command palette' });
    expect(field().getAttribute('aria-controls')).toBe(listbox.id);
    expect(screen.getByRole('group', { name: 'Navigation' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Create' })).toBeTruthy();
    expect(options().map((option) => option.textContent?.replace(/\s+/g, ' ').trim()))
      .toEqual(['Go to inbox', 'Open settings Ctrl+,', 'New issue']);
    expect(options()[0].querySelector('svg')?.dataset.icon).toBe('inbox');
    expect(options()[0].querySelector('[data-uifn-shell-part="command-palette-icon"]')?.getAttribute('aria-hidden')).toBe('true');
    expect(highlighted()).toBe(options()[0]);
    expect(status()).toBe('3 results');
  });

  it('closes on Mod+K from the search field and on Escape, returning focus where it was', async () => {
    setup();
    await openWithShortcut();
    await fireEvent.keyDown(field(), { key: 'k', ctrlKey: true });
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(before());

    const after = screen.getByRole('button', { name: 'After' });
    await openWithShortcut(after);
    await fireEvent.keyDown(field(), { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(after);
  });

  it('moves the highlight with the arrow keys and keeps the matching result when the query narrows', async () => {
    setup();
    await openWithShortcut();
    await fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(highlighted()?.textContent).toContain('Open settings');
    await fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(highlighted()?.textContent).toContain('New issue');
    await fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(highlighted()?.textContent).toContain('Go to inbox');
    await fireEvent.keyDown(field(), { key: 'ArrowUp' });
    expect(highlighted()?.textContent).toContain('New issue');
    await fireEvent.keyDown(field(), { key: 'Home' });
    expect(highlighted()?.textContent).toContain('Go to inbox');

    await type('mail');
    expect(options().map((option) => option.textContent?.trim())).toEqual(['Go to inbox']);
    expect(status()).toBe('1 result');
    await type('nothing like this');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(field().hasAttribute('aria-activedescendant')).toBe(false);
    expect(document.querySelector('[data-uifn-part="empty"]')?.textContent?.trim()).toBe('No results');
    expect(status()).toBe('No results');
  });

  it('runs the highlighted command on Enter with the context, then closes and returns focus', async () => {
    const onRun = vi.fn();
    const { runs } = setup({ onRun });
    await openWithShortcut();
    await type('settings');
    await fireEvent.keyDown(field(), { key: 'Enter' });
    await settle();
    expect(runs).toEqual(['open-settings:test-user']);
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ kind: 'command' }), true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(before());
  });

  it('runs a clicked result and keeps focus where the command moves it', async () => {
    const { commands } = setup();
    commands.register({
      id: 'focus-after',
      label: 'Focus after',
      run: () => { document.getElementById('after')?.focus(); },
    });
    await openWithShortcut();
    await type('focus');
    await fireEvent.click(options()[0]);
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'After' }));
  });

  it('reports a command that throws and still closes and returns focus', async () => {
    const onError = vi.fn();
    const onRun = vi.fn();
    const { commands } = setup({ registry: { onError }, onRun });
    commands.register({ id: 'broken', label: 'Broken command', run: () => { throw new Error('test-failure'); } });
    await openWithShortcut();
    await type('broken');
    await fireEvent.keyDown(field(), { key: 'Enter' });
    await settle();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'test-failure' }), { id: 'broken', kind: 'command' });
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ kind: 'command' }), false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(before());
  });

  it('shows async source results under their own group after a loading state', async () => {
    let resolve: (items: { id: string; label: string; run: () => void }[]) => void = () => undefined;
    const personRun = vi.fn();
    const search = vi.fn((query: string, context: Context) => {
      expect(context.user).toBe('test-user');
      return new Promise<{ id: string; label: string; run: () => void }[]>((done) => { resolve = done; })
        .then((items) => items.filter((item) => item.label.toLowerCase().includes(query.toLowerCase())));
    });
    setup({ source: { id: 'people', search } });
    await openWithShortcut();
    await type('zz');
    expect(document.querySelector('[data-uifn-part="loading"]')?.textContent?.trim()).toBe('Searching…');
    expect(status()).toBe('Searching…');
    resolve([{ id: 'p1', label: 'Zz Test Person', run: personRun }]);
    await settle();
    expect(screen.getByRole('group', { name: 'People' })).toBeTruthy();
    expect(options().map((option) => option.textContent?.trim())).toEqual(['Zz Test Person']);
    expect(status()).toBe('1 result');
    await fireEvent.keyDown(field(), { key: 'Enter' });
    await settle();
    expect(personRun).toHaveBeenCalledWith({ user: 'test-user' });
  });

  it('searches commands alone in > mode', async () => {
    const search = vi.fn(() => [{ id: 'p1', label: 'New person', run: () => undefined }]);
    setup({ source: { id: 'people', search } });
    await openWithShortcut();
    await type('new');
    expect(options().map((option) => option.textContent?.trim())).toEqual(['New issue', 'New person']);
    search.mockClear();
    await type('> new');
    expect(search).not.toHaveBeenCalled();
    expect(options().map((option) => option.textContent?.trim())).toEqual(['New issue']);
    expect(document.querySelector('[data-uifn-shell-part="command-palette-command"]')?.getAttribute('data-mode')).toBe('commands');
  });

  it('starts each opening from an empty query', async () => {
    setup();
    await openWithShortcut();
    await type('inbox');
    expect(options()).toHaveLength(1);
    await fireEvent.keyDown(field(), { key: 'Escape' });
    await settle();
    await openWithShortcut();
    expect((field() as HTMLInputElement).value).toBe('');
    expect(options()).toHaveLength(3);
  });

  it('runs the same command again in a later opening and reopens with an empty, expanded field', async () => {
    const { runs } = setup();
    await openWithShortcut();
    await fireEvent.keyDown(field(), { key: 'Enter' });
    await settle();
    expect(runs).toEqual(['go-inbox:test-user']);
    await openWithShortcut();
    expect((field() as HTMLInputElement).value).toBe('');
    expect(field().getAttribute('aria-expanded')).toBe('true');
    expect(options()[0].getAttribute('aria-selected')).not.toBe('true');
    await fireEvent.keyDown(field(), { key: 'Enter' });
    await settle();
    expect(runs).toEqual(['go-inbox:test-user', 'go-inbox:test-user']);
    await openWithShortcut();
    await type('inbox');
    await fireEvent.keyDown(field(), { key: 'Escape' });
    await settle();
    await openWithShortcut();
    expect(field().getAttribute('aria-expanded')).toBe('true');
  });

  it('types a space instead of running the highlighted result', async () => {
    const { runs } = setup();
    await openWithShortcut();
    await type('new');
    const input = field() as HTMLInputElement;
    input.setSelectionRange(1, 1);
    // The event stays uncancelled, so the browser types the space; the field and caret are left as they were.
    const notCancelled = await fireEvent.keyDown(input, { key: ' ' });
    await settle();
    expect(notCancelled).toBe(true);
    expect(runs).toEqual([]);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(input.value).toBe('new');
    expect(input.selectionStart).toBe(1);
    await fireEvent.keyDown(input, { key: 'Enter' });
    await settle();
    expect(runs).toEqual(['new-issue:test-user']);
  });

  it('keeps results out of the Tab order and marks the active one', async () => {
    setup();
    await openWithShortcut();
    for (const option of options()) expect(option.tabIndex).toBe(-1);
    expect(options().map((option) => option.hasAttribute('data-highlighted'))).toEqual([true, false, false]);
    await fireEvent.keyDown(field(), { key: 'ArrowDown' });
    await settle();
    expect(options().map((option) => option.hasAttribute('data-highlighted'))).toEqual([false, true, false]);
  });

  it('never runs a result on a modified Space', async () => {
    const { runs } = setup();
    await openWithShortcut();
    await fireEvent.keyDown(field(), { key: ' ', ctrlKey: true });
    await fireEvent.keyDown(field(), { key: ' ', metaKey: true });
    await settle();
    expect(runs).toEqual([]);
    expect((field() as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('searches once per change, even when a source writes reactive state', async () => {
    const counter = createReactiveCounter();
    const search = vi.fn(() => { counter.count += 1; return []; });
    setup({ source: { id: 'people', search } });
    await openWithShortcut();
    expect(search).toHaveBeenCalledTimes(1);
    await type('a');
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('leaves Ctrl+Space to a shortcut bound to it', async () => {
    const { runs } = setup({ keys: 'Ctrl+Space' });
    await openWithShortcut();
    expect(screen.queryByRole('dialog')).toBeNull();
    before().focus();
    await fireEvent.keyDown(before(), { key: ' ', code: 'Space', ctrlKey: true });
    await settle();
    expect(screen.getByRole('dialog')).toBeTruthy();
    await fireEvent.keyDown(field(), { key: ' ', code: 'Space', ctrlKey: true });
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(runs).toEqual([]);
  });

  it('searches again when it is given a new context', async () => {
    const commands = createCommands<{ user: string; section?: string }>();
    commands.register({ id: 'archive', label: 'Archive message', when: (value) => value.section === 'inbox', run: () => undefined });
    commands.register({ id: 'complete', label: 'Complete task', when: (value) => value.section === 'tasks', run: () => undefined });
    const { rerender } = render(PaletteHarness, { props: { commands, open: true, context: { user: 'test-user', section: 'inbox' } } });
    await settle();
    expect(options().map((option) => option.textContent?.trim())).toEqual(['Archive message']);
    await rerender({ context: { user: 'test-user', section: 'tasks' } });
    await settle();
    expect(options().map((option) => option.textContent?.trim())).toEqual(['Complete task']);
  });

  it('keeps its results and pending sources when something else searches the same registry', async () => {
    let release: (items: { id: string; label: string; run: () => void }[]) => void = () => undefined;
    let paletteSignal: AbortSignal | undefined;
    const search = vi.fn((query: string, context: Context, signal: AbortSignal) => {
      if (context.user !== 'test-user') return [{ id: 'other', label: 'Doc for someone else', run: vi.fn() }];
      if (query === 'doc') paletteSignal = signal;
      if (query !== 'doc') return [];
      return new Promise<{ id: string; label: string; run: () => void }[]>((done) => { release = done; });
    });
    const { commands, runs } = setup({ source: { id: 'people', search } });
    commands.register({ id: 'doc-command', label: 'Doc settings', run: () => { runs.push('doc-command'); } });
    await openWithShortcut();
    await type('doc ');
    expect(status()).toBe('1 result');
    await commands.search('doc', { user: 'other-user' });
    await commands.search('zz', { user: 'other-user' });
    await settle();
    expect(paletteSignal?.aborted).toBe(false);
    expect(options().map((option) => option.textContent?.trim())).toEqual(['Doc settings']);
    release([{ id: 'p1', label: 'Doc Test Person', run: vi.fn() }]);
    await settle();
    expect(options().map((option) => option.textContent?.trim())).toEqual(['Doc settings', 'Doc Test Person']);
    expect(document.querySelector('[data-uifn-part="loading"]')).toBeNull();
  });

  it('keeps an open palette where it is when the container changes, and moves it on the next opening', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    try {
      const { rerender, runs } = setup();
      await openWithShortcut();
      await fireEvent.keyDown(field(), { key: 'ArrowDown' });
      await settle();
      await rerender({ container: host });
      await settle();
      expect(host.contains(screen.getByRole('dialog'))).toBe(false);
      expect(highlighted()).toBe(options()[1]);
      await fireEvent.keyDown(field(), { key: 'Enter' });
      await settle();
      expect(runs).toEqual(['open-settings:test-user']);
      await openWithShortcut();
      expect(host.contains(screen.getByRole('dialog'))).toBe(true);
    } finally {
      host.remove();
    }
  });

  it('opens in a container passed in the same update as open', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    try {
      const { rerender } = setup();
      await settle();
      await rerender({ container: host, open: true });
      await settle();
      expect(host.contains(screen.getByRole('dialog'))).toBe(true);
      expect(highlighted()).toBe(options()[0]);
    } finally {
      host.remove();
    }
  });

  it('clears its results when the registry is destroyed while open', async () => {
    const { commands } = setup();
    await openWithShortcut();
    expect(options()).toHaveLength(3);
    commands.destroy();
    await settle();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(status()).toBe('No results');
  });

  it('cancels the sources it is waiting on when it closes', async () => {
    let signal: AbortSignal | undefined;
    const search = vi.fn((query: string, _context: Context, requestSignal: AbortSignal) => {
      if (query === 'zz') signal = requestSignal;
      return query === 'zz' ? new Promise<never>(() => undefined) : [];
    });
    setup({ source: { id: 'people', search } });
    await openWithShortcut();
    await type('zz');
    expect(signal?.aborted).toBe(false);
    await fireEvent.keyDown(field(), { key: 'Escape' });
    await settle();
    expect(signal?.aborted).toBe(true);
  });

  it('gives groups distinct ids even when their names normalize alike', async () => {
    const commands = createCommands<Context>();
    commands.register({ id: 'a', label: 'Alpha', group: 'ナビゲーション', run: () => undefined });
    commands.register({ id: 'b', label: 'Beta', group: '作成', run: () => undefined });
    commands.register({ id: 'c', label: 'Gamma', group: 'Go to', run: () => undefined });
    commands.register({ id: 'd', label: 'Delta', group: 'Go-to', run: () => undefined });
    render(PaletteHarness, { props: { commands, open: true } });
    await settle();
    const groups = screen.getAllByRole('group');
    expect(groups.map((group) => group.getAttribute('aria-label')).sort()).toEqual(['Go to', 'Go-to', 'ナビゲーション', '作成'].sort());
    const ids = [...document.querySelectorAll('[data-uifn-part="group"], [data-uifn-part="groupHeading"]')].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('portals into a given container, so a shortcut scoped to it closes the palette from the field', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    try {
      const commands = createCommands<Context>();
      const { rerender } = render(ScopedHarness, { props: { commands, target: host }, target: host });
      await settle();
      // The container can arrive after mount.
      await rerender({ container: host });
      await settle();
      const opener = screen.getByRole('button', { name: 'Scoped' });
      opener.focus();
      await fireEvent.keyDown(opener, { key: 'k', ctrlKey: true });
      await settle();
      expect(host.contains(screen.getByRole('dialog'))).toBe(true);
      await fireEvent.keyDown(field(), { key: 'k', ctrlKey: true });
      await settle();
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      host.remove();
    }
  });

  it('offers a named close button that returns focus', async () => {
    setup();
    await openWithShortcut();
    await fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(before());
  });

  it('scrolls the highlighted result into view as the keyboard moves', async () => {
    setup();
    await openWithShortcut();
    const scrolled: Element[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
    try {
      await fireEvent.keyDown(field(), { key: 'End' });
      await settle();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
    expect(highlighted()).toBe(options()[2]);
    expect(scrolled.at(-1)).toBe(options()[2]);
  });

  it('keeps results whose ids would collide apart', async () => {
    const run = vi.fn();
    const { commands } = setup({ source: { id: 'a:b', search: () => [{ id: 'c', label: 'Zq one', run }] } });
    commands.registerSource({ id: 'a', search: () => [{ id: 'b:c', label: 'Zq two', run }] });
    commands.register({ id: 'zq_x', label: 'Zq three', run });
    commands.register({ id: 'zq-x', label: 'Zq four', run });
    await openWithShortcut();
    await type('zq');
    const labels = options().map((option) => option.textContent?.trim()).sort();
    expect(labels).toEqual(['Zq four', 'Zq one', 'Zq three', 'Zq two']);
    expect(new Set(options().map((option) => option.id)).size).toBe(4);
  });

  it('runs a chosen command once, on the registry it was chosen from', async () => {
    const first = vi.fn();
    const commands = createCommands<Context>();
    commands.register({ id: 'only', label: 'Only command', run: first });
    const replacement = createCommands<Context>();
    const { rerender } = render(PaletteHarness, {
      props: { commands, open: true, onOpenChange: (next: boolean) => { if (!next) void rerender({ commands: replacement }); } },
    });
    await settle();
    await fireEvent.keyDown(field(), { key: 'Enter' });
    await fireEvent.keyDown(field(), { key: 'Enter' });
    await settle();
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('opens through the bindable open prop and leaves the keys out with keys={false}', async () => {
    const { rerender } = setup({ keys: false });
    await openWithShortcut();
    expect(screen.queryByRole('dialog')).toBeNull();
    await rerender({ open: true });
    await settle();
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeTruthy();
  });

  it('labels shortcuts with ShortcutHint and follows later registrations', async () => {
    let registry: ShortcutRegistry | undefined;
    setup({ hintId: 'later', onShortcuts: (value) => { registry = value; } });
    await settle();
    const hint = screen.getByTestId('hint');
    expect(hint.querySelector('kbd')).toBeNull();
    const unregister = registry!.register({ id: 'later', keys: 'Shift+G then I', run: () => undefined });
    await settle();
    expect(hint.querySelector('kbd')?.textContent).toBe('Shift+G then I');
    expect(registry!.describeShortcut('command-palette')).toBe('Ctrl+K');
    unregister();
    await settle();
    expect(hint.querySelector('kbd')).toBeNull();
  });

  it('labels the palette\'s own shortcut, registered in the same update as the hint', async () => {
    setup({ hintId: 'command-palette' });
    await settle();
    expect(screen.getByTestId('hint').querySelector('kbd')?.textContent).toBe('Ctrl+K');
  });

  it('destroys the shared registry when the root unmounts', async () => {
    let registry: ShortcutRegistry | undefined;
    const { unmount } = setup({ onShortcuts: (value) => { registry = value; } });
    await settle();
    unmount();
    expect(() => registry!.register({ id: 'late', keys: 'Mod+L', run: () => undefined })).toThrow();
  });

  it('closes once on Escape when Escape is its own key', async () => {
    setup({ keys: 'Escape' });
    before().focus();
    await fireEvent.keyDown(before(), { key: 'Escape' });
    await settle();
    expect(screen.getByRole('dialog')).toBeTruthy();
    await fireEvent.keyDown(field(), { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(before());
    // Escape from outside the dialog's content while it is open also closes it once.
    await fireEvent.keyDown(before(), { key: 'Escape' });
    await settle();
    expect(screen.getByRole('dialog')).toBeTruthy();
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    // An Escape sent to the window alone never reaches the dialog, so the shortcut closes the palette.
    await fireEvent.keyDown(before(), { key: 'Escape' });
    await settle();
    expect(screen.getByRole('dialog')).toBeTruthy();
    await fireEvent.keyDown(window, { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('marks Escape on the document it is mounted in, where its dialog listens, not the portal target\'s', async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    const frameDocument = frame.contentDocument!;
    const host = document.body.appendChild(document.createElement('div'));
    const captures = (target: Document) => {
      const spy = vi.spyOn(target, 'addEventListener');
      return () => spy.mock.calls.filter(([type, , options]) => type === 'keydown' && options === true).map(([, listener]) => listener);
    };
    try {
      // Mounted in the frame's document and portalled into the top one: the marker listens on the frame's document.
      const commands = createCommands<Context>();
      const frameCaptures = captures(frameDocument);
      const topCaptures = captures(document);
      const { rerender } = render(PaletteHarness, { props: { commands, container: host }, target: frameDocument.body });
      await settle();
      expect(frameCaptures()).toHaveLength(0);
      await rerender({ open: true });
      await settle();
      expect(host.querySelector('[data-uifn-shell-part="command-palette"]')).not.toBeNull();
      expect(frameCaptures()).toHaveLength(1);
      expect(topCaptures()).toHaveLength(0);
      const removed = vi.spyOn(frameDocument, 'removeEventListener');
      await rerender({ open: false });
      await settle();
      expect(removed.mock.calls.some(([type, listener, options]) => type === 'keydown' && listener === frameCaptures()[0] && options === true)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      cleanup();
      frame.remove();
      host.remove();
    }
  });

  it('runs the highlighted result once on Mod+Enter when that is its own key, and stays closed', async () => {
    const { runs } = setup({ keys: 'Mod+Enter' });
    before().focus();
    await fireEvent.keyDown(before(), { key: 'Enter', ctrlKey: true });
    await settle();
    expect(screen.getByRole('dialog')).toBeTruthy();
    await type('new');
    await fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true });
    await settle();
    expect(runs).toEqual(['new-issue:test-user']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the caret where a character is typed in the middle of the query', async () => {
    setup();
    await openWithShortcut();
    await type('nw');
    const input = field() as HTMLInputElement;
    input.value = 'new';
    input.setSelectionRange(2, 2);
    await fireEvent.input(input);
    await settle();
    expect(input.value).toBe('new');
    expect(input.selectionStart).toBe(2);
    expect(options().map((option) => option.textContent?.trim())).toEqual(['New issue']);
  });

  it('shows a command registered while it is open', async () => {
    const { commands } = setup();
    await openWithShortcut();
    await type('issue');
    expect(options()).toHaveLength(1);
    commands.register({ id: 'close-issue', label: 'Close issue', run: () => undefined });
    await settle();
    expect(options().map((option) => option.textContent?.trim())).toEqual(['New issue', 'Close issue']);
  });

  it('reports a shortcut it cannot register and still opens through the open prop', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { rerender } = setup({
        onShortcuts: (registry) => { registry.register({ id: 'command-palette', keys: 'Mod+J', run: () => undefined }); },
      });
      await settle();
      expect(report).toHaveBeenCalledWith(
        'UIfn command palette could not register its shortcut "command-palette".',
        expect.objectContaining({ name: 'ShortcutError' }),
      );
      await openWithShortcut();
      expect(screen.queryByRole('dialog')).toBeNull();
      await rerender({ open: true });
      await settle();
      expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeTruthy();
    } finally {
      report.mockRestore();
    }
  });
});
