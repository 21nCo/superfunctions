import { createIndexedDbRunner } from './indexed-db.js';
import type { AuthFnIndexedDbFactoryLike } from './browser-handoff.js';
import type {
  AuthFnAuthMethod,
  AuthFnErrorEnvelope,
  AuthFnSession,
  AuthFnSessionEnvelope
} from './types.js';

/**
 * A restorable AuthFn session (AUTH-39): restores a persisted hint as
 * `tentative`, revalidates it against the host's authority, and fences every
 * result by generation and refresh, in memory and at the store's atomic
 * compare-and-set over the revision read before the authority was asked.
 * Host sign-ins and sign-outs persist over every record of the session they
 * replaced, including this tab's own earlier writes. Records are kept per
 * authority. Regional resolution, offline access and bootstrap stay with the
 * host. The contract is documented in docs/content/docs/sdk/client.md
 * ("Restorable session").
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
  /** The authority that validated the session; the authority of its record. */
  readonly authority: string;
  readonly actorId: string;
  readonly sessionId: string;
  /** When the authority last validated it, in milliseconds since the epoch. */
  readonly validatedAt: number;
  /** When the session expires, in milliseconds since the epoch, if the authority said. */
  readonly expiresAt?: number;
  readonly metadata?: AuthFnSessionHintMetadata;
}

/** The stored record of one authority. `hint: null` records an authoritative sign-out. */
export interface AuthFnSessionHintRecord {
  readonly revision: number;
  readonly hint: AuthFnSessionHint | null;
  /**
   * An opaque id of the session object that wrote the record, random per
   * `createRestorableSession` call and never derived from the user. A host
   * transition overwrites the session's own earlier writes by it.
   */
  readonly writer?: string;
  /**
   * An opaque id random per write, never derived from the user. Two writes
   * never share one, so a store that was reset and reused a revision cannot
   * make another write look like the record a writer read. Records without
   * one that share a revision and hint cannot be told apart: a store that can
   * be reset and reuse revisions must keep it or give each record one.
   */
  readonly writeId?: string;
}

/** One compare-and-set of an authority's record. */
export interface AuthFnSessionHintWrite {
  readonly authority: string;
  readonly expectedRevision: number;
  /** The new record, with revision `expectedRevision + 1`. */
  readonly record: AuthFnSessionHintRecord;
  /**
   * The write fence. The store calls it synchronously in the same atomic step
   * as the revision comparison, immediately before it replaces the record,
   * with the value it holds for the authority (`null` when none), and does
   * not write (and resolves `false`) when it does not return `true`. The
   * fence compares that value with the record the writer read, so a store
   * that was reset and reused the revision for another record that carries a
   * `writeId` (or differs in any other field) is not overwritten. A store that can still roll the write back before it
   * becomes visible (IndexedDB before its transaction commits) checks it
   * again and does.
   */
  readonly isCurrent: (stored?: unknown) => boolean;
}

/**
 * Storage shared by every tab that restores the same session, holding one
 * record per authority.
 *
 * The storage contract: the revision of an authority's stored record is a
 * non-negative safe integer, `0` when nothing (or nothing readable) is
 * stored, and every writer replaces the record only through `compareAndSet`,
 * with the revision it last read and the next revision
 * `expectedRevision + 1`.
 */
export interface AuthFnSessionHintStore {
  /** The stored record of `authority`, or `null`. What is read is validated before use. */
  read(authority: string): Promise<unknown>;
  /**
   * Replaces the record of `write.authority` with `write.record` only if its
   * stored revision equals `write.expectedRevision` and
   * `write.isCurrent(storedValue)` returns `true`, atomically with respect to every writer sharing the
   * store, and reports whether it did.
   */
  compareAndSet(write: AuthFnSessionHintWrite): Promise<boolean>;
  /** Calls `onChange` after a record may have changed; returns the unsubscribe. */
  subscribe?(onChange: () => void): () => void;
}

export type AuthFnRestorableSessionState =
  | AuthFnRestorableSessionStateOf<'idle'>
  /** No hint is shown; the authority has not answered yet. */
  | AuthFnRestorableSessionStateOf<'restoring'>
  /** A restored hint, shown until the authority answers. */
  | AuthFnRestorableSessionStateOf<'tentative', { readonly hint: AuthFnSessionHint }>
  /**
   * The authority gave no answer (offline, transport or server error) or an
   * answer that is not a valid session response. The hint, if any, is still
   * tentative: the hint this tab last held, never one the store has signed
   * out. It may be held in memory only, when this tab's sign-in lost to, or
   * its authority's answer contradicts, a session another tab stored, or a
   * sign-in the host reported could not be written; a restart restores the
   * stored record instead. `transient` is the error's `retryable`.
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
   * recorded one in the shared store (`storage`). A failed revalidation
   * leaves it signed out.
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
   * result can no longer be used; the session then stops waiting for it, even
   * if the adapter never settles, and discards a later result.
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
   * expired; `false` never restores. On an authority change the policy also
   * decides whether the previous authority's hint stays shown, unless the
   * new authority has a host sign-in or sign-out that was never written:
   * the newest result published there (that transition, or a later
   * authority answer) is shown again instead.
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

/**
 * Every method returning a promise resolves with the session state current
 * when the promise settles, after a short chain of microtasks queued meanwhile
 * (for example by a state listener) has run, never with a snapshot its work
 * took earlier. A callback queued later can still change the state before the
 * caller resumes, so check `isCurrent(result.generation)` before acting on it.
 */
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
  /**
   * Reports a session the host obtained by signing in. Throws a `TypeError`,
   * without changing anything, when `session` is not a valid user session.
   */
  signedIn(session: AuthFnSession): Promise<AuthFnRestorableSessionState>;
  /** Reports a sign-out the host completed. */
  signedOut(): Promise<AuthFnRestorableSessionState>;
  /** Switches to another authority (a regional transition), restores its hint and revalidates. */
  setAuthority(authority: string): Promise<AuthFnRestorableSessionState>;
  /**
   * Aborts work in flight and stops following the store. A sign-in or
   * sign-out the host already reported is still persisted.
   */
  dispose(): void;
}

const MAX_ID_LENGTH = 512;
const MAX_WRITER_LENGTH = 128;
const MAX_AUTHORITY_LENGTH = 2048;
const MAX_METADATA_KEYS = 16;
const MAX_METADATA_STRING_LENGTH = 256;
/** Bounds the compare-and-set retries over records this tab may overwrite. */
const MAX_WRITE_ATTEMPTS = 5;
const METADATA_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const AUTH_METHODS: ReadonlySet<string> = new Set<AuthFnAuthMethod>([
  'password', 'email-otp', 'oauth-google', 'oauth-apple', 'oauth-github', 'api-key', 'two-factor'
]);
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
const STORE_ERROR: AuthFnErrorEnvelope['error'] = Object.freeze({
  code: 'AUTHFN_SESSION_STORE_CONFLICT',
  message: 'The answer could not be ordered against the session store',
  retryable: true
});
/** How many writes this tab remembers per authority, for host transitions to supersede. */
const MAX_OWN_WRITES = 16;
/** Microtask turns a public method waits after its work, so host callbacks queued meanwhile run first. */
const SETTLE_HOPS = 4;

