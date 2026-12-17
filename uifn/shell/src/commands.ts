import { createLocaleMatcher, type LocaleMatcher } from '@uifn/core/algorithms';

export interface CommandSearchItem<Context> {
  readonly id: string;
  readonly label: string;
  readonly group?: string;
  readonly icon?: string;
  readonly run: (context: Context) => unknown;
}

export interface Command<Context> extends CommandSearchItem<Context> {
  readonly keywords?: readonly string[];
  readonly shortcut?: string;
  readonly when?: (context: Context) => boolean;
}

export interface CommandSource<Context> {
  readonly id: string;
  search(query: string, context: Context, signal: AbortSignal):
    readonly CommandSearchItem<Context>[] | Promise<readonly CommandSearchItem<Context>[]>;
}

export type CommandResult<Context> =
  | { readonly kind: 'command'; readonly item: Command<Context> }
  | { readonly kind: 'source'; readonly source: string; readonly item: CommandSearchItem<Context> };

export interface CommandSnapshot<Context> {
  readonly query: string;
  readonly commandsOnly: boolean;
  readonly loading: boolean;
  readonly results: readonly CommandResult<Context>[];
}

export interface CommandOptions {
  readonly locale?: string;
  readonly groupOrder?: readonly string[];
  readonly onError?: (error: unknown, info: { readonly id: string; readonly kind: 'command' | 'source' }) => unknown;
}

/** One consumer's searches: a newer search cancels only this session's earlier one. */
export interface CommandSearch<Context> {
  search(query: string, context: Context): Promise<CommandSnapshot<Context>>;
  getSnapshot(): CommandSnapshot<Context>;
  subscribe(listener: (snapshot: CommandSnapshot<Context>) => unknown): () => void;
  /** Cancels the pending search and drops the subscribers. */
  destroy(): void;
}

export interface CommandRegistry<Context> {
  register(command: Command<Context>): () => void;
  registerSource(source: CommandSource<Context>): () => void;
  /** Searches the registry's default session, shared by every caller of `search`. */
  search(query: string, context: Context): Promise<CommandSnapshot<Context>>;
  getSnapshot(): CommandSnapshot<Context>;
  subscribe(listener: (snapshot: CommandSnapshot<Context>) => unknown): () => void;
  /** A search session of its own, so another consumer's searches neither replace its results nor cancel it. */
  createSearch(): CommandSearch<Context>;
  run(command: string | CommandResult<Context>, context: Context): Promise<boolean>;
  destroy(): void;
}

interface SearchSession<Context> extends CommandSearch<Context> {
  removePublished(registration: CommandRegistration<Context> | SourceRegistration<Context>): void;
  /** Adds a newly registered command to the published results when it matches the session's last search. */
  addPublished(registration: CommandRegistration<Context>): void;
  /** Closes the session at once and returns what notifies its subscribers and aborts its pending search. */
  shut(): () => void;
}

interface SourceRegistration<Context> {
  readonly source: CommandSource<Context>;
  readonly removal: AbortController;
}

interface CommandRegistration<Context> {
  readonly command: Command<Context>;
}

interface RankedCommand<Context> {
  readonly registration: CommandRegistration<Context>;
  readonly rank: number;
}

function notifyCallback(invoke: () => unknown, message: string): void {
  const report = (error: unknown) => console.error(message, error);
  try {
    const result = invoke();
    if (result !== undefined) void Promise.resolve(result).catch(report);
  } catch (error) {
    report(error);
  }
}

function commandRank<Context>(
  command: Command<Context>,
  query: string,
  matcher: LocaleMatcher,
  words: Intl.Segmenter,
): number | undefined {
  if (!query || matcher.equals(command.label, query)) return 0;
  if (matcher.startsWith(command.label, query)) return 1;
  for (const word of words.segment(command.label)) {
    if (word.isWordLike && matcher.startsWith(word.segment, query)) return 2;
  }
  if (command.keywords?.some((keyword) => matcher.includes(keyword, query))) return 3;
  if (matcher.includes(command.label, query)) return 4;
  return undefined;
}

