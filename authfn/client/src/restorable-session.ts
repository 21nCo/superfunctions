import { createIndexedDbRunner } from './indexed-db.js';
import type { AuthFnIndexedDbFactoryLike } from './browser-handoff.js';
import type {
  AuthFnErrorEnvelope,
  AuthFnSession,
  AuthFnSessionEnvelope
} from './types.js';

/**
 * A restorable AuthFn session (AUTH-39).
 *
 * `start()` reads the persisted session hint and, when the host's `restore`
 * policy accepts it, shows it as `tentative` until `fetchSession` answers
 * from the current authority. Only an authoritative answer (a session, or
 * `session: null`) changes the persisted hint; a transport failure or an
 * error envelope leaves it as it is and reports `unverified`, which is never
 * a sign-out.
 *
 * Every sign-in, sign-out, authority change, adopted change of the shared
 * store and `dispose()` starts a new generation and aborts the refresh in
 * flight. A result is applied, in memory and in the store, only while its
 * generation (and, for a refresh, its refresh) is still the latest. Durable
 * writes go through the store's compare-and-set on the record revision, so a
 * result computed before another writer (another tab) replaced the record
 * never overwrites it: the session adopts the stored record instead and, if
 * it names another session, revalidates it.
 *
 * Regional resolution, offline access and bootstrap stay with the host: it
 * names the authority, decides through `restore` which hints may be shown
 * tentatively, and decides when to `start()` and what an `unverified` state
 * allows.
 */

/** Host-approved values kept in the persisted hint. */
export type AuthFnSessionHintMetadata = Readonly<Record<string, string | number | boolean | null>>;

/**
 * What is persisted about a validated session: the identifiers the fence
 * compares and the host-approved metadata. Never a token, email, scope or
 * subject attribute.
 */
export interface AuthFnSessionHint {
  readonly v: 1;
  /** The authority that validated the session. */
  readonly authority: string;
  readonly actorId: string;
  readonly sessionId: string;
  /** When the authority last validated it, in milliseconds since the epoch. */
  readonly validatedAt: number;
  /** When the session expires, in milliseconds since the epoch, if the authority said. */
  readonly expiresAt?: number;
  readonly metadata?: AuthFnSessionHintMetadata;
}

/** The stored record. `hint: null` records an authoritative sign-out. */
export interface AuthFnSessionHintRecord {
  readonly revision: number;
  readonly hint: AuthFnSessionHint | null;
}

/**
 * Storage shared by every tab that restores the same session.
 *
 * The storage contract: the revision of the stored record is a non-negative
 * safe integer, `0` when nothing (or nothing readable) is stored, and every
 * writer replaces the record only through `compareAndSet`, with the revision
 * it last read and the next revision `expectedRevision + 1`.
 */
export interface AuthFnSessionHintStore {
  /** The stored record, or `null`. What is read is validated before use. */
  read(): Promise<unknown>;
  /**
   * Replaces the record with `next` only if the stored revision equals
   * `expectedRevision`, atomically with respect to every writer sharing the
   * store, and reports whether it did.
   */
  compareAndSet(expectedRevision: number, next: AuthFnSessionHintRecord): Promise<boolean>;
  /** Calls `onChange` after the record may have changed; returns the unsubscribe. */
  subscribe?(onChange: () => void): () => void;
}

