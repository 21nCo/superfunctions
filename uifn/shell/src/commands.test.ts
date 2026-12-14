import { describe, expect, it, vi } from 'vitest';
import { createCommands, type Command, type CommandSearchItem, type CommandSnapshot } from './commands';

function command<Context = void>(
  id: string,
  label: string,
  properties: Partial<Command<Context>> = {},
): Command<Context> {
  return { id, label, run() {}, ...properties };
}

function resultIds<Context>(snapshot: CommandSnapshot<Context>): string[] {
  return snapshot.results.map(({ item }) => item.id);
}

describe('createCommands', () => {
  it('ranks locale-aware exact labels, label prefixes, word prefixes, keywords, then substrings', async () => {
    const registry = createCommands();
    registry.register(command('substring', 'Internet plan'));
    registry.register(command('keyword', 'Settings', { keywords: ['Network'] }));
    registry.register(command('word', 'Open network page'));
    registry.register(command('prefix', 'Network logs'));
    registry.register(command('exact', 'Net'));
    registry.register(command('unmatched', 'Go home'));
    expect(resultIds(await registry.search('NET', undefined))).toEqual(['exact', 'prefix', 'word', 'keyword', 'substring']);

    registry.register(command('accent', 'Café'));
    expect(resultIds(await registry.search('cafe', undefined))).toEqual(['accent']);
  });

  it('matches accented labels from an unaccented prefix in the registry locale', async () => {
    const registry = createCommands({ locale: 'fr' });
    registry.register(command('settings', 'Réglages'));
    registry.register(command('open-settings', 'Ouvrir les réglages'));
    registry.register(command('caffeine', 'Caféine', { keywords: ['décaféiné'] }));
    registry.register(command('other', 'Rechercher'));
    expect(resultIds(await registry.search('reg', undefined))).toEqual(['settings', 'open-settings']);
    expect(resultIds(await registry.search('cafei', undefined))).toEqual(['caffeine']);
    expect(resultIds(await registry.search('feine', undefined))).toEqual(['caffeine']);
  });

  it('filters and runs commands using the current context', async () => {
    const registry = createCommands<{ admin: boolean }>();
    const run = vi.fn();
    registry.register(command('workspace-settings', 'Workspace settings', { when: ({ admin }) => admin, run }));
    expect(resultIds(await registry.search('settings', { admin: false }))).toEqual([]);
    expect(await registry.run('workspace-settings', { admin: false })).toBe(false);
    const context = { admin: true };
    const snapshot = await registry.search('settings', context);
    expect(resultIds(snapshot)).toEqual(['workspace-settings']);
    expect(await registry.run(snapshot.results[0], context)).toBe(true);
    expect(run).toHaveBeenCalledExactlyOnceWith(context);
  });

  it('uses recency before configured group order and label to break rank ties', async () => {
    const registry = createCommands({ groupOrder: ['first', 'first', 'second'] });
    registry.register(command('unlisted', 'Aardvark item'));
    registry.register(command('second', 'Archive item', { group: 'second' }));
    registry.register(command('first-b', 'Open item', { group: 'first' }));
    registry.register(command('first-a', 'Create item', { group: 'first' }));
    expect(resultIds(await registry.search('', undefined))).toEqual(['first-a', 'first-b', 'second', 'unlisted']);
    await registry.run('second', undefined);
    expect(resultIds(await registry.search('', undefined))).toEqual(['second', 'first-a', 'first-b', 'unlisted']);
  });

  it('breaks label ties with the locale sort order', async () => {
    const registry = createCommands({ locale: 'de' });
    registry.register(command('change', 'Ändern'));
    registry.register(command('actions', 'Aktionen'));
    registry.register(command('item-10', 'Item 10'));
    registry.register(command('item-2', 'Item 2'));
    expect(resultIds(await registry.search('', undefined))).toEqual(['actions', 'change', 'item-2', 'item-10']);
  });

  it('keeps commands before external results and skips external sources in command mode', async () => {
    const registry = createCommands();
    const search = vi.fn(() => Promise.resolve([command('document', 'Known document')]));
    registry.register(command('command', 'Known command'));
    registry.registerSource({ id: 'documents', search });
    const updates = vi.fn();
    registry.subscribe(updates);
    const result = await registry.search('known', undefined);
    expect(result.results.map(({ kind }) => kind)).toEqual(['command', 'source']);
    expect(updates).toHaveBeenCalledWith(expect.objectContaining({ loading: true }));
    expect(resultIds(await registry.search('  > known ', undefined))).toEqual(['command']);
    expect(registry.getSnapshot()).toMatchObject({ query: 'known', commandsOnly: true, loading: false });
    expect(search).toHaveBeenCalledOnce();
  });

  it('aborts old searches and drops results returned after the query changed', async () => {
    const registry = createCommands();
    let resolveOld = (_items: CommandSearchItem<void>[]) => {};
    let oldSignal: AbortSignal | undefined;
    registry.registerSource({
      id: 'documents',
      search(query, _context, signal) {
        if (query === 'old') {
          oldSignal = signal;
          return new Promise((resolve) => { resolveOld = resolve; });
        }
        return [command('new-document', 'New document')];
      },
    });
    const updates = vi.fn();
    registry.subscribe(updates);
    const stale = registry.search('old', undefined);
    expect(oldSignal?.aborted).toBe(false);
    expect(resultIds(await registry.search('new', undefined))).toEqual(['new-document']);
    expect(oldSignal?.aborted).toBe(true);
    const updateCount = updates.mock.calls.length;
    resolveOld([command('old-document', 'Old document')]);
    expect(resultIds(await stale)).toEqual(['new-document']);
    expect(updates).toHaveBeenCalledTimes(updateCount);
  });

  it('keeps a newer search started by an abort listener', async () => {
    const registry = createCommands();
    let newest: Promise<CommandSnapshot<void>> | undefined;
    registry.registerSource({
      id: 'documents',
      search(query, _context, signal) {
        if (query === 'old') {
          return new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              newest = registry.search('newest', undefined);
              resolve([]);
            }, { once: true });
          });
        }
        return [command(query, query)];
      },
    });
    const stale = registry.search('old', undefined);
    await registry.search('middle', undefined);
    await newest;
    await stale;
    expect(resultIds(registry.getSnapshot())).toEqual(['newest']);
  });

  it.each([
    { name: 'synchronous', run: () => { throw new Error('test-action-failed'); } },
    { name: 'asynchronous', run: async () => { throw new Error('test-action-failed'); } },
  ])('reports a $name command failure and can still run another command', async ({ run }) => {
    const onError = vi.fn();
    const registry = createCommands({ onError });
    const succeeding = vi.fn();
    registry.register(command('failing', 'Failing command', { run }));
    registry.register(command('succeeding', 'Working command', { run: succeeding }));
    expect(await registry.run('failing', undefined)).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'test-action-failed' }), {
      id: 'failing', kind: 'command',
    });
    expect(await registry.run('succeeding', undefined)).toBe(true);
    expect(succeeding).toHaveBeenCalledOnce();
  });

  it('keeps successful sources available when a source fails', async () => {
    const onError = vi.fn();
    const registry = createCommands({ onError });
    const run = vi.fn();
    registry.registerSource({ id: 'broken', search: async () => { throw new Error('test-source-failed'); } });
    registry.registerSource({ id: 'documents', search: () => [command('document', 'A document', { run })] });
    const snapshot = await registry.search('document', undefined);
    expect(resultIds(snapshot)).toEqual(['document']);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'test-source-failed' }), {
      id: 'broken', kind: 'source',
    });
    expect(await registry.run(snapshot.results[0], undefined)).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('skips commands with a throwing predicate while leaving other results usable', async () => {
    const onError = vi.fn();
    const registry = createCommands({ onError });
    const when = () => { throw new Error('test-predicate-failed'); };
    registry.register(command('broken', 'Broken command', { when }));
    registry.register(command('working', 'Working command'));
    expect(resultIds(await registry.search('', undefined))).toEqual(['working']);
    expect(await registry.run('broken', undefined)).toBe(false);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'test-predicate-failed' }), {
      id: 'broken', kind: 'command',
    });
  });

  it('does not run a source result after its original registration is removed', async () => {
    const registry = createCommands();
    const run = vi.fn();
    const source = { id: 'docs', search: () => [command('document', 'A document', { run })] };
    const unregister = registry.registerSource(source);
    const snapshot = await registry.search('', undefined);
    unregister();
    registry.registerSource(source);
    expect(await registry.run(snapshot.results[0], undefined)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('does not execute a command that unregisters during its availability check', async () => {
    const registry = createCommands();
    const run = vi.fn();
    const item = command('changing', 'Changing command', { when: () => { remove(); return true; }, run });
    const remove = registry.register(item);
    expect(await registry.run('changing', undefined)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects a saved command after its original registration is removed', async () => {
    const registry = createCommands();
    const run = vi.fn();
    const item = command('document', 'A document', { run });
    const remove = registry.register(item);
    const { results } = await registry.search('', undefined);
    remove();
    registry.register(item);
    expect(await registry.run(results[0], undefined)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('does not start further providers if one synchronously starts a newer search', async () => {
    const registry = createCommands();
    const skipped = vi.fn(() => []);
    registry.registerSource({
      id: 'replacement',
      search() {
        void registry.search('> fresh', undefined);
        return [];
      },
    });
    registry.registerSource({ id: 'skipped', search: skipped });
    expect((await registry.search('old', undefined)).query).toBe('fresh');
    expect(skipped).not.toHaveBeenCalled();
  });

  it('does not invoke a provider removed by an earlier provider before it starts', async () => {
    const registry = createCommands();
    const skipped = vi.fn(() => []);
    registry.registerSource({
      id: 'first',
      search() {
        remove();
        return [command('document', 'A document')];
      },
    });
    const remove = registry.registerSource({ id: 'skipped', search: skipped });
    const snapshot = await registry.search('', undefined);
    expect(resultIds(snapshot)).toEqual(['document']);
    expect(snapshot.loading).toBe(false);
    expect(skipped).not.toHaveBeenCalled();
  });

  it('aborts a removed source and settles the search even if the source ignores the abort', async () => {
    const registry = createCommands();
    let signal: AbortSignal | undefined;
    const remove = registry.registerSource({
      id: 'slow',
      search(_query, _context, currentSignal) {
        signal = currentSignal;
        return new Promise(() => {});
      },
    });
    const pending = registry.search('old', undefined);
    expect(signal?.aborted).toBe(false);
    remove();
    const snapshot = await pending;
    expect(signal?.aborted).toBe(true);
    expect(snapshot).toMatchObject({ query: 'old', loading: false });
  });

  it('removes published rows on unregister while retaining the in-flight search', async () => {
    const registry = createCommands();
    const removeCommand = registry.register(command('plain', 'Plain command'));
    const removeSource = registry.registerSource({ id: 'fast', search: () => [command('document', 'Document')] });
    registry.registerSource({ id: 'slow', search: () => new Promise(() => {}) });
    const pending = registry.search('', undefined);
    await vi.waitFor(() => expect(resultIds(registry.getSnapshot())).toEqual(['plain', 'document']));
    removeCommand();
    expect(resultIds(registry.getSnapshot())).toEqual(['document']);
    removeSource();
    expect(registry.getSnapshot()).toMatchObject({ query: '', loading: true, results: [] });
    await registry.search('> new', undefined);
    await pending;
  });

  it('does not abort a provider after its search finished', async () => {
    const registry = createCommands();
    const aborted = vi.fn();
    registry.registerSource({
      id: 'documents',
      search(_query, _context, signal) {
        signal.addEventListener('abort', aborted, { once: true });
        return [];
      },
    });
    await registry.search('old', undefined);
    await registry.search('> new', undefined);
    expect(aborted).not.toHaveBeenCalled();
  });

  it('notifies each subscriber of the newest snapshot only once during a nested search', async () => {
    const registry = createCommands();
    registry.subscribe(({ query }) => {
      if (query === 'old') void registry.search('new', undefined);
    });
    const second = vi.fn();
    registry.subscribe(second);
    second.mockClear();
    await registry.search('old', undefined);
    expect(second).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query: 'new' }));
  });

  it('publishes fast results while a slow source is outstanding and stops waiting on cancellation', async () => {
    const registry = createCommands();
    registry.registerSource({ id: 'slow', search: () => new Promise(() => {}) });
    registry.registerSource({ id: 'fast', search: () => [command('fast', 'Fast result')] });
    const old = registry.search('old', undefined);
    await vi.waitFor(() => expect(resultIds(registry.getSnapshot())).toEqual(['fast']));
    expect(registry.getSnapshot().loading).toBe(true);
    await registry.search('> new', undefined);
    expect((await old).query).toBe('new');
    expect(registry.getSnapshot().loading).toBe(false);
  });

  it('publishes a source batch larger than the function argument limit', async () => {
    const registry = createCommands();
    const item = command('document', 'Test document');
    const items = Array.from({ length: 150_000 }, (_, index) => ({ ...item, id: `test-document-${index}` }));
    registry.registerSource({ id: 'documents', search: () => items });
    const snapshot = await registry.search('', undefined);
    expect(snapshot.loading).toBe(false);
    expect(snapshot.results).toHaveLength(items.length);
  });

  it('keeps searching even when a subscriber throws while sources are loading', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const registry = createCommands();
      registry.registerSource({ id: 'documents', search: () => [command('document', 'A document')] });
      registry.subscribe(({ loading }) => {
        if (loading) throw new Error('test-subscriber-failed');
      });
      expect(resultIds(await registry.search('', undefined))).toEqual(['document']);
      expect(registry.getSnapshot().loading).toBe(false);
      expect(consoleError).toHaveBeenCalledOnce();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('contains rejected subscriber and error-handler promises', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const registry = createCommands({ onError: async () => { throw new Error('test-reporter-failed'); } });
      registry.subscribe(async ({ query }) => {
        if (query) throw new Error('test-async-subscriber-failed');
      });
      registry.register(command('broken', 'Broken command', { run: () => { throw new Error('test-command-failed'); } }));
      expect(resultIds(await registry.search('broken', undefined))).toEqual(['broken']);
      expect(await registry.run('broken', undefined)).toBe(false);
      await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(2));
    } finally {
      consoleError.mockRestore();
    }
  });

  it('reports a failed predicate once per search even when multiple sources publish', async () => {
    const onError = vi.fn();
    const registry = createCommands({ onError });
    registry.register(command('broken', 'Broken command', { when: () => { throw new Error('test-predicate-failed'); } }));
    for (const id of ['docs', 'files']) registry.registerSource({ id, search: () => [] });
    await registry.search('', undefined);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('reorders matching commands using current recency when source results arrive', async () => {
    const registry = createCommands();
    const when = vi.fn(() => true);
    registry.register(command('alpha', 'Alpha', { when }));
    registry.register(command('zulu', 'Zulu', { when }));
    let finish = (_items: CommandSearchItem<void>[]) => {};
    registry.registerSource({ id: 'docs', search: () => new Promise((resolve) => { finish = resolve; }) });
    const pending = registry.search('', undefined);
    expect(resultIds(registry.getSnapshot())).toEqual(['alpha', 'zulu']);
    await registry.run('zulu', undefined);
    when.mockClear();
    finish([command('document', 'Document')]);
    expect(resultIds(await pending)).toEqual(['zulu', 'alpha', 'document']);
    expect(when).not.toHaveBeenCalled();
  });

  it('does not evaluate a command removed by an earlier predicate', async () => {
    const registry = createCommands();
    const removed = vi.fn(() => true);
    registry.register(command('remover', 'Remover', { when: () => { remove(); return true; } }));
    const remove = registry.register(command('removed', 'Removed', { when: removed }));
    const result = await registry.search('', undefined);
    expect(resultIds(result)).toEqual(['remover']);
    expect(removed).not.toHaveBeenCalled();
  });

  it('stops evaluating old predicates when one starts a newer search', async () => {
    const registry = createCommands<{ obsolete: boolean }>();
    const laterPredicate = vi.fn(() => true);
    registry.register(command('restart', 'Restart search', {
      when({ obsolete }) {
        if (obsolete) void registry.search('new', { obsolete: false });
        return false;
      },
    }));
    registry.register(command('new', 'New command', { when: laterPredicate }));
    const result = await registry.search('old', { obsolete: true });
    expect(result.query).toBe('new');
    expect(laterPredicate).toHaveBeenCalledExactlyOnceWith({ obsolete: false });
  });

  it('keeps duplicate callback subscriptions independent', async () => {
    const registry = createCommands();
    const listener = vi.fn();
    const first = registry.subscribe(listener);
    const second = registry.subscribe(listener);
    listener.mockClear();
    first();
    await registry.search('first', undefined);
    expect(listener).toHaveBeenCalledOnce();
    second();
    await registry.search('second', undefined);
    expect(listener).toHaveBeenCalledOnce();
  });

  it('keeps each search session independent of the others and of the shared one', async () => {
    const registry = createCommands<{ user: string }>();
    registry.register(command('docs', 'Open docs'));
    let release: (items: CommandSearchItem<{ user: string }>[]) => void = () => undefined;
    const seen: AbortSignal[] = [];
    registry.registerSource({
      id: 'people',
      search: (query, _context, signal) => {
        seen.push(signal);
        return query === 'doc' ? new Promise((resolve) => { release = resolve; }) : [];
      },
    });
    const palette = registry.createSearch();
    const listener = vi.fn();
    palette.subscribe(listener);
    listener.mockClear();
    const pending = palette.search(' doc ', { user: 'test-user' });
    expect(palette.getSnapshot()).toMatchObject({ query: 'doc', loading: true });

    await registry.search('other', { user: 'other-user' });
    await registry.createSearch().search('> doc', { user: 'other-user' });
    expect(seen[0]?.aborted).toBe(false);
    expect(palette.getSnapshot()).toMatchObject({ query: 'doc', loading: true });
    expect(registry.getSnapshot().query).toBe('other');

    release([{ id: 'p1', label: 'Doc Person', run() {} }]);
    expect(resultIds(await pending)).toEqual(['docs', 'p1']);
    expect(palette.getSnapshot().loading).toBe(false);
    expect(listener.mock.calls.every(([snapshot]) => (snapshot as CommandSnapshot<unknown>).query === 'doc')).toBe(true);
  });

  it('removes unregistered rows from every session and stops a destroyed one', async () => {
    const registry = createCommands();
    const unregister = registry.register(command('docs', 'Open docs'));
    const first = registry.createSearch();
    const second = registry.createSearch();
    await first.search('doc', undefined);
    await second.search('> doc', undefined);
    unregister();
    expect(resultIds(first.getSnapshot())).toEqual([]);
    expect(resultIds(second.getSnapshot())).toEqual([]);

    registry.register(command('docs', 'Open docs'));
    const listener = vi.fn();
    second.subscribe(listener);
    listener.mockClear();
    second.destroy();
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ query: '', loading: false, results: [] }));
    expect(resultIds(await second.search('doc', undefined))).toEqual([]);
    expect(listener).toHaveBeenCalledOnce();
    expect(resultIds(await first.search('doc', undefined))).toEqual(['docs']);
  });

  it('closes every session when the registry is destroyed', async () => {
    const registry = createCommands();
    registry.register(command('docs', 'Open docs'));
    const session = registry.createSearch();
    await session.search('doc', undefined);
    const listener = vi.fn();
    session.subscribe(listener);
    listener.mockClear();
    registry.destroy();
    expect(listener).toHaveBeenCalledOnce();
    expect(resultIds(session.getSnapshot())).toEqual([]);
    expect(resultIds(await session.search('doc', undefined))).toEqual([]);
    expect(resultIds(await registry.createSearch().search('doc', undefined))).toEqual([]);
  });

  it('refuses a search started by an abort handler while a session closes', async () => {
    const registry = createCommands();
    const session = registry.createSearch();
    let retried: Promise<CommandSnapshot<void>> | undefined;
    const retry = vi.fn();
    registry.registerSource({
      id: 'slow',
      search: (query, _context, signal) => {
        if (query === 'first') signal.addEventListener('abort', () => { retry(); retried = session.search('retry', undefined); });
        return new Promise(() => undefined);
      },
    });
    void session.search('first', undefined);
    session.destroy();
    expect(retry).toHaveBeenCalledOnce();
    expect(resultIds(await retried!)).toEqual([]);
    expect(session.getSnapshot()).toMatchObject({ query: '', loading: false });
  });

  it('closes every session before any subscriber hears the shutdown', async () => {
    const registry = createCommands();
    registry.register(command('docs', 'Open docs'));
    const first = registry.createSearch();
    const second = registry.createSearch();
    await first.search('doc', undefined);
    await second.search('doc', undefined);
    let during: CommandSnapshot<void> | undefined;
    first.subscribe((snapshot) => {
      if (snapshot.query === '' && !during) void second.search('doc', undefined).then((value) => { during = value; });
    });
    registry.destroy();
    await Promise.resolve();
    expect(resultIds(second.getSnapshot())).toEqual([]);
    expect(during && resultIds(during)).toEqual([]);
  });

  it('publishes a command registered after a search when it matches that search', async () => {
    const registry = createCommands<{ readonly admin: boolean }>();
    registry.register(command('docs', 'Open docs'));
    const session = registry.createSearch();
    await session.search('open', { admin: false });
    const listener = vi.fn();
    session.subscribe(listener);
    listener.mockClear();
    registry.register(command('other', 'Go home'));
    registry.register(command('hidden', 'Open admin', { when: ({ admin }) => admin }));
    expect(listener).not.toHaveBeenCalled();
    registry.register(command('logs', 'Open logs'));
    expect(listener).toHaveBeenCalledOnce();
    expect(resultIds(session.getSnapshot())).toEqual(['docs', 'logs']);
  });

  it('keeps a command registered while sources load once they answer', async () => {
    const registry = createCommands();
    let answer: (items: readonly CommandSearchItem<void>[]) => void = () => {};
    registry.registerSource({ id: 'files', search: () => new Promise((resolve) => { answer = resolve; }) });
    const session = registry.createSearch();
    const searching = session.search('open', undefined);
    registry.register(command('docs', 'Open docs'));
    expect(session.getSnapshot()).toMatchObject({ loading: true });
    expect(resultIds(session.getSnapshot())).toEqual(['docs']);
    answer([{ id: 'readme', label: 'Open README', run() {} }]);
    expect(resultIds(await searching)).toEqual(['docs', 'readme']);
  });

  it('publishes nothing on registration before a session has searched', () => {
    const registry = createCommands();
    const session = registry.createSearch();
    const listener = vi.fn();
    session.subscribe(listener);
    listener.mockClear();
    registry.register(command('docs', 'Open docs'));
    expect(listener).not.toHaveBeenCalled();
  });

  it('does not deliver the shutdown to a subscriber another shutdown callback unsubscribed', async () => {
    const registry = createCommands();
    registry.register(command('docs', 'Open docs'));
    const session = registry.createSearch();
    await session.search('doc', undefined);
    const late = vi.fn();
    let unsubscribeLate = () => {};
    session.subscribe((snapshot) => { if (snapshot.query === '') unsubscribeLate(); });
    unsubscribeLate = session.subscribe(late);
    late.mockClear();
    registry.destroy();
    expect(late).not.toHaveBeenCalled();
  });

  it('adds a registration once even when a subscriber searches another session during registration', async () => {
    const registry = createCommands();
    registry.register(command('docs', 'Open docs'));
    const first = registry.createSearch();
    const second = registry.createSearch();
    await first.search('open', undefined);
    await second.search('open', undefined);
    first.subscribe((snapshot) => {
      if (resultIds(snapshot).includes('logs')) void second.search('open', undefined);
    });
    registry.register(command('logs', 'Open logs'));
    expect(resultIds(second.getSnapshot())).toEqual(['docs', 'logs']);
  });

  it('reports no error from a live registration whose when searched again before throwing', async () => {
    const onError = vi.fn();
    const registry = createCommands({ onError });
    registry.register(command('docs', 'Open docs'));
    const session = registry.createSearch();
    await session.search('open', undefined);
    let searched = false;
    let nested: Promise<CommandSnapshot<void>> | undefined;
    registry.register(command('logs', 'Open logs', {
      when: () => {
        if (!searched) {
          searched = true;
          nested = session.search('open', undefined);
          throw new Error('test-stale-when');
        }
        return true;
      },
    }));
    expect(onError).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'test-stale-when' }), expect.anything());
    expect(nested).toBeDefined();
    expect(resultIds(await nested!)).toEqual(['docs', 'logs']);
    expect(resultIds(session.getSnapshot())).toEqual(['docs', 'logs']);
  });

  it('includes a command registered from a when during a search in that search', async () => {
    const registry = createCommands();
    const session = registry.createSearch();
    let registered = false;
    registry.register(command('docs', 'Open docs', {
      when: () => {
        if (!registered) {
          registered = true;
          registry.register(command('logs', 'Open logs'));
        }
        return true;
      },
    }));
    expect(resultIds(await session.search('open', undefined))).toEqual(['docs', 'logs']);
    expect(resultIds(await registry.search('open', undefined))).toEqual(['docs', 'logs']);
  });

  it('finishes a search whose when replaces its command under a fresh id each time', async () => {
    const registry = createCommands();
    const session = registry.createSearch();
    let dispose = () => {};
    let generation = 0;
    const register = () => {
      const id = `docs-${generation}`;
      generation += 1;
      dispose = registry.register(command(id, 'Open docs', {
        when: () => {
          if (generation > 50) throw new Error('test-unbounded-when');
          dispose();
          register();
          return true;
        },
      }));
    };
    register();
    await session.search('open', undefined);
    // The first command and its replacement were evaluated; the replacement's own replacement waits.
    expect(generation).toBe(3);
  });

  it('finishes a search whose when disposes and re-registers its own command', async () => {
    const registry = createCommands();
    const session = registry.createSearch();
    let dispose = () => {};
    let evaluations = 0;
    const register = () => {
      dispose = registry.register(command('docs', 'Open docs', {
        when: () => {
          evaluations += 1;
          if (evaluations > 50) throw new Error('test-unbounded-when');
          dispose();
          register();
          return true;
        },
      }));
    };
    register();
    await session.search('open', undefined);
    // The command and its first replacement are evaluated; the replacement's own replacement waits.
    expect(evaluations).toBe(2);
  });

  it('keeps a command another when re-registers under an id already checked', async () => {
    const registry = createCommands();
    const session = registry.createSearch();
    let disposeDocs = registry.register(command('docs', 'Open docs'));
    let replaced = false;
    registry.register(command('logs', 'Open logs', {
      when: () => {
        if (!replaced) {
          replaced = true;
          disposeDocs();
          disposeDocs = registry.register(command('docs', 'Open documentation'));
        }
        return true;
      },
    }));
    const snapshot = await session.search('open', undefined);
    expect(resultIds(snapshot)).toEqual(['docs', 'logs']);
    expect(snapshot.results.find((result) => result.item.id === 'docs')?.item.label).toBe('Open documentation');
  });
});