type Outcome =
  | { kind: 'authenticated'; session: AuthFnSession }
  | { kind: 'signed-out' }
  | { kind: 'unverified'; error: AuthFnErrorEnvelope['error'] };

/**
 * A record as read: `hint` is `undefined` when nothing readable is stored
 * (no record, or a malformed one), which is never a sign-out.
 */
/**
 * What a host transition replaced (stored sessions and this tab's earlier
 * writes, by write id) and the newest result published for its authority
 * since: `null` for a sign-out (`cause` says whose), a hint (the sign-in's,
 * or a later authority answer's), or `undefined` while the sign-in's hint is
 * being built. A later authority answer, persisted or shown in memory alone,
 * replaces what the transition showed.
 */
interface Supersession {
  readonly scope: string;
  readonly supersedes: ReadonlySet<string>;
  readonly ownBefore: ReadonlySet<string>;
  shows: AuthFnSessionHint | null | undefined;
  cause: 'sign-out' | 'authority';
}

/**
 * What applying a record a refresh read did, or `false` when a host callback
 * superseded the refresh. `kept`: the held hint stands (or a sign-out or a
 * newer hint of the held session is shown); `replaced`: another session's
 * approved hint is shown; `rejected`: another session's record was adopted
 * but the restore policy rejected its hint, so the held one is no longer the
 * stored session; `contradicted`: a session this tab's authority answered
 * differently for, left alone with the held hint standing.
 */
type Applied = false | 'kept' | 'replaced' | 'rejected' | 'contradicted';