export type AuthFnRestorableSessionState =
  | AuthFnRestorableSessionStateOf<'idle'>
  /** No hint is shown; the authority has not answered yet. */
  | AuthFnRestorableSessionStateOf<'restoring'>
  /** A restored hint, shown until the authority answers. */
  | AuthFnRestorableSessionStateOf<'tentative', { readonly hint: AuthFnSessionHint }>
  /**
   * The authority gave no answer (offline, transport or server error). The
   * hint, if any, is still tentative and still persisted. `transient` is the
   * error's `retryable`.
   */
  | AuthFnRestorableSessionStateOf<'unverified', {
    readonly hint: AuthFnSessionHint | null;
    readonly error: AuthFnErrorEnvelope['error'];
    readonly transient: boolean;
  }>
  | AuthFnRestorableSessionStateOf<'authenticated', {
    readonly session: AuthFnSession;
    readonly hint: AuthFnSessionHint;
  }>
  /**
   * An authoritative sign-out: the authority answered `session: null`
   * (`authority`), the host reported one (`sign-out`), or another tab
   * recorded one in the shared store (`storage`).
   */
  | AuthFnRestorableSessionStateOf<'signed-out', { readonly cause: 'authority' | 'sign-out' | 'storage' }>
  | AuthFnRestorableSessionStateOf<'disposed'>;

export type AuthFnRestorableSessionStatus = AuthFnRestorableSessionState['status'];

type AuthFnRestorableSessionStateOf<TStatus extends string, TExtra = object> = {
  readonly status: TStatus;
  /** Use with `isCurrent()` to fence work started for this state. */
  readonly generation: number;
  readonly authority: string;
} & TExtra;

export interface AuthFnRestoreContext {
  readonly authority: string;
  readonly now: number;
}

export interface AuthFnRestorableSessionOptions {
  /**
   * Asks `authority` for the current session, for example
   * `({ signal }) => client.getSession({ signal })`. `signal` aborts when the
   * result can no longer be used.
   */
  fetchSession(input: {
    authority: string;
    signal: AbortSignal;
  }): Promise<AuthFnSessionEnvelope | AuthFnErrorEnvelope>;
  store: AuthFnSessionHintStore;
  /** The authority the host resolved, such as the regional base URL. */
  authority: string;
  /**
   * Whether a persisted hint may be shown tentatively. By default (`true`)
   * one is restored when the current authority validated it and it has not
   * expired; `false` never restores.
   */
  restore?: boolean | ((hint: AuthFnSessionHint, context: AuthFnRestoreContext) => boolean);
  /**
   * Host-approved metadata to persist with the hint: at most 16 keys
   * matching `[A-Za-z0-9_.:-]{1,64}`, each a string of at most 256
   * characters, a finite number, a boolean or `null`.
   */
  persist?(session: AuthFnSession): AuthFnSessionHintMetadata | undefined;
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?(): number;
  /**
   * Receives store failures and failures of `persist` or `restore`; the
   * session continues without the durable write, metadata or restored hint.
   */
  onError?(error: unknown): void;
}

export interface AuthFnRestorableSession {
  getState(): AuthFnRestorableSessionState;
  /** Calls `listener` now and after every change (the Svelte store contract). */
  subscribe(listener: (state: AuthFnRestorableSessionState) => void): () => void;
  /** Whether `generation` is still the session's generation. */
  isCurrent(generation: number): boolean;
  /** Restores the persisted hint, then revalidates it. Runs once. */
  start(): Promise<AuthFnRestorableSessionState>;
  /** Revalidates against the current authority; a newer refresh supersedes it. */
  refresh(): Promise<AuthFnRestorableSessionState>;
  /** Reports a session the host obtained by signing in. */
  signedIn(session: AuthFnSession): Promise<AuthFnRestorableSessionState>;
  /** Reports a sign-out the host completed. */
  signedOut(): Promise<AuthFnRestorableSessionState>;
  /** Switches to another authority (a regional transition) and revalidates. */
  setAuthority(authority: string): Promise<AuthFnRestorableSessionState>;
  /** Aborts work in flight and stops following the store. */
  dispose(): void;
}