/** Aggregate ranked commands and optional app-provided search sources. */
export function createCommands<Context = void>(options: CommandOptions = {}): CommandRegistry<Context> {
  const matcher = createLocaleMatcher(options.locale);
  const words = new Intl.Segmenter(matcher.locale, { granularity: 'word' });
  const labels = new Intl.Collator(matcher.locale, { usage: 'sort', numeric: true });
  const groups = new Map([...new Set(options.groupOrder)].map((group, index) => [group, index]));
  const commands = new Map<string, CommandRegistration<Context>>();
  const resultCommands = new WeakMap<CommandResult<Context>, CommandRegistration<Context>>();
  const sources = new Map<string, SourceRegistration<Context>>();
  const resultSources = new WeakMap<CommandResult<Context>, SourceRegistration<Context>>();
  const recent = new Map<string, number>();
  const sessions = new Set<SearchSession<Context>>();
  let sequence = 0;
  let destroyed = false;

  function reportError(error: unknown, id: string, kind: 'command' | 'source'): void {
    notifyCallback(() => options.onError?.(error, { id, kind }), 'UIfn command error handler failed.');
  }

  function notify(listener: (value: CommandSnapshot<Context>) => unknown, value: CommandSnapshot<Context>): void {
    notifyCallback(() => listener(value), 'UIfn command subscriber failed.');
  }

  function removePublished(registration: CommandRegistration<Context> | SourceRegistration<Context>): void {
    for (const session of [...sessions]) session.removePublished(registration);
  }

  function addPublished(registration: CommandRegistration<Context>): void {
    for (const session of [...sessions]) session.addPublished(registration);
  }

  function canRun(command: Command<Context>, context: Context, isCurrent = () => true): boolean {
    try {
      return command.when?.(context) ?? true;
    } catch (error) {
      if (isCurrent()) reportError(error, command.id, 'command');
      return false;
    }
  }

  function matchCommands(query: string, context: Context, isCurrent: () => boolean): RankedCommand<Context>[] {
    const ranked: RankedCommand<Context>[] = [];
    // A command registered while matching (from another command's `when`) joins this search, since the session has
    // no last search to add it to yet. Matching takes two passes at most: the commands registered when it starts,
    // then those their `when` registered (a command re-registered under an id already checked included). Each
    // registration is evaluated once, and commands registered during the second pass wait for the next search, so a
    // `when` that keeps disposing and re-registering commands (under its own id or fresh ones) cannot keep the search
    // from finishing.
    const evaluated = new Set<CommandRegistration<Context>>();
    let pending = [...commands.values()];
    for (let pass = 0; pass < 2 && pending.length > 0; pass += 1) {
      for (const registration of pending) {
        if (!isCurrent()) return [];
        const { command } = registration;
        if (commands.get(command.id) !== registration || evaluated.has(registration)) continue;
        evaluated.add(registration);
        if (!canRun(command, context, isCurrent) || commands.get(command.id) !== registration) continue;
        const rank = commandRank(command, query, matcher, words);
        if (rank !== undefined) ranked.push({ registration, rank });
      }
      pending = [...commands.values()].filter((registration) => !evaluated.has(registration));
    }
    return ranked;
  }

  function orderCommands(matches: readonly RankedCommand<Context>[]): CommandResult<Context>[] {
    const current = matches.filter(({ registration }) => commands.get(registration.command.id) === registration);
    current.sort((left, right) => {
      const a = left.registration.command;
      const b = right.registration.command;
      return left.rank - right.rank
        || (recent.get(b.id) ?? 0) - (recent.get(a.id) ?? 0)
        || (groups.get(a.group ?? '') ?? groups.size) - (groups.get(b.group ?? '') ?? groups.size)
        || labels.compare(a.label, b.label);
    });
    return current.map(({ registration }) => {
      const result = Object.freeze({ kind: 'command', item: registration.command } as const);
      resultCommands.set(result, registration);
      return result;
    });
  }

  const empty: CommandSnapshot<Context> = Object.freeze({
    query: '', commandsOnly: false, loading: false, results: Object.freeze([]),
  });

  function createSession(): SearchSession<Context> {
    const listeners = new Set<(snapshot: CommandSnapshot<Context>) => unknown>();
    let active: AbortController | null = null;
    let closed = false;
    let snapshot = empty;
    // The last search's query, context and matched commands. A source that answers later orders the same list, so a
    // command registered meanwhile stays in the results.
    let last: { readonly query: string; readonly context: Context; readonly matches: RankedCommand<Context>[] } | null = null;

    function publish(query: string, commandsOnly: boolean, loading: boolean, results: CommandResult<Context>[]): void {
      const next = Object.freeze({ query, commandsOnly, loading, results: Object.freeze(results) });
      snapshot = next;
      for (const listener of [...listeners]) {
        if (snapshot !== next) break;
        if (listeners.has(listener)) notify(listener, next);
      }
    }

    const session: SearchSession<Context> = {
      async search(rawQuery, context) {
        if (destroyed || closed) return snapshot;
        const previous = active;
        const request = new AbortController();
        const { signal } = request;
        active = request;
        const isCurrent = () => active === request && !signal.aborted;
        // The last search no longer stands for this session's results; this one does once its commands are matched.
        last = null;
        previous?.abort();
        if (!isCurrent()) return snapshot;
        const input = rawQuery.trim();
        const commandsOnly = input.startsWith('>');
        const query = commandsOnly ? input.slice(1).trim() : input;
        const providers = commandsOnly ? [] : [...sources.values()];
        const matches = matchCommands(query, context, isCurrent);
        if (!isCurrent()) return snapshot;
        // A command disposed while matching (from another command's `when`) is not kept.
        for (let index = matches.length - 1; index >= 0; index -= 1) {
          const { registration } = matches[index]!;
          if (commands.get(registration.command.id) !== registration) matches.splice(index, 1);
        }
        last = { query, context, matches };
        if (!providers.length) active = null;
        publish(query, commandsOnly, providers.length > 0, orderCommands(matches));
        if (!providers.length || !isCurrent()) return snapshot;

        const batches = new Map<SourceRegistration<Context>, CommandResult<Context>[]>();
        let remaining = providers.length;
        async function load(registration: SourceRegistration<Context>): Promise<void> {
          const { source } = registration;
          const sourceRequest = new AbortController();
          const { signal: removal } = registration.removal;
          let cancel = () => {};
          const cancelled = new Promise<undefined>((resolve) => {
            cancel = () => {
              sourceRequest.abort();
              resolve(undefined);
            };
          });
          signal.addEventListener('abort', cancel, { once: true });
          removal.addEventListener('abort', cancel, { once: true });
          try {
            if (!isCurrent() || sources.get(source.id) !== registration) return;
            const items = await Promise.race([source.search(query, context, sourceRequest.signal), cancelled]);
            if (items && isCurrent() && sources.get(source.id) === registration) {
              const sourceResults: CommandResult<Context>[] = [];
              for (const item of items) {
                const result = Object.freeze({ kind: 'source', source: source.id, item } as const);
                resultSources.set(result, registration);
                sourceResults.push(result);
              }
              batches.set(registration, sourceResults);
            }
          } catch (error) {
            if (isCurrent() && sources.get(source.id) === registration) reportError(error, source.id, 'source');
          } finally {
            signal.removeEventListener('abort', cancel);
            removal.removeEventListener('abort', cancel);
            remaining--;
            if (isCurrent()) {
              const results = orderCommands(matches);
              for (const provider of providers) {
                if (sources.get(provider.source.id) !== provider) continue;
                for (const result of batches.get(provider) ?? []) results.push(result);
              }
              if (remaining === 0) active = null;
              publish(query, commandsOnly, remaining > 0, results);
            }
          }
        }

        const pending: Promise<void>[] = [];
        for (const provider of providers) {
          if (!isCurrent()) break;
          pending.push(load(provider));
        }
        await Promise.all(pending);
        return snapshot;
      },
      getSnapshot: () => snapshot,
      subscribe(listener) {
        if (destroyed || closed) return () => undefined;
        const subscription = (value: CommandSnapshot<Context>) => listener(value);
        listeners.add(subscription);
        notify(subscription, snapshot);
        return () => { listeners.delete(subscription); };
      },
      removePublished(registration) {
        // A disposed command leaves the cached matches too, so a long-lived session keeps no disposed callbacks.
        if (last) {
          const index = last.matches.findIndex((match) => match.registration === registration);
          if (index !== -1) last.matches.splice(index, 1);
        }
        const { query, commandsOnly, loading, results } = snapshot;
        const remaining = results.filter((result) => (
          result.kind === 'command' ? resultCommands.get(result) : resultSources.get(result)
        ) !== registration);
        if (remaining.length !== results.length) publish(query, commandsOnly, loading, remaining);
      },
      addPublished(registration) {
        const search = last;
        if (closed || !search) return;
        const { command } = registration;
        if (search.matches.some((match) => match.registration === registration)) return;
        // A `when` that searches again and then throws reports nothing: its search is no longer current.
        if (!canRun(command, search.context, () => last === search) || commands.get(command.id) !== registration) return;
        const rank = commandRank(command, search.query, matcher, words);
        // A callback may have searched again or matched this registration meanwhile.
        if (rank === undefined || last !== search || search.matches.some((match) => match.registration === registration)) return;
        search.matches.push({ registration, rank });
        const { query, commandsOnly, loading, results } = snapshot;
        publish(query, commandsOnly, loading, [
          ...orderCommands(search.matches),
          ...results.filter((result) => result.kind === 'source'),
        ]);
      },
      shut() {
        if (closed) return () => undefined;
        // Closed and emptied before any callback runs, so a subscriber or abort handler that searches again is
        // refused and reads no old results. Subscribers then hear the empty snapshot once.
        closed = true;
        sessions.delete(session);
        const request = active;
        active = null;
        last = null;
        const subscribers = [...listeners];
        snapshot = empty;
        return () => {
          // A subscriber that unsubscribed meanwhile (from another shutdown callback) hears nothing.
          for (const listener of subscribers) {
            if (!listeners.delete(listener)) continue;
            notify(listener, empty);
          }
          request?.abort();
        };
      },
      destroy() {
        if (session === shared) return;
        session.shut()();
      },
    };
    if (!destroyed) sessions.add(session);
    return session;
  }

  const shared = createSession();

  return {
    register(command) {
      if (destroyed || !command.id.trim() || !command.label.trim() || commands.has(command.id)) {
        throw new TypeError('Invalid or duplicate command.');
      }
      const registration = { command };
      commands.set(command.id, registration);
      addPublished(registration);
      return () => {
        if (commands.get(command.id) !== registration) return;
        commands.delete(command.id);
        recent.delete(command.id);
        removePublished(registration);
      };
    },
    registerSource(source) {
      if (destroyed || !source.id.trim() || sources.has(source.id)) throw new TypeError('Invalid or duplicate command source.');
      const registration = { source, removal: new AbortController() };
      sources.set(source.id, registration);
      return () => {
        if (sources.get(source.id) !== registration) return;
        sources.delete(source.id);
        removePublished(registration);
        registration.removal.abort();
      };
    },
    async run(result, context) {
      if (destroyed) return false;
      if (typeof result !== 'string' && result.kind === 'source') {
        const registration = resultSources.get(result);
        if (!registration || sources.get(result.source) !== registration) return false;
        try {
          await result.item.run(context);
          return true;
        } catch (error) {
          reportError(error, result.item.id, 'source');
          return false;
        }
      }
      const id = typeof result === 'string' ? result : result.item.id;
      const registration = commands.get(id);
      if (!registration || (typeof result !== 'string' && resultCommands.get(result) !== registration)) return false;
      const { command } = registration;
      if (!canRun(command, context) || commands.get(id) !== registration) return false;
      const runOrder = ++sequence;
      try {
        await command.run(context);
        if (commands.get(id) === registration && runOrder > (recent.get(id) ?? 0)) recent.set(id, runOrder);
        return true;
      } catch (error) {
        reportError(error, id, 'command');
        return false;
      }
    },
    search: (query, context) => shared.search(query, context),
    getSnapshot: () => shared.getSnapshot(),
    subscribe: (listener) => shared.subscribe(listener),
    createSearch: () => createSession(),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      commands.clear();
      sources.clear();
      recent.clear();
      // Every session is closed before any of their subscribers or abort handlers run.
      const finish = [...sessions].map((session) => session.shut());
      for (const notifyAndAbort of finish) notifyAndAbort();
    },
  };
}