interface StoredRecord {
  readonly revision: number;
  readonly hint: AuthFnSessionHint | null | undefined;
  readonly writer?: string;
  readonly writeId?: string;
}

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

  /** Tells this session's writes apart from every other writer's, including a peer's at the same revision. */
  const writer = createWriterId();
  let generation = 0;
  let refreshSeq = 0;
  /** Changes with the authority; revisions are only compared within one. */
  let scopeEpoch = 0;
  /**
   * The latest record of the current authority this tab read or wrote,
   * whether or not the restore policy let it be shown. It is the baseline of
   * a host transition and names the stored session a transition supersedes.
   */
  let seen: StoredRecord | null = null;
  /**
   * The version (`versionKey`) of the current authority's record that this
   * tab's state reflects, or `null` before it reflects one. A store
   * notification adopts a record only when its version differs; a reset store
   * can reuse a revision for another record.
   */
  let adopted: string | null = null;
  /**
   * Per authority, a host transition reported before any record was ordered
   * against it (its write failed or was skipped), with the stored sessions
   * and own writes it superseded. A record read then has no known order to
   * the transition, so it is not adopted: one of a superseded session (or
   * this tab's earlier write) is overwritten by an authority answer, anything
   * else is left to the authority. An authority change neither settles nor
   * discards it: returning to the authority finds it still unsettled.
   */
  const unsettled = new Map<string, Supersession>();
  /**
   * The session of a record another tab stored that this tab's authority then
   * answered differently for. Further records of it are not revalidated, so
   * tabs whose authority answers differ stop instead of revalidating each
   * other's writes forever. Like `pending`, it lasts only until an answer of
   * this tab is ordered for that session (an authenticated answer naming it,
   * an answer agreeing with a newer record of it, or this tab's own write) or
   * another record is stored; a later answer is then written like any other.
   */
  let contradicted: string | null = null;
  /**
   * The session of a record another tab stored that this tab adopted (by a
   * notification, a refresh's read or a host transition's conflict) and that
   * no answer of this tab's authority has been ordered against yet. Until an
   * answer is, every refresh revalidates it and holds a contradicting answer
   * (another session or a sign-out) in memory; an offline, malformed or
   * superseded revalidation leaves the obligation in place. It is cleared by
   * an answer for that session, a write of this tab or another record. Only a
   * tab holding an answer (`answered`) or a hint sets it; one without either
   * answers for the record it read, like a restore.
   */
  let pending: string | null = null;
  /**
   * Whether this tab holds an answer for the current authority: a host
   * transition, or an authority answer published from a refresh (persisted
   * or memory-only). With a record this tab reflects (`adopted`), it ends
   * restoration: from then on every refresh, `start()` included, applies a
   * read record by the refresh rules. An authority change resets it.
   */
  let answered = false;
  /** Whether a host transition of the current authority has no record ordered against it. */
  const isUnsettled = (): boolean => unsettled.has(authority);
  /** Whether `hint` names a session another tab stored that this tab must not overwrite with its own answer. */
  const isPeer = (hint: AuthFnSessionHint | null | undefined): boolean =>
    !!hint && (sessionKey(hint) === contradicted || sessionKey(hint) === pending);
  /** Whether `record` was stored by this tab before the transition that `ownBefore` was captured for. */
  const ownWrite = (record: StoredRecord, ownBefore: ReadonlySet<string>): boolean =>
    record.writer === writer && record.writeId !== undefined && ownBefore.has(record.writeId);
  /** Whether the unsettled transition supersedes `record`: an answer may overwrite it. */
  const supersededByUnsettled = (record: StoredRecord): boolean => {
    const transition = unsettled.get(authority);
    return transition !== undefined && (
      (record.hint ? transition.supersedes.has(sessionKey(record.hint)) : false)
      || ownWrite(record, transition.ownBefore)
    );
  };
  /** The latest host transition per authority; it fences the transition's durable write. */
  const transitions = new Map<string, number>();
  /**
   * The write ids of the records this tab asked the store to write, per
   * authority, registered before each compare-and-set. A host transition
   * supersedes every one registered before it that the store holds,
   * acknowledged or not.
   */
  const ownWrites = new Map<string, Set<string>>();
  let transitionSeq = 0;
  let controller: AbortController | null = null;
  let disposed = false;
  let following = false;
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
  const heldHint = (): AuthFnSessionHint | null => ('hint' in state ? state.hint : null);
  /**
   * Whether `gen` was superseded. Host callbacks (abort listeners, state
   * listeners, hooks, `subscribe`) can report a transition or dispose
   * synchronously, so every operation checks it after calling one.
   */
  const fenced = (gen: number): boolean => disposed || gen !== generation;
  const release = (unsubscribe: unknown): void => {
    try {
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    } catch (error) {
      report(error);
    }
  };
  /**
   * Discards the refresh in flight. Its abort listeners run last, after the
   * fences moved; the refresh order it reserved is returned, so the caller
   * can tell whether one of them started a refresh.
   */
  const cancelRefresh = (): number => {
    const reserved = ++refreshSeq;
    const aborted = controller;
    controller = null;
    aborted?.abort();
    return reserved;
  };
  /**
   * Starts a new generation (results of earlier ones are discarded). Both
   * fences are captured before the abort listeners run and returned, so the
   * caller checks them afterwards and never supersedes what a listener reported.
   */
  const advance = (): { gen: number; seq: number } => {
    const gen = ++generation;
    return { gen, seq: cancelRefresh() };
  };
  /** Store work runs one task at a time, so this tab's reads and writes stay ordered. */
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };
  /** Records what this tab read or wrote of the current authority's record. */
  const observe = (epoch: number, record: StoredRecord): void => {
    if (epoch !== scopeEpoch) {
      return;
    }
    if (seen && record.revision < seen.revision) {
      report(new Error('The session hint store went back to an earlier revision; it was reset'));
      if (epoch !== scopeEpoch) {
        // `onError` changed the authority: this record is not the new authority's baseline.
        return;
      }
    }
    seen = record;
  };
  const readRecord = async (scope: string, epoch: number): Promise<StoredRecord | null> => {
    let record: StoredRecord;
    try {
      record = parseRecord(await store.read(scope), scope);
    } catch (error) {
      report(error);
      return null;
    }
    observe(epoch, record);
    return record;
  };
  /** Records `record` as adopted if it is a record of the current authority. */
  const adoptVersion = (epoch: number, record: StoredRecord): void => {
    if (epoch === scopeEpoch) {
      adopted = versionKey(record);
    }
  };
  /**
   * The one place an unsettled host transition is settled: by a write or
   * reconciliation for `scope` that started while `under` was that
   * authority's unsettled transition. Work begun before a later transition,
   * or for another authority, leaves it unsettled.
   */
  const settle = (scope: string, under: Supersession | undefined): void => {
    if (under !== undefined && unsettled.get(scope) === under) {
      unsettled.delete(scope);
    }
  };
  /** Whether `record` is the version this tab reflects (nothing stored counts as reflected before any). */
  const reflects = (record: StoredRecord): boolean =>
    versionKey(record) === adopted || (adopted === null && record.revision === 0);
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
  /** Shows `hint` as restored if approved; `false` when the `restore` hook superseded the generation. */
  const showRestored = (hint: AuthFnSessionHint | null): boolean => {
    const gen = generation;
    const approved = hint !== null && approve(hint);
    if (disposed || gen !== generation) {
      return false;
    }
    setState(approved && hint ? { status: 'tentative', ...base(), hint } : { status: 'restoring', ...base() });
    return !fenced(gen);
  };
  /**
   * Shows the newest result published for the current authority while its
   * host transition is unsettled: a sign-out (the host's or a later
   * authority answer's), or a hint as tentative (the sign-in's or a later
   * authority answer's; never a hint carried from another authority);
   * `false` when a state listener superseded it.
   */
  const showTransition = (transition: Supersession): boolean => {
    const gen = generation;
    const { shows, cause } = transition;
    if (shows === null) {
      setState({ status: 'signed-out', ...base(), cause });
    } else {
      setState(shows ? { status: 'tentative', ...base(), hint: shows } : { status: 'restoring', ...base() });
    }
    return !fenced(gen);
  };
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
  /** One compare-and-set; a throwing store counts as a refused write and is reported. */
  const compareAndSet = async (
    scope: string,
    epoch: number,
    expected: StoredRecord,
    hint: AuthFnSessionHint | null,
    isCurrent: () => boolean
  ): Promise<boolean | 'failed'> => {
    const expectedRevision = expected.revision;
    const expectedVersion = versionKey(expected);
    const record = freeze({ revision: expectedRevision + 1, hint, writer, writeId: createWriterId() });
    // Captured at dispatch for this write's authority: the acknowledgement of a
    // write sent before a later transition, or for another authority, never settles it.
    const under = unsettled.get(scope);
    let mine = ownWrites.get(scope);
    if (!mine) {
      mine = new Set();
      ownWrites.set(scope, mine);
    }
    mine.add(record.writeId);
    if (mine.size > MAX_OWN_WRITES) {
      mine.delete(mine.values().next().value as string);
    }
    try {
      const replaced = (await store.compareAndSet(freeze({
        authority: scope,
        expectedRevision,
        record,
        // A store that passes what it holds lets the fence refuse another record at a reused revision.
        isCurrent: (...stored: unknown[]) =>
          (stored.length === 0 || versionKey(parseRecord(stored[0], scope)) === expectedVersion) && isCurrent()
      }))) === true;
      if (replaced) {
        observe(epoch, record);
        adoptVersion(epoch, record);
        settle(scope, under);
        if (epoch === scopeEpoch) {
          // This tab's own record replaced whatever another tab stored.
          contradicted = null;
          pending = null;
        }
      }
      return replaced;
    } catch (error) {
      report(error);
      return 'failed';
    }
  };

  /**
   * Adopts a record of the current authority that another writer stored
   * after the one this tab reflects. A sign-out is adopted as it is and
   * discards the refresh in flight; the hint of the session this tab holds
   * updates it (and is revalidated with `revalidateHeld`); any other hint is
   * shown as restored and revalidated once (unless this tab's authority
   * already contradicted it); an unreadable record is revalidated, and then
   * overwritten.
   */
  const adoptRecord = (record: StoredRecord, mode: { revalidateHeld?: boolean } = {}): void => {
    if (isUnsettled()) {
      // A host transition with no record ordered against it outranks what
      // was read: it stays shown and the authority decides.
      if (!controller) {
        void runRefresh();
      }
      return;
    }
    adopted = versionKey(record);
    if (record.hint === undefined) {
      if (!controller) {
        void runRefresh();
      }
      return;
    }
    if (record.hint === null) {
      contradicted = null;
      pending = null;
      if (state.status === 'signed-out') {
        cancelRefresh();
      } else if (!fenced(advance().gen)) {
        setState({ status: 'signed-out', ...base(), cause: 'storage' });
      }
      return;
    }
    if (sessionKey(record.hint) === contradicted) {
      return;
    }
    const held = heldHint();
    const gen = generation;
    if (held && sameSession(record.hint, held)) {
      // Another tab validated the session this tab holds. A refresh in flight
      // continues: it compares with the record it read first, so a different
      // answer it gets cannot replace this newer validation. Its hint is held
      // only if the restore policy approves it; an authenticated tab keeps the
      // hint it validated otherwise.
      const approved = approve(record.hint);
      if (fenced(gen)) {
        return;
      }
      const authenticated = state.status === 'authenticated';
      if (approved || !authenticated) {
        setState(approved
          ? { ...state, hint: record.hint } as AuthFnRestorableSessionState
          : { status: 'restoring', ...base() });
      }
      if (!fenced(gen) && (mode.revalidateHeld || (!approved && !authenticated))) {
        void runRefresh({ revalidating: true });
      }
      return;
    }
    // Without an answer or a hint of its own, this tab answers for the record like a restore.
    contradicted = null;
    pending = answered || held ? sessionKey(record.hint) : null;
    const fence = advance();
    // A refresh a host callback started meanwhile revalidates it instead.
    if (!fenced(fence.gen) && showRestored(record.hint) && fence.seq === refreshSeq) {
      void runRefresh({ revalidating: true });
    }
  };

  /** Re-reads the current authority's record and adopts it if it is not the adopted one. */
  const onStoreChange = (): void => {
    if (disposed) {
      return;
    }
    const gen = generation;
    const epoch = scopeEpoch;
    void enqueue(async () => {
      if (disposed) {
        return;
      }
      if (gen !== generation || epoch !== scopeEpoch) {
        // A transition came first: look again after the work it queued.
        onStoreChange();
        return;
      }
      const record = await readRecord(authority, epoch);
      if (disposed || record === null) {
        return;
      }
      if (gen !== generation || epoch !== scopeEpoch) {
        onStoreChange();
        return;
      }
      if (reflects(record)) {
        adopted = versionKey(record);
        return;
      }
      // A newer record, or another record of a store that was reset: another writer's record.
      adoptRecord(record);
    });
  };
  /**
   * Subscribes to the store once. A transition calls it after reserving its
   * fence and gets `false` when `subscribe` reported a later transition on
   * the same authority, which replaces it untouched.
   */
  const follow = (transition?: { scope: string; seq: number }): boolean => {
    const outranked = () => transition !== undefined && transitions.get(transition.scope) !== transition.seq;
    if (following || disposed || typeof store.subscribe !== 'function') {
      return !outranked();
    }
    following = true;
    try {
      const unsubscribe = store.subscribe(onStoreChange);
      if (disposed) {
        // `subscribe` disposed the session: nothing releases it later.
        release(unsubscribe);
      } else {
        unsubscribeStore = unsubscribe;
      }
    } catch (error) {
      following = false;
      report(error);
    }
    return !outranked();
  };

  /** Publishes an authoritative refresh answer; a change of identity starts a new generation. */
  const applyAnswer = (outcome: Outcome, hint: AuthFnSessionHint | null): void => {
    if (outcome.kind === 'signed-out' || outcome.kind === 'authenticated') {
      answered = true;
      // An unsettled transition of this authority is shown on return as this
      // newer answer, never as the sign-in or sign-out it superseded.
      const transition = unsettled.get(authority);
      if (transition) {
        const signedOut = outcome.kind === 'signed-out' || hint === null;
        transition.shows = signedOut ? null : hint;
        transition.cause = signedOut ? 'authority' : transition.cause;
      }
    }
    if (outcome.kind === 'signed-out' || hint === null) {
      if (state.status === 'signed-out' || !fenced(advance().gen)) {
        setState({ status: 'signed-out', ...base(), cause: 'authority' });
      }
      return;
    }
    if (outcome.kind !== 'authenticated') {
      return;
    }
    if (sessionKey(hint) === pending || sessionKey(hint) === contradicted) {
      // The authority answered for the peer session: it is this tab's to write again.
      contradicted = null;
      pending = null;
    }
    const held = heldHint();
    if ((!held || !sameSession(held, hint)) && fenced(advance().gen)) {
      return;
    }
    setState({ status: 'authenticated', ...base(), session: outcome.session, hint });
  };

  /** Reports that the answer could not be ordered against the store; never a sign-out. */
  const storeUnverified = (): AuthFnRestorableSessionState =>
    state.status === 'signed-out'
      ? state
      : setState({ status: 'unverified', ...base(), hint: heldHint(), error: STORE_ERROR, transient: true });

  /**
   * Persists a refresh answer over `baseline`, the record read before the
   * authority was asked, while `current()` holds, and publishes it only once
   * the write succeeded or a later read shows `baseline` unchanged. A
   * different record stored since was written after the request started: it
   * is kept and adopted, never replaced by this answer. Without a baseline
   * the answer is published in memory only while the store stays unreadable;
   * a record read then is returned to be applied (`refetch`). While a host
   * transition is unsettled, a record it superseded is overwritten and any
   * other record leaves the transition shown (`again`: ask the authority over it).
   */
  const persistAnswer = async (input: {
    current: () => boolean;
    scope: string;
    epoch: number;
    outcome: Outcome;
    hint: AuthFnSessionHint | null;
    baseline: StoredRecord | null;
    revalidating: boolean;
  }): Promise<AuthFnRestorableSessionState | { readonly refetch: StoredRecord } | { readonly again: true }> => {
    const { current, scope, epoch, outcome, hint, baseline } = input;
    // This refresh started after any transition of its authority that is unsettled now (a transition moves its generation).
    const under = unsettled.get(scope);
    const publish = (): AuthFnRestorableSessionState => {
      if (current()) {
        applyAnswer(outcome, hint);
      }
      return state;
    };
    /**
     * A record stored after `baseline`: the same answer is adopted (with the
     * stored hint if the restore policy approves it), anything else wins.
     */
    const keepNewer = (stored: StoredRecord): AuthFnRestorableSessionState => {
      if (sameSession(stored.hint, hint)) {
        adoptVersion(epoch, stored);
        settle(scope, under);
        if (epoch === scopeEpoch) {
          // The answer agrees with the record another tab stored.
          contradicted = null;
          pending = null;
        }
        const held = stored.hint && approve(stored.hint) ? stored.hint : hint;
        if (current()) {
          applyAnswer(outcome, held);
        }
      } else {
        adoptRecord(stored, { revalidateHeld: true });
      }
      return state;
    };
    if (!current()) {
      return state;
    }
    if (baseline === null) {
      const stored = await readRecord(scope, epoch);
      if (!current()) {
        return state;
      }
      if (stored === null) {
        return publish();
      }
      // A record the first read missed may be newer than the answer: it is applied first.
      return { refetch: stored };
    }
    if (
      input.revalidating && !isUnsettled() && baseline.hint && !sameSession(hint, baseline.hint)
      && (hint !== null || isPeer(baseline.hint))
    ) {
      // This tab's authority contradicts the session another tab stored, with
      // another session or (for a peer session this tab holds an answer
      // against) a sign-out: it holds the answer here and leaves that record
      // alone, unless a newer one replaced it.
      const stored = await readRecord(scope, epoch);
      if (!current()) {
        return state;
      }
      if (stored === null || versionKey(stored) === versionKey(baseline) || sameSession(stored.hint, baseline.hint)) {
        contradicted = sessionKey(baseline.hint);
        pending = null;
        if (stored) {
          adoptVersion(epoch, stored);
        }
        return publish();
      }
      return keepNewer(stored);
    }
    let expected = baseline;
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
      const replaced = await compareAndSet(scope, epoch, expected, hint, current);
      if (replaced === true) {
        return publish();
      }
      if (!current()) {
        onStoreChange();
        return state;
      }
      const stored = await readRecord(scope, epoch);
      if (!current()) {
        onStoreChange();
        return state;
      }
      if (stored === null) {
        // Only a store that fails both ways is unreadable; a refused write showed another writer.
        return replaced === 'failed' ? publish() : storeUnverified();
      }
      if (versionKey(stored) === versionKey(expected)) {
        if (replaced === false) {
          report(new Error('The session hint store refused a write at the current revision'));
        }
        return publish();
      }
      if (stored.hint === undefined || supersededByUnsettled(stored)) {
        // Nothing readable is stored, or a record the unsettled host transition replaced: no newer writer to respect.
        expected = stored;
        continue;
      }
      if (isUnsettled() && !sameSession(stored.hint, hint)) {
        // Another writer's record with no known order to the host transition,
        // perhaps stored after the authority answered: the transition stays shown.
        return { again: true };
      }
      return keepNewer(stored);
    }
    return storeUnverified();
  };

  /**
   * Persists a host sign-in (`hint`) or sign-out (`null`) over `baseline`,
   * the record this tab had seen when the host reported it. It is
   * superseded only by a later host transition on the same authority. A
   * stored record naming a session in `supersedes` was written for the
   * session the transition replaced and is overwritten, as is a record this
   * tab asked the store to write before the transition (`ownBefore`), even
   * one it has not seen acknowledged; any other record stored after the
   * baseline (a newer sign-in or sign-out) is kept, and the authority decides.
   * Without a baseline (no record of the authority was read when the host
   * reported it: before or during `start()`'s read, or right after
   * `setAuthority`), the first record read after the report is the one it
   * replaces: a sign-out is always written over it, a sign-in unless it
   * already holds exactly the reported hint (the same session alone is not
   * enough: the reported hint is newer than any record stored before it).
   */
  const persistTransition = async (input: {
    scope: string;
    epoch: number;
    seq: number;
    gen: number;
    hint: AuthFnSessionHint | null;
    baseline: StoredRecord | null;
    supersedes: Set<string>;
    ownBefore: ReadonlySet<string>;
    supersession: Supersession;
  }): Promise<AuthFnRestorableSessionState> => {
    const { scope, epoch, seq, gen, hint, supersedes, ownBefore, supersession } = input;
    const latest = () => transitions.get(scope) === seq;
    const shown = () => !disposed && gen === generation;
    let expected = input.baseline;
    /** Whether a record of this authority is ordered against the report: the baseline, or the first one read after it. */
    let ordered = expected !== null;
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
      if (!latest()) {
        return state;
      }
      if (expected !== null) {
        const replaced = await compareAndSet(scope, epoch, expected, hint, latest);
        if (replaced === 'failed') {
          return state;
        }
        if (replaced || !latest()) {
          return state;
        }
      }
      const stored = await readRecord(scope, epoch);
      if (stored === null || !latest()) {
        return state;
      }
      if (expected && versionKey(stored) === versionKey(expected)) {
        report(new Error('The session hint store refused a write at the current revision'));
        return state;
      }
      if (!ordered) {
        ordered = true;
        if (hint === null || !sameHint(stored.hint, hint)) {
          // Read first after a report made with no record read: whatever it
          // holds was stored before the report, as far as this tab can tell,
          // so it is the record the transition replaces, even one of the same
          // session with an older hint. A sign-out is always written over it
          // (fail closed), and announced to other tabs.
          if (stored.hint) {
            supersedes.add(sessionKey(stored.hint));
          }
          expected = stored;
          continue;
        }
      }
      if (
        stored.hint === undefined
        || (stored.hint && supersedes.has(sessionKey(stored.hint)))
        || ownWrite(stored, ownBefore)
      ) {
        // Nothing readable, a record of the session this transition replaced, or this tab's own earlier write.
        expected = stored;
        continue;
      }
      if (sameSession(stored.hint, hint)) {
        // Another tab recorded the same sign-in or sign-out; its hint is held if the restore policy approves it.
        adoptVersion(epoch, stored);
        settle(scope, supersession);
        if (hint && stored.hint && shown() && state.status === 'authenticated') {
          // The `restore` hook may report a transition: check again after it.
          const approved = approve(stored.hint);
          if (approved && shown() && state.status === 'authenticated') {
            setState({ ...state, hint: stored.hint });
          }
        }
        return state;
      }
      settle(scope, supersession);
      if (stored.hint === null) {
        // A sign-out another tab recorded after the baseline won over this
        // sign-in: it fails closed. It is shown (and only then adopted) until
        // a fresh authority answer, which a failed revalidation does not replace.
        if (shown()) {
          adoptVersion(epoch, stored);
          const fence = advance();
          if (!fenced(fence.gen)) {
            setState({ status: 'signed-out', ...base(), cause: 'storage' });
            // A refresh a host callback started meanwhile revalidates it instead.
            if (!fenced(fence.gen) && fence.seq === refreshSeq) {
              void runRefresh();
            }
          }
        }
        return state;
      }
      // A sign-in another tab recorded after the baseline: keep it, and let
      // the authority decide; an answer contradicting it is held, not written.
      adoptVersion(epoch, stored);
      if (epoch === scopeEpoch) {
        pending = sessionKey(stored.hint);
      }
      if (shown()) {
        void runRefresh();
      }
      return state;
    }
    return state;
  };

  /** Starts a host transition: its baseline and the stored sessions it supersedes are fixed now. */
  const beginTransition = (shows: null | undefined) => {
    // Grows by the first record read when there is no baseline yet (see `persistTransition`).
    const supersedes = new Set<string>();
    for (const hint of [seen?.hint, heldHint()]) {
      if (hint?.authority === authority) {
        supersedes.add(sessionKey(hint));
      }
    }
    const baseline = seen;
    const gen = ++generation;
    contradicted = null;
    pending = null;
    answered = true;
    const seq = ++transitionSeq;
    transitions.set(authority, seq);
    const ownBefore: ReadonlySet<string> = new Set(ownWrites.get(authority));
    const supersession: Supersession = { scope: authority, supersedes, ownBefore, shows, cause: 'sign-out' };
    unsettled.set(authority, supersession);
    const transition = { scope: authority, epoch: scopeEpoch, seq, gen, baseline, supersedes, ownBefore, supersession };
    // Last: an abort listener reporting another transition now supersedes this one.
    cancelRefresh();
    return transition;
  };

  /**
   * Shows what the current authority's record says while restoring (the
   * state is `restoring` or `tentative`): a sign-out, or an approved hint,
   * which replaces a hint carried over from the previous authority.
   */
  const applyRestored = (record: StoredRecord): Applied => {
    if (isUnsettled()) {
      // A host transition with no record ordered against it outranks what was read: the authority decides.
      return 'kept';
    }
    const gen = generation;
    const approved = record.hint ? approve(record.hint) : false;
    if (fenced(gen)) {
      // The `restore` hook superseded it.
      return false;
    }
    if (state.status !== 'restoring' && state.status !== 'tentative') {
      // The hook reported an answer: the record is applied like any refresh's.
      return adoptBaseline(record);
    }
    adopted = versionKey(record);
    const held = heldHint();
    let next: AuthFnSessionHint | null | undefined = approved ? record.hint : undefined;
    if (record.hint === null) {
      next = null;
    }
    if (next === undefined) {
      // The policy rejected it: the hint shown stays until the authority answers, but is no longer the stored session.
      return held && record.hint && !sameSession(held, record.hint) ? 'rejected' : 'kept';
    }
    if (held && !sameSession(held, next)) {
      // A different identity or a sign-out: work for the shown one is stale, the revalidation in flight is not.
      generation += 1;
    }
    const shown = generation;
    setState(next ? { status: 'tentative', ...base(), hint: next } : { status: 'signed-out', ...base(), cause: 'storage' });
    if (fenced(shown)) {
      return false;
    }
    return next !== null && !sameSession(held, next) ? 'replaced' : 'kept';
  };

  /**
   * Applies a record a refresh read before asking the authority, if it is not
   * the one this tab reflects: a sign-out shows signed-out (kept through a
   * failed revalidation), another session is shown as restored if approved
   * and revalidated without overwriting it, and a newer hint of the held
   * session updates an authenticated state. Every outcome but `kept` means
   * the answer must not replace another tab's session.
   */
  const adoptBaseline = (record: StoredRecord): Applied => {
    if (record.hint === undefined) {
      return 'kept';
    }
    // Checked before `reflects`: a contradicted record, or one of a peer
    // session no answer was ordered against, stays so on every later refresh,
    // so a contradicting answer is held in memory and never written over it.
    const isContradicted = isPeer(record.hint);
    if (reflects(record)) {
      return isContradicted ? 'contradicted' : 'kept';
    }
    if (isUnsettled()) {
      // A host transition with no record ordered against it outranks what was
      // read: the authority decides. Any other record is applied, including
      // the first one readable after an answer shown in memory alone.
      return 'kept';
    }
    adopted = versionKey(record);
    const held = heldHint();
    const kept = (gen: number): Applied => (fenced(gen) ? false : 'kept');
    if (record.hint === null) {
      contradicted = null;
      pending = null;
      if (state.status === 'signed-out') {
        return 'kept';
      }
      // The refresh continues under the new generation: its answer is newer than the sign-out.
      const gen = ++generation;
      setState({ status: 'signed-out', ...base(), cause: 'storage' });
      return kept(gen);
    }
    if (isContradicted) {
      // A newer record of the peer session: still not this tab's to overwrite.
      return 'contradicted';
    }
    if (held && sameSession(record.hint, held)) {
      if (state.status !== 'authenticated') {
        return 'kept';
      }
      // Its hint replaces the one this tab validated only if the restore policy approves it.
      const gen = generation;
      if (!approve(record.hint) || fenced(gen) || state.status !== 'authenticated') {
        return kept(gen);
      }
      setState({ ...state, hint: record.hint });
      return kept(gen);
    }
    // Without an answer or a hint of its own, this tab answers for the record like a restore.
    contradicted = null;
    pending = answered || held ? sessionKey(record.hint) : null;
    const gen = ++generation;
    const approved = approve(record.hint);
    if (fenced(gen)) {
      return false;
    }
    setState(approved ? { status: 'tentative', ...base(), hint: record.hint } : { status: 'restoring', ...base() });
    if (fenced(gen)) {
      return false;
    }
    return approved ? 'replaced' : 'rejected';
  };

  /** The refresh started last, so an operation that yields to it can return its result. */
  let latestRefresh: { seq: number; run: Promise<AuthFnRestorableSessionState> } | null = null;
  const yieldToLatest = (): Promise<AuthFnRestorableSessionState> =>
    !disposed && latestRefresh?.seq === refreshSeq ? latestRefresh.run : Promise.resolve(state);

  /**
   * What a public method resolves with: the session state current when its
   * promise settles, never the snapshot its work captured. A state listener
   * can queue a transition or `dispose` in a microtask while that work
   * finishes; the read waits for a short chain of them to run first.
   */
  const settled = async (work: Promise<AuthFnRestorableSessionState>): Promise<AuthFnRestorableSessionState> => {
    await work;
    for (let hop = 0; hop < SETTLE_HOPS; hop += 1) {
      await undefined;
    }
    return state;
  };

  /**
   * Reads the record the answer will be compared against, applies it if it
   * is newer than what this tab reflects, then asks the authority. `restore`
   * shows the record as restored; `revalidating` marks a refresh that
   * revalidates a record another tab stored. Its sequence is reserved before
   * any host callback runs, so a refresh, transition or dispose reported from
   * one supersedes it, and it never cancels the work of a newer one.
   */
  const runRefresh = (
    input: { restore?: boolean; revalidating?: boolean; recovered?: boolean; again?: boolean; reread?: boolean } = {}
  ): Promise<AuthFnRestorableSessionState> => {
    let gen = generation;
    const seq = ++refreshSeq;
    const current = () => !disposed && gen === generation && seq === refreshSeq;
    follow();
    if (!current()) {
      // `subscribe` reported a refresh or transition, or disposed.
      return yieldToLatest();
    }
    const previous = controller;
    const ctl = new AbortController();
    controller = ctl;
    // The superseded refresh's abort listeners run after this one took over.
    previous?.abort();
    if (!current()) {
      return yieldToLatest();
    }
    const scope = authority;
    const epoch = scopeEpoch;
    // Decided before the display status is rewritten below: a restore shows
    // the record as restored only while this tab has neither an answer nor a
    // record it reflects for this authority (the first start, or after an
    // authority change). Every apply of this refresh uses the same decision.
    const restoring = input.restore === true && !answered && adopted === null;
    if (state.status === 'idle') {
      setState({ status: 'restoring', ...base() });
    } else if (state.status === 'unverified') {
      setState(state.hint ? { status: 'tentative', ...base(), hint: state.hint } : { status: 'restoring', ...base() });
    }
    if (!current()) {
      return yieldToLatest();
    }
    let revalidating = input.revalidating === true;
    /** Applies a record read for this refresh and says what that did; `false` when a host callback superseded it. */
    const apply = (record: StoredRecord): Applied => {
      const applied = restoring ? applyRestored(record) : adoptBaseline(record);
      if (applied === false || disposed || seq !== refreshSeq) {
        return false;
      }
      // Applying it may start a new generation; this refresh answers for it.
      gen = generation;
      // A restore answers for the record it restored; a refresh must not overwrite another tab's session.
      revalidating ||= applied === 'contradicted' || (!restoring && applied !== 'kept');
      return applied;
    };
    const run = (async () => {
      const baseline = await enqueue(() => readRecord(scope, epoch));
      if (!current() || (baseline && !apply(baseline))) {
        return state;
      }
      let outcome: Outcome;
      try {
        // A superseded run settles when it is aborted, even if the adapter ignores the signal.
        outcome = classify(await untilAborted(ctl.signal, () => options.fetchSession({ authority: scope, signal: ctl.signal })));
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
        if (state.status === 'signed-out') {
          // A failed revalidation does not undo a sign-out.
          return state;
        }
        // It never keeps a hint the store has signed out or replaced since the
        // baseline, even without notifications: the record is read again.
        const reread = await enqueue(() => readRecord(scope, epoch));
        if (!current()) {
          return state;
        }
        let kept = heldHint();
        if (reread?.hint !== undefined && (!baseline || versionKey(reread) !== versionKey(baseline))) {
          const applied = apply(reread);
          if (applied === false) {
            return state;
          }
          // `apply` may have adopted a stored sign-out.
          if ((state as AuthFnRestorableSessionState).status === 'signed-out') {
            return state;
          }
          if (applied === 'replaced' && !input.reread) {
            // Another session restored from the record is revalidated once.
            return runRefresh({ ...input, revalidating, reread: true });
          }
          // Decided by what applying it did: only a replacement the restore
          // policy rejected drops the held hint; a contradicted record keeps it.
          kept = applied === 'rejected' ? null : heldHint();
        }
        return setState({
          status: 'unverified',
          ...base(),
          hint: kept,
          error: outcome.error,
          transient: outcome.error.retryable
        });
      }
      const hint = outcome.kind === 'authenticated' ? buildHint(outcome.session, scope) : null;
      if (!current()) {
        // The `persist` hook superseded it.
        return state;
      }
      const result = await enqueue(() => persistAnswer({
        current,
        scope,
        epoch,
        outcome,
        hint,
        baseline,
        revalidating
      }));
      if ('again' in result) {
        // Asked once more over the record; after that the host transition stays shown.
        return input.again || !current() ? state : runRefresh({ ...input, revalidating, again: true });
      }
      if (!('refetch' in result)) {
        return result;
      }
      // The record a failed read missed is applied before anything else, so
      // a later read failure cannot hide it; the authority is asked again over
      // it once, and after that the answer stays unordered.
      if (!current() || !apply(result.refetch)) {
        return state;
      }
      return input.recovered ? storeUnverified() : runRefresh({ ...input, revalidating, recovered: true });
    })();
    latestRefresh = { seq, run };
    return run;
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
        return settled(Promise.resolve(state));
      }
      if (!starting) {
        // Assigned before the restore runs, so a `start()` from a host callback joins it.
        let begin!: (run: Promise<AuthFnRestorableSessionState>) => void;
        starting = new Promise((resolve) => {
          begin = resolve;
        });
        begin(runRefresh({ restore: true }));
      }
      return settled(starting);
    },
    refresh: () => settled(runRefresh()),
    signedIn(session) {
      if (!isUserSession(session)) {
        throw new TypeError('signedIn needs an AuthFn user session');
      }
      if (disposed) {
        return settled(Promise.resolve(state));
      }
      const transition = beginTransition(undefined);
      if (!follow(transition)) {
        return settled(Promise.resolve(state));
      }
      const hint = buildHint(session, transition.scope);
      // Shown again whenever its authority becomes current while it is unsettled.
      transition.supersession.shows = hint;
      // The `persist` hook may have reported another transition or disposed the session.
      if (!disposed && transition.gen === generation) {
        setState({ status: 'authenticated', ...base(), session, hint });
      }
      return settled(enqueue(() => persistTransition({ ...transition, hint })));
    },
    signedOut() {
      if (disposed) {
        return settled(Promise.resolve(state));
      }
      const transition = beginTransition(null);
      if (!follow(transition)) {
        return settled(Promise.resolve(state));
      }
      // An abort listener may have reported a later transition or disposed the session.
      if (!fenced(transition.gen)) {
        setState({ status: 'signed-out', ...base(), cause: 'sign-out' });
      }
      return settled(enqueue(() => persistTransition({ ...transition, hint: null })));
    },
    setAuthority(next) {
      const resolved = requireAuthority(next);
      if (disposed) {
        return settled(Promise.resolve(state));
      }
      if (resolved === authority) {
        return settled(runRefresh());
      }
      const held = heldHint();
      authority = resolved;
      scopeEpoch += 1;
      seen = null;
      adopted = null;
      contradicted = null;
      pending = null;
      // An unsettled transition stays with its authority, and so does the
      // newest result published there (the host's, or a later authority
      // answer): a tab returning to it shows that again.
      const transition = unsettled.get(resolved);
      answered = transition !== undefined;
      const fence = advance();
      if (fenced(fence.gen)) {
        return settled(yieldToLatest());
      }
      // Otherwise the host's policy decides whether the previous authority's
      // hint stays shown until the new authority's record or answer replaces it.
      const shown = transition ? showTransition(transition) : showRestored(held);
      // A refresh an abort or state listener started for the new authority replaces the restore.
      return settled(shown && fence.seq === refreshSeq ? runRefresh({ restore: true }) : yieldToLatest());
    },
    dispose() {
      if (disposed) {
        return;
      }
      // Terminal before the abort listeners run: what they report is refused.
      disposed = true;
      advance();
      release(unsubscribeStore);
      unsubscribeStore = null;
      setState({ status: 'disposed', ...base() });
      listeners.clear();
    }
  };
}