const MAX_ID_LENGTH = 512;
const MAX_AUTHORITY_LENGTH = 2048;
const MAX_METADATA_KEYS = 16;
const MAX_METADATA_STRING_LENGTH = 256;
const METADATA_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const HINT_KEYS: ReadonlySet<string> = new Set([
  'v', 'authority', 'actorId', 'sessionId', 'validatedAt', 'expiresAt', 'metadata'
]);
const TRANSPORT_ERROR: AuthFnErrorEnvelope['error'] = Object.freeze({
  code: 'AUTHFN_NETWORK_ERROR',
  message: 'The session could not be revalidated',
  retryable: true
});
const MALFORMED_ERROR: AuthFnErrorEnvelope['error'] = Object.freeze({
  code: 'AUTHFN_MALFORMED_SESSION',
  message: 'The authority answered with a malformed session response',
  retryable: false
});

type Outcome =
  | { kind: 'authenticated'; session: AuthFnSession }
  | { kind: 'signed-out' }
  | { kind: 'unverified'; error: AuthFnErrorEnvelope['error'] };

export function createRestorableSession(options: AuthFnRestorableSessionOptions): AuthFnRestorableSession {
  if (typeof options?.fetchSession !== 'function') {
    throw new TypeError('createRestorableSession needs fetchSession');
  }
  const store = options.store;
  if (typeof store?.read !== 'function' || typeof store.compareAndSet !== 'function') {
    throw new TypeError('createRestorableSession needs a store with read and compareAndSet');
  }
  let authority = requireAuthority(options.authority);
  const now = options.now ?? Date.now;
  const report = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // A failing error hook must not break the session.
    }
  };

  let generation = 0;
  let refreshSeq = 0;
  let knownRevision = 0;
  let controller: AbortController | null = null;
  let disposed = false;
  let starting: Promise<AuthFnRestorableSessionState> | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<(state: AuthFnRestorableSessionState) => void>();
  let state: AuthFnRestorableSessionState = freeze({ status: 'idle', generation, authority });

  const setState = (next: AuthFnRestorableSessionState): AuthFnRestorableSessionState => {
    state = freeze(next);
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // A failing listener must not stop the others or the session.
      }
    }
    return state;
  };
  const base = () => ({ generation, authority });
  /** Starts a new generation: results of earlier ones are discarded. */
  const advance = (): number => {
    generation += 1;
    controller?.abort();
    controller = null;
    return generation;
  };
  /** Store work runs one task at a time, so this tab's writes stay ordered. */
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };
  const readRecord = async (): Promise<AuthFnSessionHintRecord | null> => {
    try {
      const record = parseRecord(await store.read());
      knownRevision = record.revision;
      return record;
    } catch (error) {
      report(error);
      return null;
    }
  };
  const approve = (hint: AuthFnSessionHint): boolean => {
    if (options.restore === false) {
      return false;
    }
    if (typeof options.restore === 'function') {
      try {
        return options.restore(hint, { authority, now: now() }) === true;
      } catch (error) {
        report(error);
        return false;
      }
    }
    return hint.authority === authority && (hint.expiresAt === undefined || hint.expiresAt > now());
  };
  const restoredState = (hint: AuthFnSessionHint | null): AuthFnRestorableSessionState =>
    hint && approve(hint)
      ? { status: 'tentative', ...base(), hint }
      : { status: 'restoring', ...base() };
  const buildHint = (session: AuthFnSession, validatedBy: string): AuthFnSessionHint => {
    const expiresAt = toMillis(session.expiresAt);
    let metadata: AuthFnSessionHintMetadata | undefined;
    if (options.persist) {
      try {
        metadata = parseMetadata(options.persist(session), true);
      } catch (error) {
        report(error);
      }
    }
    return freeze({
      v: 1 as const,
      authority: validatedBy,
      actorId: session.actorId,
      sessionId: session.id,
      validatedAt: now(),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(metadata === undefined ? {} : { metadata: freeze(metadata) })
    });
  };

  /**
   * Adopts a record another writer stored: a sign-out is adopted as it is,
   * the hint of the session this tab holds updates it, and any other hint is
   * shown as restored and revalidated.
   */
  const adoptRecord = (record: AuthFnSessionHintRecord): AuthFnRestorableSessionState => {
    if (record.hint === null) {
      if (state.status === 'signed-out') {
        return state;
      }
      advance();
      return setState({ status: 'signed-out', ...base(), cause: 'storage' });
    }
    if ('hint' in state && state.hint && sameSession(record.hint, state.hint)) {
      // Another tab validated the session this tab holds; a refresh in flight continues.
      return setState({ ...state, hint: record.hint });
    }
    advance();
    setState(restoredState(record.hint));
    void refresh();
    return state;
  };

  /**
   * Persists `hint` with compare-and-set while `current()` holds, then calls
   * `apply` (also when the store fails: the authority's answer still holds in
   * memory). When another writer replaced the record first, that record wins.
   */
  const commit = (
    current: () => boolean,
    expectedRevision: number | 'latest',
    hint: AuthFnSessionHint | null,
    apply: (stored: AuthFnSessionHint | null) => void
  ): Promise<AuthFnRestorableSessionState> => enqueue(async () => {
    if (!current()) {
      return state;
    }
    let expected = expectedRevision;
    if (expected === 'latest') {
      const latest = await readRecord();
      if (!current()) {
        return state;
      }
      expected = latest?.revision ?? knownRevision;
    }
    const next: AuthFnSessionHintRecord = freeze({ revision: expected + 1, hint });
    let replaced: boolean;
    try {
      replaced = (await store.compareAndSet(expected, next)) === true;
    } catch (error) {
      report(error);
      if (current()) {
        apply(hint);
      }
      return state;
    }
    if (replaced) {
      knownRevision = next.revision;
      if (current()) {
        apply(hint);
      }
      return state;
    }
    const stored = await readRecord();
    if (!current()) {
      return state;
    }
    if (stored === null || stored.revision === expected) {
      // The store refused without another write: keep the answer in memory only.
      report(new Error('The session hint store refused a write at the current revision'));
      apply(hint);
      return state;
    }
    if (sameSession(stored.hint, hint)) {
      apply(stored.hint);
      return state;
    }
    return adoptRecord(stored);
  });

  const onStoreChange = (): void => {
    if (disposed) {
      return;
    }
    void enqueue(async () => {
      if (disposed) {
        return;
      }
      const previous = knownRevision;
      const record = await readRecord();
      if (disposed || record === null || record.revision <= previous) {
        return;
      }
      adoptRecord(record);
    });
  };
  const follow = (): void => {
    if (unsubscribeStore || disposed || typeof store.subscribe !== 'function') {
      return;
    }
    try {
      unsubscribeStore = store.subscribe(onStoreChange);
    } catch (error) {
      report(error);
    }
  };

  const refresh = (): Promise<AuthFnRestorableSessionState> => {
    if (disposed) {
      return Promise.resolve(state);
    }
    follow();
    const gen = generation;
    const seq = ++refreshSeq;
    controller?.abort();
    const ctl = new AbortController();
    controller = ctl;
    const validatedBy = authority;
    const current = () => !disposed && gen === generation && seq === refreshSeq;
    if (state.status === 'idle') {
      setState({ status: 'restoring', ...base() });
    } else if (state.status === 'unverified') {
      setState(state.hint ? { status: 'tentative', ...base(), hint: state.hint } : { status: 'restoring', ...base() });
    }
    return (async () => {
      // Waits for this tab's queued writes, so the revision is the latest it wrote.
      const startRevision = await enqueue(async () => knownRevision);
      if (!current()) {
        return state;
      }
      let outcome: Outcome;
      try {
        outcome = classify(await options.fetchSession({ authority: validatedBy, signal: ctl.signal }));
      } catch {
        outcome = { kind: 'unverified', error: TRANSPORT_ERROR };
      }
      if (!current()) {
        return state;
      }
      if (controller === ctl) {
        controller = null;
      }
      if (outcome.kind === 'unverified') {
        const hint = 'hint' in state ? state.hint : null;
        return setState({
          status: 'unverified',
          ...base(),
          hint,
          error: outcome.error,
          transient: outcome.error.retryable
        });
      }
      if (outcome.kind === 'signed-out') {
        return commit(current, startRevision, null, () => {
          setState({ status: 'signed-out', ...base(), cause: 'authority' });
        });
      }
      const session = outcome.session;
      return commit(current, startRevision, buildHint(session, validatedBy), (stored) => {
        setState({ status: 'authenticated', ...base(), session, hint: stored! });
      });
    })();
  };

  return {
    getState: () => state,
    subscribe(listener) {
      if (typeof listener !== 'function') {
        throw new TypeError('subscribe needs a listener function');
      }
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    isCurrent: (value) => !disposed && value === generation,
    start() {
      if (disposed) {
        return Promise.resolve(state);
      }
      starting ??= (async () => {
        follow();
        const gen = generation;
        if (state.status === 'idle') {
          setState({ status: 'restoring', ...base() });
        }
        const record = await enqueue(readRecord);
        if (disposed || gen !== generation) {
          return state;
        }
        // An answer the session already has (a sign-in, a refresh) outranks the hint.
        if (state.status === 'restoring') {
          setState(restoredState(record?.hint ?? null));
        }
        return refresh();
      })();
      return starting;
    },
    refresh,
    signedIn(session) {
      if (!isUserSession(session)) {
        throw new TypeError('signedIn needs an AuthFn user session');
      }
      if (disposed) {
        return Promise.resolve(state);
      }
      follow();
      const gen = advance();
      const hint = buildHint(session, authority);
      setState({ status: 'authenticated', ...base(), session, hint });
      const current = () => !disposed && gen === generation;
      return commit(current, 'latest', hint, (stored) => {
        if (stored !== hint && state.status === 'authenticated') {
          setState({ ...state, hint: stored! });
        }
      });
    },
    signedOut() {
      if (disposed) {
        return Promise.resolve(state);
      }
      follow();
      const gen = advance();
      setState({ status: 'signed-out', ...base(), cause: 'sign-out' });
      const current = () => !disposed && gen === generation;
      return commit(current, 'latest', null, () => undefined);
    },
    setAuthority(next) {
      const resolved = requireAuthority(next);
      if (disposed) {
        return Promise.resolve(state);
      }
      if (resolved === authority) {
        return refresh();
      }
      const hint = 'hint' in state ? state.hint : null;
      authority = resolved;
      advance();
      setState(restoredState(hint));
      return refresh();
    },
    dispose() {
      if (disposed) {
        return;
      }
      advance();
      disposed = true;
      try {
        unsubscribeStore?.();
      } catch (error) {
        report(error);
      }
      unsubscribeStore = null;
      setState({ status: 'disposed', ...base() });
      listeners.clear();
    }
  };
}

/** A store in memory; every session sharing one instance behaves like a tab. */
export function createMemorySessionHintStore(): AuthFnSessionHintStore {
  let stored: AuthFnSessionHintRecord | null = null;
  const listeners = new Set<() => void>();
  return {
    read: async () => (stored ? clone(stored) : null),
    async compareAndSet(expectedRevision, next) {
      if (revisionOf(stored) !== expectedRevision) {
        return false;
      }
      stored = clone(next);
      for (const listener of [...listeners]) {
        queueMicrotask(listener);
      }
      return true;
    },
    subscribe(onChange) {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    }
  };
}

/** The part of `BroadcastChannel` the IndexedDB store uses. */
export interface AuthFnBroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: () => void): void;
  close(): void;
}

export interface AuthFnIndexedDbSessionHintStoreOptions {
  /** Defaults to `globalThis.indexedDB`. Without one every read and write fails. */
  indexedDB?: AuthFnIndexedDbFactoryLike | null;
  /** Database name. Default `authfn-session`. */
  databaseName?: string;
  /** Record key, one per restorable session of the origin. Default `session-hint`. */
  key?: string;
  /**
   * Opens the channel that tells other tabs about a write. Defaults to
   * `globalThis.BroadcastChannel`; `null` disables `subscribe`.
   */
  broadcastChannel?: ((name: string) => AuthFnBroadcastChannelLike) | null;
}