/** A store in memory; every session sharing one instance behaves like a tab. */
export function createMemorySessionHintStore(): AuthFnSessionHintStore {
  const records = new Map<string, AuthFnSessionHintRecord>();
  const listeners = new Set<() => void>();
  return {
    read: async (authority) => {
      const stored = records.get(authority);
      return stored ? clone(stored) : null;
    },
    async compareAndSet(write) {
      const stored = records.get(write.authority) ?? null;
      if (revisionOf(stored) !== write.expectedRevision || !admits(write, stored)) {
        return false;
      }
      records.set(write.authority, clone(write.record));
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
  /**
   * Database name. Default `authfn-session`. Give each AuthFn IndexedDB
   * store its own database.
   */
  databaseName?: string;
  /** Record key prefix, one per restorable session of the origin. Default `session-hint`. */
  key?: string;
  /**
   * Opens the channel that tells other tabs about a write. Defaults to
   * `globalThis.BroadcastChannel`; `null` disables `subscribe`.
   */
  broadcastChannel?: ((name: string) => AuthFnBroadcastChannelLike) | null;
}

const SESSION_OBJECT_STORE = 'session-hints';

/**
 * The browser store: each authority's record lives under `[key, authority]`
 * in an IndexedDB database of the origin, and `compareAndSet` reads, fences
 * and writes it in one readwrite transaction, which the browser serializes
 * across every tab and process of the origin. A successful write is announced
 * on a `BroadcastChannel`, which reaches the other tabs' `subscribe`.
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
  const announce = (authority: string, revision: number): void => {
    try {
      if (channel) {
        channel.postMessage({ authority, revision });
      } else if (openChannel) {
        const once = openChannel(channelName);
        once.postMessage({ authority, revision });
        once.close();
      }
    } catch {
      // Other tabs then see the write on their next read.
    }
  };
  return {
    read: (authority) => run<unknown>('readonly', (records, decide) => {
      const request = records.get([key, authority]);
      request.onsuccess = () => decide(request.result ?? null);
    }),
    async compareAndSet(write) {
      const value = clone(write.record);
      let fenced = false;
      let replaced: boolean;
      try {
        replaced = await run<boolean>('readwrite', (records, decide) => {
          decide(false);
          const request = records.get([key, write.authority]);
          request.onsuccess = () => {
            // The fence is checked in the callback that writes, so nothing runs in between.
            const stored: unknown = request.result ?? null;
            if (revisionOf(stored) !== write.expectedRevision || !admits(write, stored)) {
              return;
            }
            const put = records.put(value, [key, write.authority]);
            put.onsuccess = () => {
              // Until the transaction commits the write can still be rolled
              // back: a fence that no longer admits it (for example a
              // transition reported from this event) aborts it.
              if (admits(write, stored)) {
                decide(true);
              } else {
                fenced = true;
                records.transaction.abort();
              }
            };
          };
        });
      } catch (error) {
        if (fenced) {
          return false;
        }
        throw error;
      }
      if (replaced) {
        // A BroadcastChannel never delivers to its sender: sessions sharing this instance are told here.
        for (const listener of [...listeners]) {
          queueMicrotask(listener);
        }
        announce(write.authority, value.revision);
      }
      return replaced;
    },
    ...(openChannel
      ? {
          subscribe(onChange: () => void) {
            ensureChannel();
            listeners.add(onChange);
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

/** Whether the write's fence admits it over the stored value; a throwing fence does not. */
function admits(write: AuthFnSessionHintWrite, stored: unknown): boolean {
  try {
    return write.isCurrent(stored) === true;
  } catch {
    return false;
  }
}

/** The revision of a stored value: `0` unless it is a record with a valid revision. */
function revisionOf(value: unknown): number {
  return isRecord(value) && isRevision(value.revision) ? value.revision : 0;
}

/**
 * A stored value as a record of `authority`. Only `hint: null` is a
 * sign-out; a missing or malformed record, or a hint of another authority,
 * reads as nothing readable (`hint: undefined`).
 */
function parseRecord(value: unknown, authority: string): StoredRecord {
  const revision = revisionOf(value);
  if (!isRecord(value) || !isRevision(value.revision)) {
    return freeze({ revision, hint: undefined });
  }
  // A record without a valid writer is another writer's.
  const writer = {
    ...(isText(value.writer, MAX_WRITER_LENGTH) ? { writer: value.writer } : {}),
    ...(isText(value.writeId, MAX_WRITER_LENGTH) ? { writeId: value.writeId } : {})
  };
  if (value.hint === null) {
    return freeze({ revision, hint: null, ...writer });
  }
  const hint = parseHint(value.hint);
  return freeze({ revision, hint: hint?.authority === authority ? hint : undefined, ...writer });
}

/** A random opaque id; it only has to differ between the sessions sharing a store. */
function createWriterId(): string {
  const webCrypto = (globalThis as {
    crypto?: { randomUUID?: () => string; getRandomValues?: (array: Uint8Array) => Uint8Array };
  }).crypto;
  if (typeof webCrypto?.randomUUID === 'function') {
    return webCrypto.randomUUID();
  }
  if (typeof webCrypto?.getRandomValues !== 'function') {
    // Ids every writer sharing a store can tell apart need a random source; a clock and counter can collide.
    throw new TypeError('createRestorableSession needs Web Crypto (crypto.randomUUID or crypto.getRandomValues)');
  }
  return Array.from(webCrypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Settles with what `start()` returns, or rejects as soon as `signal` aborts,
 * so an adapter that ignores it cannot hold the caller. The listener is added
 * before the adapter sees the signal, so none of its listeners can suppress it.
 */
function untilAborted<T>(signal: AbortSignal, start: () => T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let work: Promise<T>;
    try {
      work = Promise.resolve(start());
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      reject(error);
      return;
    }
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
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
    if (typeof result.requestId !== 'string') {
      return { kind: 'unverified', error: MALFORMED_ERROR };
    }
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

/**
 * A user session in the shape `AuthFnSession` requires, whose subject is the
 * session's actor. Optional fields may be absent or `null` (servers copy
 * optional columns such as the primary email as `null`).
 */
function isUserSession(value: unknown): value is AuthFnSession {
  if (
    !isRecord(value)
    || value.type !== 'session'
    || value.actorType !== 'user'
    || !isText(value.id, MAX_ID_LENGTH)
    || !isText(value.actorId, MAX_ID_LENGTH)
    || !isRecord(value.subject)
    || value.subject.actorType !== 'user'
    || value.subject.actorId !== value.actorId
    || ![value.subject.tenantId, value.subject.regionId, value.subject.email].every(isOptionalString)
    || !(value.subject.attributes == null || isRecord(value.subject.attributes))
    || !isStringList(value.resourceIds)
    || !isStringList(value.methods)
    || !value.methods.every((method) => AUTH_METHODS.has(method))
    || !(value.scopes == null || isStringList(value.scopes))
    || ![value.tenantId, value.regionId, value.primaryEmail].every(isOptionalString)
    || !(value.metadata == null || isRecord(value.metadata))
  ) {
    return false;
  }
  // An expiry the hint cannot record would let the hint outlive the session.
  return value.expiresAt == null || toMillis(value.expiresAt) !== undefined;
}

function isOptionalString(value: unknown): boolean {
  return value == null || typeof value === 'string';
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/** The identity of a hint's session. */
function sessionKey(hint: AuthFnSessionHint): string {
  return JSON.stringify([hint.authority, hint.actorId, hint.sessionId]);
}

/**
 * One version of a stored record: a canonical serialization of the whole
 * record as parsed, including its write id. A store that was reset can reuse
 * a revision for another record, which differs in its write id when both
 * carry one; identical records without one are indistinguishable.
 */
function versionKey(record: StoredRecord): string {
  const { hint } = record;
  return JSON.stringify([
    record.revision,
    record.writer ?? null,
    record.writeId ?? null,
    hint === undefined ? 'unreadable' : hintFields(hint)
  ]);
}

/** A hint's fields in a canonical order (metadata keys sorted). */
function hintFields(hint: AuthFnSessionHint | null): unknown {
  return hint === null
    ? null
    : [
        hint.authority,
        hint.actorId,
        hint.sessionId,
        hint.validatedAt,
        hint.expiresAt ?? null,
        hint.metadata ? Object.keys(hint.metadata).sort(compareCodeUnits).map((key) => [key, hint.metadata![key]]) : null
      ];
}

/** Code-unit order: deterministic in every locale, as a canonical key needs. */
function compareCodeUnits(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/** Whether a stored hint equals `hint` field for field (an unreadable one never does). */
function sameHint(stored: AuthFnSessionHint | null | undefined, hint: AuthFnSessionHint): boolean {
  return stored !== undefined && JSON.stringify(hintFields(stored)) === JSON.stringify(hintFields(hint));
}

/** Whether two hints name the same session (or are both a sign-out). */
function sameSession(
  left: AuthFnSessionHint | null | undefined,
  right: AuthFnSessionHint | null | undefined
): boolean {
  if (!left || !right) {
    return left === null && right === null;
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
  let millis = Number.NaN;
  if (value instanceof Date) {
    millis = value.getTime();
  } else if (typeof value === 'string') {
    millis = Date.parse(value);
  }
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