const SESSION_OBJECT_STORE = 'session-hints';

/**
 * The browser store: the record lives in an IndexedDB database of the
 * origin and `compareAndSet` reads and writes it in one readwrite
 * transaction, which the browser serializes across every tab and process of
 * the origin. A successful write is announced on a `BroadcastChannel`, which
 * reaches the other tabs' `subscribe`.
 */
export function createIndexedDbSessionHintStore(
  options: AuthFnIndexedDbSessionHintStoreOptions = {}
): AuthFnSessionHintStore {
  const factory = (options.indexedDB === undefined
    ? (globalThis as { indexedDB?: AuthFnIndexedDbFactoryLike }).indexedDB ?? null
    : options.indexedDB) as IDBFactory | null;
  const databaseName = options.databaseName ?? 'authfn-session';
  const key = options.key ?? 'session-hint';
  if (typeof databaseName !== 'string' || databaseName.length === 0) {
    throw new TypeError('createIndexedDbSessionHintStore databaseName must be a non-empty string');
  }
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('createIndexedDbSessionHintStore key must be a non-empty string');
  }
  const openChannel = options.broadcastChannel === undefined
    ? defaultBroadcastChannel()
    : options.broadcastChannel;
  const channelName = `authfn-session-hint:${databaseName}:${key}`;
  const { run } = createIndexedDbRunner(factory, databaseName, SESSION_OBJECT_STORE);
  const listeners = new Set<() => void>();
  let channel: AuthFnBroadcastChannelLike | null = null;
  const ensureChannel = (): AuthFnBroadcastChannelLike | null => {
    if (!channel && openChannel) {
      channel = openChannel(channelName);
      channel.addEventListener('message', () => {
        for (const listener of [...listeners]) {
          listener();
        }
      });
    }
    return channel;
  };
  /** Tells the other tabs; a closed temporary channel still delivers what it posted. */
  const announce = (revision: number): void => {
    try {
      if (channel) {
        channel.postMessage({ revision });
      } else if (openChannel) {
        const once = openChannel(channelName);
        once.postMessage({ revision });
        once.close();
      }
    } catch {
      // Other tabs then see the write on their next read.
    }
  };
  return {
    read: () => run<unknown>('readonly', (records, decide) => {
      const request = records.get(key);
      request.onsuccess = () => decide(request.result ?? null);
    }),
    async compareAndSet(expectedRevision, next) {
      const value = clone(next);
      const replaced = await run<boolean>('readwrite', (records, decide) => {
        decide(false);
        const request = records.get(key);
        request.onsuccess = () => {
          if (revisionOf(request.result) !== expectedRevision) {
            return;
          }
          records.put(value, key);
          decide(true);
        };
      });
      if (replaced) {
        announce(value.revision);
      }
      return replaced;
    },
    ...(openChannel
      ? {
          subscribe(onChange: () => void) {
            listeners.add(onChange);
            ensureChannel();
            return () => {
              listeners.delete(onChange);
              if (listeners.size === 0 && channel) {
                channel.close();
                channel = null;
              }
            };
          }
        }
      : {})
  };
}

function defaultBroadcastChannel(): ((name: string) => AuthFnBroadcastChannelLike) | null {
  const Channel = (globalThis as { BroadcastChannel?: new (name: string) => AuthFnBroadcastChannelLike })
    .BroadcastChannel;
  return Channel ? (name) => new Channel(name) : null;
}

/** The revision of a stored value: `0` unless it is a record with a valid revision. */
function revisionOf(value: unknown): number {
  return isRecord(value) && isRevision(value.revision) ? value.revision : 0;
}

function parseRecord(value: unknown): AuthFnSessionHintRecord {
  return freeze({
    revision: revisionOf(value),
    hint: isRecord(value) ? parseHint(value.hint) : null
  });
}

function parseHint(value: unknown): AuthFnSessionHint | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !HINT_KEYS.has(key))) {
    return null;
  }
  if (
    value.v !== 1
    || !isText(value.authority, MAX_AUTHORITY_LENGTH)
    || !isText(value.actorId, MAX_ID_LENGTH)
    || !isText(value.sessionId, MAX_ID_LENGTH)
    || !isTime(value.validatedAt)
    || (value.expiresAt !== undefined && !isTime(value.expiresAt))
  ) {
    return null;
  }
  let metadata: AuthFnSessionHintMetadata | undefined;
  if (value.metadata !== undefined) {
    metadata = parseMetadata(value.metadata, false);
    if (metadata === undefined) {
      return null;
    }
  }
  return freeze({
    v: 1 as const,
    authority: value.authority,
    actorId: value.actorId,
    sessionId: value.sessionId,
    validatedAt: value.validatedAt,
    ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt as number }),
    ...(metadata === undefined ? {} : { metadata: freeze(metadata) })
  });
}

/** Valid metadata as a fresh object; invalid metadata throws when `strict`, else `undefined`. */
function parseMetadata(value: unknown, strict: boolean): AuthFnSessionHintMetadata | undefined {
  if (value === undefined && strict) {
    return undefined;
  }
  const fail = (): undefined => {
    if (strict) {
      throw new TypeError('persist must return at most 16 keys of strings, finite numbers, booleans or null');
    }
    return undefined;
  };
  const prototype: unknown = isRecord(value) ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    return fail();
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_METADATA_KEYS) {
    return fail();
  }
  const metadata: Record<string, string | number | boolean | null> = {};
  for (const [key, entry] of entries) {
    const valid = METADATA_KEY_PATTERN.test(key) && (
      entry === null
      || typeof entry === 'boolean'
      || (typeof entry === 'number' && Number.isFinite(entry))
      || (typeof entry === 'string' && entry.length <= MAX_METADATA_STRING_LENGTH)
    );
    if (!valid) {
      return fail();
    }
    metadata[key] = entry as string | number | boolean | null;
  }
  return metadata;
}

function classify(result: unknown): Outcome {
  if (!isRecord(result)) {
    return { kind: 'unverified', error: MALFORMED_ERROR };
  }
  if (result.ok === true) {
    const session = isRecord(result.data) ? result.data.session : undefined;
    if (session === null) {
      return { kind: 'signed-out' };
    }
    return isUserSession(session)
      ? { kind: 'authenticated', session }
      : { kind: 'unverified', error: MALFORMED_ERROR };
  }
  const error = result.ok === false && isRecord(result.error) ? result.error : null;
  if (!error || typeof error.code !== 'string' || typeof error.retryable !== 'boolean') {
    return { kind: 'unverified', error: MALFORMED_ERROR };
  }
  return {
    kind: 'unverified',
    error: freeze({
      code: error.code,
      message: typeof error.message === 'string' ? error.message : '',
      retryable: error.retryable
    })
  };
}

function isUserSession(value: unknown): value is AuthFnSession {
  return isRecord(value)
    && value.type === 'session'
    && value.actorType === 'user'
    && isText(value.id, MAX_ID_LENGTH)
    && isText(value.actorId, MAX_ID_LENGTH);
}

function sameSession(left: AuthFnSessionHint | null, right: AuthFnSessionHint | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return left.authority === right.authority
    && left.actorId === right.actorId
    && left.sessionId === right.sessionId;
}

function requireAuthority(value: unknown): string {
  if (!isText(value, MAX_AUTHORITY_LENGTH)) {
    throw new TypeError('authority must be a non-empty string');
  }
  return value;
}

function toMillis(value: unknown): number | undefined {
  const millis = value instanceof Date
    ? value.getTime()
    : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return isTime(millis) ? millis : undefined;
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function freeze<T>(value: T): T {
  return Object.freeze(value);
}
