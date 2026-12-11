import { IDBFactory, IDBObjectStore as FakeIDBObjectStore } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import type { AuthFnRuntimeConfig } from 'authfn';
import { authFnPasswordPlugin } from '@authfn/password';
import { createTestServer } from './test-server.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import {
  createAuthFnClient,
  createAuthFnRegionalClient,
  createIndexedDbSessionHintStore,
  createMemorySessionHintStore,
  createRestorableSession,
  type AuthFnErrorEnvelope,
  type AuthFnRestorableSessionOptions,
  type AuthFnRestorableSessionState,
  type AuthFnSession,
  type AuthFnSessionEnvelope,
  type AuthFnSessionHint,
  type AuthFnSessionHintRecord,
  type AuthFnSessionHintStore,
  type AuthFnSessionHintWrite
} from '../index.js';

const EU = 'https://eu.auth.example.com/auth';
const US = 'https://us.auth.example.com/auth';
const NOW = Date.UTC(2026, 10, 28, 12);

function userSession(actorId: string, id: string): AuthFnSession {
  return {
    id,
    type: 'session',
    actorType: 'user',
    actorId,
    subject: { actorId, actorType: 'user', email: `${actorId}@example.com`, attributes: { plan: 'pro' } },
    resourceIds: [],
    methods: ['password'],
    scopes: ['*'],
    primaryEmail: `${actorId}@example.com`,
    expiresAt: new Date(NOW + 3_600_000).toISOString()
  };
}

const answer = (session: AuthFnSession | null): AuthFnSessionEnvelope => ({
  ok: true,
  data: { session, token: 'test-bearer-token-not-persisted' },
  requestId: 'test-request'
});

const failure = (retryable: boolean): AuthFnErrorEnvelope => ({
  ok: false,
  error: { code: retryable ? 'AUTHFN_NETWORK_ERROR' : 'AUTHFN_FORBIDDEN', message: 'test failure', retryable },
  requestId: 'test-request'
});

interface PendingFetch {
  authority: string;
  signal: AbortSignal;
  resolve(result: AuthFnSessionEnvelope | AuthFnErrorEnvelope): void;
  reject(error: unknown): void;
}

/** An authority whose answers the test releases one by one. */
function fakeAuthority() {
  const calls: PendingFetch[] = [];
  const fetchSession: AuthFnRestorableSessionOptions['fetchSession'] = ({ authority, signal }) =>
    new Promise((resolve, reject) => {
      calls.push({ authority, signal, resolve, reject });
    });
  return { calls, fetchSession, last: () => calls[calls.length - 1]! };
}

/** An authority that answers every request at once with `respond`. */
function answeringAuthority(respond: (authority: string) => AuthFnSessionEnvelope | AuthFnErrorEnvelope) {
  const calls: string[] = [];
  const fetchSession: AuthFnRestorableSessionOptions['fetchSession'] = async ({ authority }) => {
    calls.push(authority);
    return respond(authority);
  };
  return { calls, fetchSession };
}

/** Holds store calls until the test releases them, to interleave them with transitions. */
function gate() {
  let held = false;
  const waiting: Array<() => void> = [];
  return {
    hold: () => {
      held = true;
    },
    release: () => {
      held = false;
      for (const resume of waiting.splice(0)) {
        resume();
      }
    },
    pending: () => waiting.length,
    pass: (): Promise<void> => (held ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve())
  };
}

/**
 * Records every successful write, so a test can see what was ever persisted;
 * `writes` and `reads` can be held to interleave them.
 */
function recordingStore(inner: AuthFnSessionHintStore = createMemorySessionHintStore(), follow = true) {
  const writes: Array<AuthFnSessionHintRecord & { authority: string }> = [];
  const writeGate = gate();
  const readGate = gate();
  const store: AuthFnSessionHintStore = {
    async read(authority) {
      await readGate.pass();
      return inner.read(authority);
    },
    async compareAndSet(write) {
      await writeGate.pass();
      const replaced = await inner.compareAndSet(write);
      if (replaced) {
        writes.push({ authority: write.authority, ...write.record });
      }
      return replaced;
    },
    ...(follow && inner.subscribe ? { subscribe: inner.subscribe.bind(inner) } : {})
  };
  return {
    store,
    writes,
    writeGate,
    readGate,
    stored: async (authority = EU) => (await inner.read(authority)) as AuthFnSessionHintRecord | null
  };
}

function tab(options: Partial<AuthFnRestorableSessionOptions> & Pick<AuthFnRestorableSessionOptions, 'fetchSession' | 'store'>) {
  const statuses: string[] = [];
  const session = createRestorableSession({ authority: EU, now: () => NOW, ...options });
  session.subscribe((state) => statuses.push(label(state)));
  return { session, statuses };
}

function label(state: AuthFnRestorableSessionState): string {
  if (state.status === 'authenticated') {
    return `authenticated:${state.session.actorId}`;
  }
  if (state.status === 'tentative') {
    return `tentative:${state.hint.actorId}`;
  }
  if (state.status === 'signed-out') {
    return `signed-out:${state.cause}`;
  }
  return state.status;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const hintOf = (actorId: string, sessionId: string, authority = EU): AuthFnSessionHint =>
  ({ v: 1, authority, actorId, sessionId, validatedAt: NOW - 60_000, expiresAt: NOW + 60_000 });

/** A write by another party following the storage contract. */
function put(store: AuthFnSessionHintStore, expectedRevision: number, hint: unknown, authority = EU) {
  return store.compareAndSet({
    authority,
    expectedRevision,
    record: { revision: expectedRevision + 1, hint } as AuthFnSessionHintRecord,
    isCurrent: () => true
  } satisfies AuthFnSessionHintWrite);
}

async function seed(store: AuthFnSessionHintStore, actorId: string, sessionId: string, authority = EU) {
  expect(await put(store, 0, hintOf(actorId, sessionId, authority), authority)).toBe(true);
}

describe('createRestorableSession: restore on startup', () => {
  it('shows an approved hint tentatively until the authority validates it, and persists only identifiers and approved metadata', async () => {
    const { store, stored } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({
      fetchSession: authority.fetchSession,
      store,
      persist: (current) => ({ plan: String(current.subject.attributes?.plan) })
    });

    const started = session.start();
    await settle();
    expect(session.getState()).toMatchObject({ status: 'tentative', hint: { actorId: 'user-a' } });
    expect(authority.calls.map((call) => call.authority)).toEqual([EU]);

    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await started;
    expect(statuses).toEqual(['idle', 'restoring', 'tentative:user-a', 'authenticated:user-a']);
    expect(await stored()).toEqual({
      revision: 2,
      hint: {
        v: 1,
        authority: EU,
        actorId: 'user-a',
        sessionId: 'session-a',
        validatedAt: NOW,
        expiresAt: NOW + 3_600_000,
        metadata: { plan: 'pro' }
      },
      writer: expect.any(String),
      writeId: expect.any(String)
    });
    expect(JSON.stringify(await stored())).not.toMatch(/@example\.com|bearer|scope|methods|Email/);
  });

  it('restores only hints the host policy approves: by default unexpired hints of the current authority', async () => {
    const cases: Array<[string, (store: AuthFnSessionHintStore) => Promise<unknown>, Partial<AuthFnRestorableSessionOptions>, string]> = [
      ['a hint of another authority in this record', (store) => put(store, 0, hintOf('user-a', 'session-a', US)), {}, 'restoring'],
      ['a hint only another authority recorded', (store) => seed(store, 'user-a', 'session-a', US), {}, 'restoring'],
      ['an expired hint', (store) => put(store, 0, { ...hintOf('user-a', 'session-a'), validatedAt: 0, expiresAt: NOW - 1 }), {}, 'restoring'],
      ['restore: false', (store) => seed(store, 'user-a', 'session-a'), { restore: false }, 'restoring'],
      ['a policy that rejects the account', (store) => seed(store, 'user-a', 'session-a'), {
        restore: (hint) => hint.actorId !== 'user-a'
      }, 'restoring'],
      ['a policy that accepts an expired hint', (store) => put(store, 0, { ...hintOf('user-a', 'session-a'), expiresAt: NOW - 1 }), {
        restore: (hint, context) => hint.authority === context.authority
      }, 'tentative'],
      ['a malformed record', (store) => put(store, 0, { ...hintOf('user-a', 'session-a'), validatedAt: 'yesterday' }), {}, 'restoring']
    ];
    for (const [name, prepare, options, expected] of cases) {
      const { store } = recordingStore();
      await prepare(store);
      const authority = fakeAuthority();
      const { session } = tab({ fetchSession: authority.fetchSession, store, ...options });
      void session.start();
      await settle();
      expect(session.getState().status, name).toBe(expected);
      session.dispose();
    }
  });

  it('keeps the hint through a transient offline answer and clears it only on an authoritative sign-out', async () => {
    const { store, stored } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store });

    void session.start();
    await settle();
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(session.getState()).toMatchObject({
      status: 'unverified',
      transient: true,
      hint: { actorId: 'user-a' },
      error: { code: 'AUTHFN_NETWORK_ERROR' }
    });
    expect((await stored())?.hint?.actorId).toBe('user-a');

    void session.refresh();
    await settle();
    expect(session.getState().status).toBe('tentative');
    authority.last().resolve(failure(false));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'unverified', transient: false, hint: { actorId: 'user-a' } });
    expect((await stored())?.revision).toBe(1);

    void session.refresh();
    await settle();
    authority.last().resolve(answer(null));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'authority' });
    expect(await stored()).toMatchObject({ revision: 2, hint: null });
    expect(statuses).not.toContain('authenticated:user-a');

    // An offline revalidation does not turn the authoritative sign-out into an unverified state.
    void session.refresh();
    await settle();
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'authority' });
  });

  it('keeps a malformed authority answer unverified, without persisting or publishing it', async () => {
    const { store, writes } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store });

    void session.start();
    await settle();
    // A success envelope whose session lacks subject, resourceIds and methods.
    authority.last().resolve({
      ok: true,
      data: { session: { id: 'session-a', type: 'session', actorType: 'user', actorId: 'user-a' } },
      requestId: 'test-request'
    } as unknown as AuthFnSessionEnvelope);
    await settle();
    expect(session.getState()).toMatchObject({
      status: 'unverified',
      transient: false,
      hint: { actorId: 'user-a' },
      error: { code: 'AUTHFN_MALFORMED_SESSION' }
    });

    void session.refresh();
    await settle();
    // The subject names another actor than the session.
    const mismatched = userSession('user-a', 'session-a');
    authority.last().resolve(answer({ ...mismatched, subject: { ...mismatched.subject, actorId: 'user-b' } }));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'unverified', error: { code: 'AUTHFN_MALFORMED_SESSION' } });

    // Authorization fields and expiry it cannot publish or record.
    const valid = userSession('user-a', 'session-a');
    for (const malformed of [
      { ...valid, scopes: 42 },
      { ...valid, methods: ['password', 'test-unknown-method'] },
      { ...valid, expiresAt: 'test-not-a-date' },
      { ...valid, expiresAt: new Date(Number.NaN) },
      { ...valid, tenantId: 7 }
    ]) {
      void session.refresh();
      await settle();
      authority.last().resolve(answer(malformed as unknown as AuthFnSession));
      await settle();
      expect(session.getState(), JSON.stringify(malformed)).toMatchObject({
        status: 'unverified',
        error: { code: 'AUTHFN_MALFORMED_SESSION' }
      });
      expect(() => session.signedIn(malformed as unknown as AuthFnSession)).toThrow(TypeError);
    }
    expect(writes.slice(1)).toEqual([]);

    // Valid sessions of older servers omit the optional fields.
    const older: Partial<AuthFnSession> = { ...valid };
    delete older.scopes;
    delete older.expiresAt;
    delete older.primaryEmail;
    void session.refresh();
    await settle();
    authority.last().resolve(answer(older as AuthFnSession));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', hint: { actorId: 'user-a' } });
  });

  it('rejects a malformed signedIn session without changing state', async () => {
    const { store, writes } = recordingStore();
    const { session } = tab({ fetchSession: fakeAuthority().fetchSession, store });
    await session.signedIn(userSession('user-a', 'session-a'));
    const before = session.getState();
    const withoutResources: Partial<AuthFnSession> = userSession('user-b', 'session-b');
    delete withoutResources.resourceIds;
    expect(() => session.signedIn(withoutResources as AuthFnSession)).toThrow(TypeError);
    expect(() => session.signedIn({ ...userSession('user-b', 'session-b'), subject: undefined } as unknown as AuthFnSession))
      .toThrow(TypeError);
    expect(session.getState()).toBe(before);
    expect(session.isCurrent(before.generation)).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it('accepts the optional fields servers send as null and rejects wrongly typed ones or an envelope without requestId', async () => {
    const valid = userSession('user-a', 'session-a');
    const accepted: unknown[] = [
      { ...valid, primaryEmail: null, subject: { ...valid.subject, email: null } },
      { ...valid, tenantId: null, regionId: null, scopes: null, expiresAt: null, metadata: null },
      { ...valid, subject: { actorId: 'user-a', actorType: 'user', tenantId: 'test-tenant', regionId: 'eu', attributes: null } }
    ];
    const rejected: unknown[] = [
      { ...valid, subject: { ...valid.subject, regionId: 7 } },
      { ...valid, subject: { ...valid.subject, tenantId: {} } },
      { ...valid, subject: { ...valid.subject, email: 5 } },
      { ...valid, subject: { ...valid.subject, attributes: 'test-not-an-object' } },
      { ...valid, primaryEmail: false }
    ];
    for (const session of accepted) {
      const { store, writes } = recordingStore();
      const { session: restorable } = tab({ fetchSession: answeringAuthority(() => answer(session as AuthFnSession)).fetchSession, store });
      await restorable.start();
      expect(restorable.getState(), JSON.stringify(session)).toMatchObject({ status: 'authenticated', hint: { actorId: 'user-a' } });
      expect(writes, JSON.stringify(session)).toHaveLength(1);
      expect(() => tab({ fetchSession: offline, store }).session.signedIn(session as AuthFnSession)).not.toThrow();
    }
    const envelopes: unknown[] = [
      ...rejected.map((session) => answer(session as AuthFnSession)),
      { ok: true, data: { session: null } },
      { ok: true, data: { session: valid } }
    ];
    for (const envelope of envelopes) {
      const { store, writes } = recordingStore();
      await seed(store, 'user-a', 'session-a');
      const { session: restorable } = tab({
        fetchSession: answeringAuthority(() => envelope as AuthFnSessionEnvelope).fetchSession,
        store
      });
      await restorable.start();
      expect(restorable.getState(), JSON.stringify(envelope)).toMatchObject({
        status: 'unverified',
        error: { code: 'AUTHFN_MALFORMED_SESSION' }
      });
      expect(writes.slice(1), JSON.stringify(envelope)).toEqual([]);
      expect(await store.read(EU)).toMatchObject({ revision: 1, hint: { actorId: 'user-a' } });
    }
    for (const session of rejected) {
      expect(() => tab({ fetchSession: offline, store: createMemorySessionHintStore() }).session
        .signedIn(session as AuthFnSession), JSON.stringify(session)).toThrow(TypeError);
    }
  });
});

describe('createRestorableSession: fenced revalidation', () => {
  it('discards a refresh that resolves after sign-out, in memory and in the store', async () => {
    const { store, stored, writes } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store });

    void session.start();
    await settle();
    const delayed = authority.last();
    await session.signedOut();
    expect(delayed.signal.aborted).toBe(true);

    delayed.resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out' });
    expect(statuses.at(-1)).toBe('signed-out:sign-out');
    expect(statuses).not.toContain('authenticated:user-a');
    expect(await stored()).toMatchObject({ revision: 2, hint: null });
    // The first write is the seed.
    expect(writes.slice(1).map((write) => write.hint?.actorId ?? null)).toEqual([null]);
  });

  it('discards a refresh of the previous account after signing in as another', async () => {
    const { store, stored } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store });

    void session.start();
    await settle();
    const delayed = authority.last();
    await session.signedOut();
    await session.signedIn(userSession('user-b', 'session-b'));

    delayed.resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
    expect(statuses).not.toContain('authenticated:user-a');
    expect(await stored()).toMatchObject({ revision: 3, hint: { actorId: 'user-b', sessionId: 'session-b' } });
  });

  it('revalidates against the new authority after a regional transition and discards the old answer', async () => {
    const { store, stored } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session } = tab({
      fetchSession: authority.fetchSession,
      store,
      // The host keeps showing the account across its own regional move.
      restore: (hint) => hint.actorId === 'user-a'
    });

    void session.start();
    await settle();
    const delayed = authority.last();
    void session.setAuthority(US);
    await settle();
    expect(delayed.signal.aborted).toBe(true);
    expect(session.getState()).toMatchObject({ status: 'tentative', authority: US });
    expect(authority.calls.map((call) => call.authority)).toEqual([EU, US]);

    delayed.resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(session.getState().status).toBe('tentative');
    expect(await stored(EU)).toMatchObject({ revision: 1, hint: { validatedAt: NOW - 60_000 } });

    authority.last().resolve(answer(userSession('user-a', 'session-a-us')));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', authority: US });
    expect(await stored(US)).toMatchObject({ revision: 1, hint: { authority: US, sessionId: 'session-a-us' } });
    // The previous authority's record is left to that authority.
    expect(await stored(EU)).toMatchObject({ revision: 1, hint: { sessionId: 'session-a' } });
  });

  it('lets the latest refresh win and aborts the one it supersedes', async () => {
    const { store } = recordingStore();
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store });

    const first = session.refresh();
    await settle();
    const second = session.refresh();
    await settle();
    expect(authority.calls[0]!.signal.aborted).toBe(true);
    authority.calls[1]!.resolve(answer(userSession('user-b', 'session-b')));
    await second;
    authority.calls[0]!.resolve(answer(null));
    await first;
    expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
  });

  it('starts a new generation when the authority ends or replaces the session, and keeps it for the same session', async () => {
    const { store } = recordingStore();
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store });
    await session.signedIn(userSession('user-a', 'session-a'));
    const signedIn = session.getState().generation;

    void session.refresh();
    await settle();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', generation: signedIn });

    void session.refresh();
    await settle();
    authority.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    const replaced = session.getState().generation;
    expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
    expect(session.isCurrent(signedIn)).toBe(false);

    void session.refresh();
    await settle();
    authority.last().resolve(answer(null));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'authority' });
    expect(session.isCurrent(replaced)).toBe(false);
  });

  it('fences a durable write still pending when the authority changes', async () => {
    const { store, stored, writes, writeGate } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store });

    void session.start();
    await settle();
    writeGate.hold();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(writeGate.pending()).toBe(1);

    void session.setAuthority(US);
    writeGate.release();
    await settle();
    // US is offline: nothing replaces the old answer, which never reached the store.
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'unverified', authority: US, transient: true });
    expect(writes.slice(1)).toEqual([]);
    expect(await stored(EU)).toMatchObject({ revision: 1, hint: { validatedAt: NOW - 60_000 } });
    expect(await stored(US)).toBeNull();
  });

  it('persists a reported sign-out after dispose, never the refresh it superseded', async () => {
    const { store, stored, writes, writeGate } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store });

    void session.start();
    await settle();
    writeGate.hold();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    const signedOut = session.signedOut();
    session.dispose();
    writeGate.release();
    await signedOut;
    await settle();
    expect(writes.slice(1).map((write) => [write.revision, write.hint])).toEqual([[2, null]]);
    expect(await stored()).toMatchObject({ revision: 2, hint: null });
  });

  it('never lets a stale refresh replace a hint another tab wrote, even without change notifications', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const a = recordingStore(shared, false);
    const b = recordingStore(shared, false);
    const authorityA = fakeAuthority();
    const authorityB = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: a.store });
    const tabB = tab({ fetchSession: authorityB.fetchSession, store: b.store });

    void tabA.session.start();
    void tabB.session.start();
    await settle();
    const delayed = authorityA.last();
    await tabB.session.signedOut();
    await tabB.session.signedIn(userSession('user-b', 'session-b'));

    delayed.resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(a.writes).toEqual([]);
    expect((await a.stored())?.hint?.actorId).toBe('user-b');
    expect(tabA.session.getState()).toMatchObject({ status: 'tentative', hint: { actorId: 'user-b' } });
    expect(tabA.statuses).not.toContain('authenticated:user-a');

    authorityA.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    expect(tabA.session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
    // A wrote only its validation of the session B stored, after B's writes.
    expect(a.writes.map((write) => [write.revision, write.hint?.actorId])).toEqual([[4, 'user-b']]);
  });

  it('keeps the authority answer in memory when the store fails, and reports the failure', async () => {
    for (const [name, failing, messages] of [
      ['read', {
        read: () => Promise.reject(new Error('test read failure')),
        compareAndSet: () => Promise.reject(new Error('test write failure'))
      }, ['test read failure', 'test read failure']],
      ['write', {
        read: async () => null,
        compareAndSet: () => Promise.reject(new Error('test write failure'))
      }, ['test write failure']]
    ] as Array<[string, AuthFnSessionHintStore, string[]]>) {
      const onError = vi.fn();
      const authority = fakeAuthority();
      const { session } = tab({ fetchSession: authority.fetchSession, store: failing, onError });

      void session.start();
      await settle();
      expect(session.getState().status, name).toBe('restoring');
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(session.getState().status, name).toBe('authenticated');
      expect(onError.mock.calls.map(([error]) => (error as Error).message), name).toEqual(messages);
    }
  });

  it('rewrites a store that was reset instead of reading it as a sign-out', async () => {
    let records = createMemorySessionHintStore();
    const resettable: AuthFnSessionHintStore = {
      read: (authority) => records.read(authority),
      compareAndSet: (write) => records.compareAndSet(write)
    };
    await seed(resettable, 'user-a', 'session-a');
    await put(resettable, 1, hintOf('user-a', 'session-a'));
    const authority = fakeAuthority();
    const onError = vi.fn();
    const { session } = tab({ fetchSession: authority.fetchSession, store: resettable, onError });

    void session.start();
    await settle();
    records = createMemorySessionHintStore();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-a' } });
    expect(await records.read(EU)).toMatchObject({ revision: 1, hint: { sessionId: 'session-a', validatedAt: NOW } });
    expect(onError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      'The session hint store went back to an earlier revision; it was reset'
    ]);
  });

  it('drops metadata the host callback returns in a shape it may not persist', async () => {
    const onError = vi.fn();
    const { store, stored } = recordingStore();
    const { session } = tab({
      fetchSession: fakeAuthority().fetchSession,
      store,
      onError,
      persist: () => ({ nested: { token: 'test-value' } } as never)
    });
    await session.signedIn(userSession('user-a', 'session-a'));
    expect((await stored())?.hint).not.toHaveProperty('metadata');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('dispose aborts the refresh in flight and ignores everything after it', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const { store, writes } = recordingStore(shared);
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store });

    void session.start();
    await settle();
    const delayed = authority.last();
    session.dispose();
    expect(delayed.signal.aborted).toBe(true);
    delayed.resolve(answer(userSession('user-a', 'session-a')));
    await put(shared, 1, null);
    await settle();

    expect(statuses.at(-1)).toBe('disposed');
    expect(session.getState().status).toBe('disposed');
    expect(writes).toEqual([]);
    expect(await session.refresh()).toMatchObject({ status: 'disposed' });
    expect(authority.calls).toHaveLength(1);
  });

  it('does not downgrade a session the host signed in before start', async () => {
    const { store, stored } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store });
    await session.signedIn(userSession('user-b', 'session-b'));
    // The sign-in replaces the record stored before it, though start() had not read it.
    expect(await stored()).toMatchObject({ revision: 2, hint: { actorId: 'user-b', sessionId: 'session-b' } });
    void session.start();
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
    expect(statuses).not.toContain('tentative:user-b');
    authority.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
  });

  it('fences host work by generation', async () => {
    const { store } = recordingStore();
    const { session } = tab({ fetchSession: fakeAuthority().fetchSession, store });
    await session.signedIn(userSession('user-a', 'session-a'));
    const { generation } = session.getState();
    expect(session.isCurrent(generation)).toBe(true);
    await session.signedOut();
    expect(session.isCurrent(generation)).toBe(false);
  });
});

describe('createRestorableSession: tabs sharing a store', () => {
  it('converges two tabs that follow the storage contract', async () => {
    const shared = createMemorySessionHintStore();
    const authorityA = fakeAuthority();
    const authorityB = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: shared });
    const tabB = tab({ fetchSession: authorityB.fetchSession, store: shared });

    await tabA.session.signedIn(userSession('user-a', 'session-a'));
    void tabB.session.start();
    await settle();
    expect(tabB.session.getState()).toMatchObject({ status: 'tentative', hint: { actorId: 'user-a' } });
    authorityB.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(tabB.session.getState().status).toBe('authenticated');
    // B's validation rewrote the same session: A keeps it without asking the authority.
    expect(authorityA.calls).toHaveLength(0);
    expect(tabA.session.getState().status).toBe('authenticated');

    await tabB.session.signedOut();
    await settle();
    expect(tabA.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    expect(authorityA.calls).toHaveLength(0);

    await tabB.session.signedIn(userSession('user-b', 'session-b'));
    await settle();
    expect(tabA.session.getState()).toMatchObject({ status: 'tentative', hint: { actorId: 'user-b' } });
    authorityA.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();

    const [stateA, stateB] = [tabA.session.getState(), tabB.session.getState()];
    expect(stateA).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
    expect(stateB).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
    expect(await shared.read(EU)).toMatchObject({ hint: { actorId: 'user-b', sessionId: 'session-b' } });
  });

  it('keeps tabs on different authorities from overwriting or signing out one another', async () => {
    const shared = createMemorySessionHintStore();
    const { writes, store } = recordingStore(shared);
    const authorityA = answeringAuthority(() => answer(userSession('user-a', 'session-a')));
    let usAnswer: AuthFnSessionEnvelope = answer(userSession('user-a', 'session-a-us'));
    const authorityB = answeringAuthority((name) => (name === US ? usAnswer : answer(userSession('user-a', 'session-a'))));
    const tabA = tab({ fetchSession: authorityA.fetchSession, store });
    const tabB = tab({ fetchSession: authorityB.fetchSession, store });

    await tabA.session.start();
    await tabB.session.start();
    await tabB.session.setAuthority(US);
    await settle();
    expect(tabB.session.getState()).toMatchObject({ status: 'authenticated', authority: US });
    expect(tabA.session.getState()).toMatchObject({ status: 'authenticated', authority: EU });
    // Both authorities answer with a session: no tab refetches because of the other.
    expect([authorityA.calls.length, authorityB.calls.length]).toEqual([1, 2]);
    const written = writes.length;
    await settle();
    expect(writes).toHaveLength(written);

    // The tab that did not move hears that its authority signed out: the moved tab keeps its session.
    authorityA.calls.length = 0;
    const signedOutA = createRestorableSession({
      authority: EU,
      store,
      now: () => NOW,
      fetchSession: async () => answer(null)
    });
    await signedOutA.refresh();
    await settle();
    expect(await shared.read(EU)).toMatchObject({ hint: null });
    expect(tabA.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    expect(tabB.session.getState()).toMatchObject({ status: 'authenticated', authority: US });
    expect(await shared.read(US)).toMatchObject({ hint: { sessionId: 'session-a-us' } });

    // A US sign-out reaches the US tab only.
    usAnswer = answer(null);
    await tabB.session.refresh();
    await settle();
    expect(tabB.session.getState()).toMatchObject({ status: 'signed-out', cause: 'authority' });
    expect(authorityA.calls).toEqual([]);
    signedOutA.dispose();
  });

  it('keeps a sign-out when a revalidation of the signed-out session lands first', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const a = recordingStore(shared);
    const authorityA = fakeAuthority();
    const authorityB = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: a.store });
    const tabB = tab({ fetchSession: authorityB.fetchSession, store: shared });

    void tabA.session.start();
    await settle();
    authorityA.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    // B reads A's validation (revision 2) before it asks the authority.
    void tabB.session.start();
    await settle();
    const staleB = authorityB.last();

    a.writeGate.hold();
    const signedOut = tabA.session.signedOut();
    await settle();
    // B's revalidation, answered before the sign-out, is stored first.
    staleB.resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect((await shared.read(EU)) as AuthFnSessionHintRecord).toMatchObject({ revision: 3, hint: { actorId: 'user-a' } });
    a.writeGate.release();
    await signedOut;
    await settle();

    expect(tabA.session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out' });
    expect(tabA.statuses.slice(tabA.statuses.indexOf('signed-out:sign-out'))).toEqual(['signed-out:sign-out']);
    expect(await shared.read(EU)).toMatchObject({ revision: 4, hint: null });
    expect(tabB.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    // A's sign-out needed no answer from the (possibly offline) authority.
    expect(authorityA.calls).toHaveLength(1);
  });

  it('keeps a sign-in as another account when a revalidation of the previous one lands first', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const a = recordingStore(shared);
    const authorityA = fakeAuthority();
    const authorityB = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: a.store });
    const tabB = tab({ fetchSession: authorityB.fetchSession, store: shared });

    void tabA.session.start();
    await settle();
    authorityA.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    // B reads A's validation (revision 2) before it asks the authority.
    void tabB.session.start();
    await settle();
    a.writeGate.hold();
    const signedIn = tabA.session.signedIn(userSession('user-b', 'session-b'));
    authorityB.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    a.writeGate.release();
    await signedIn;
    await settle();

    expect(tabA.session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
    expect(await shared.read(EU)).toMatchObject({ revision: 4, hint: { actorId: 'user-b' } });
    expect(tabB.session.getState()).toMatchObject({ status: 'tentative', hint: { actorId: 'user-b' } });
    expect(authorityA.calls).toHaveLength(1);
  });

  it('does not overwrite a newer sign-in another tab recorded; the authority decides', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const a = recordingStore(shared);
    const authorityA = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: a.store });

    void tabA.session.start();
    await settle();
    authorityA.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    a.writeGate.hold();
    const signedOut = tabA.session.signedOut();
    // Another tab signs in as user-c before A's sign-out reaches the store.
    await put(shared, 2, hintOf('user-c', 'session-c'));
    a.writeGate.release();
    await signedOut;
    await settle();

    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-c' } });
    expect(tabA.session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out' });
    expect(authorityA.calls).toHaveLength(2);
    authorityA.last().resolve(answer(userSession('user-c', 'session-c')));
    await settle();
    expect(tabA.session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-c' } });
    expect(await shared.read(EU)).toMatchObject({ revision: 4, hint: { actorId: 'user-c' } });
  });

  it('does not let a store notification read before a sign-out or sign-in undo it', async () => {
    for (const transition of ['sign-out', 'sign-in'] as const) {
      const shared = createMemorySessionHintStore();
      const a = recordingStore(shared);
      const authorityA = fakeAuthority();
      const tabA = tab({ fetchSession: authorityA.fetchSession, store: a.store });
      await tabA.session.signedIn(userSession('user-a', 'session-a'));

      a.readGate.hold();
      // Another tab revalidates user-a; A starts reading that record.
      await put(shared, 1, hintOf('user-a', 'session-a'));
      await settle();
      expect(a.readGate.pending()).toBe(1);
      const done = transition === 'sign-out'
        ? tabA.session.signedOut()
        : tabA.session.signedIn(userSession('user-b', 'session-b'));
      a.readGate.release();
      await done;
      await settle();

      expect(await shared.read(EU), transition).toMatchObject(
        transition === 'sign-out' ? { revision: 3, hint: null } : { revision: 3, hint: { actorId: 'user-b' } }
      );
      expect(label(tabA.session.getState()), transition)
        .toBe(transition === 'sign-out' ? 'signed-out:sign-out' : 'authenticated:user-b');
      expect(authorityA.calls, transition).toHaveLength(0);
    }
  });

  it('revalidates a malformed record another writer stored instead of signing out', async () => {
    const shared = createMemorySessionHintStore();
    const authority = fakeAuthority();
    const tabA = tab({ fetchSession: authority.fetchSession, store: shared });
    await tabA.session.signedIn(userSession('user-a', 'session-a'));

    await put(shared, 1, { ...hintOf('user-a', 'session-a'), validatedAt: 'corrupt' });
    await settle();
    expect(tabA.session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-a' } });
    expect(tabA.statuses).not.toContain('signed-out:storage');
    expect(authority.calls).toHaveLength(1);
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-a', validatedAt: NOW } });

    // An explicit sign-out is still adopted.
    await put(shared, 3, null);
    await settle();
    expect(tabA.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
  });
});

describe('createRestorableSession: revision baselines', () => {
  it('compares a refresh started before start() with the record read before it asked, without notifications', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const a = recordingStore(shared, false);
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: a.store });

    void session.refresh();
    await settle();
    const stale = authority.last();
    // Another tab records a sign-out while the answer for the old session is held.
    expect(await put(shared, 1, null)).toBe(true);
    stale.resolve(answer(userSession('user-a', 'session-a')));
    await settle();

    expect(a.writes).toEqual([]);
    expect(await a.stored()).toEqual({ revision: 2, hint: null });
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    expect(statuses).not.toContain('authenticated:user-a');
  });

  it('discards a refresh in flight when it adopts a sign-out while already signed out', async () => {
    const shared = createMemorySessionHintStore();
    await put(shared, 0, null);
    const a = recordingStore(shared);
    const authorityA = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: a.store });
    const tabB = tab({ fetchSession: fakeAuthority().fetchSession, store: shared });
    void tabB.session.start();
    void tabA.session.start();
    await settle();
    authorityA.last().resolve(answer(null));
    await settle();
    expect(tabA.session.getState()).toMatchObject({ status: 'signed-out' });

    void tabA.session.refresh();
    await settle();
    const stale = authorityA.last();
    // A reads only the final record of B's sign-in and sign-out.
    a.readGate.hold();
    await tabB.session.signedIn(userSession('user-b', 'session-b'));
    await tabB.session.signedOut();
    a.readGate.release();
    await settle();
    expect(stale.signal.aborted).toBe(true);
    stale.resolve(answer(userSession('user-b', 'session-b')));
    await settle();

    expect(await a.stored()).toMatchObject({ revision: 4, hint: null });
    // A wrote only its own sign-out answer (revision 2), never the stale user-b answer.
    expect(a.writes.map((write) => write.revision)).toEqual([2]);
    expect(tabA.session.getState()).toMatchObject({ status: 'signed-out' });
    expect(tabA.statuses).not.toContain('authenticated:user-b');
  });

  it('keeps another tab\'s newer validation of the held session over an older sign-out answer', async () => {
    for (const follow of [true, false]) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      const a = recordingStore(shared, follow);
      const authorityA = fakeAuthority();
      const authorityB = fakeAuthority();
      const tabA = tab({ fetchSession: authorityA.fetchSession, store: a.store });
      void tabA.session.start();
      await settle();
      authorityA.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();

      void tabA.session.refresh();
      await settle();
      const older = authorityA.last();
      const tabB = tab({ fetchSession: authorityB.fetchSession, store: shared });
      void tabB.session.start();
      await settle();
      authorityB.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(await a.stored(), `follow ${follow}`).toMatchObject({ revision: 3, hint: { sessionId: 'session-a' } });

      older.resolve(answer(null));
      await settle();
      expect(await a.stored(), `follow ${follow}`).toMatchObject({ revision: 3, hint: { sessionId: 'session-a' } });
      expect(tabA.session.getState(), `follow ${follow}`).toMatchObject({ status: 'authenticated' });
      expect(tabB.session.getState(), `follow ${follow}`).toMatchObject({ status: 'authenticated' });
      // A learns of B's validation from its refused write, and asks the authority again.
      expect(authorityA.calls, `follow ${follow}`).toHaveLength(3);
      authorityA.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(tabA.session.getState(), `follow ${follow}`).toMatchObject({ status: 'authenticated' });
      expect(tabA.statuses, `follow ${follow}`).not.toContain('signed-out:authority');
    }
  });

  it('applies a stored sign-out at startup and keeps it through a failed revalidation', async () => {
    const { store } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    await put(store, 1, null);
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store });

    void session.start();
    await settle();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    expect(statuses).toEqual(['idle', 'restoring', 'signed-out:storage']);
  });

  it('prefers the new authority\'s approved hint over the one carried from the previous authority', async () => {
    const { store } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    await seed(store, 'user-b', 'session-b', US);
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store, restore: () => true });
    void session.start();
    await settle();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();

    void session.setAuthority(US);
    expect(session.getState()).toMatchObject({ status: 'tentative', authority: US, hint: { actorId: 'user-a' } });
    await settle();
    expect(session.getState()).toMatchObject({ status: 'tentative', authority: US, hint: { actorId: 'user-b' } });
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'unverified', authority: US, hint: { actorId: 'user-b' } });
  });

  it('settles two tabs whose authority answers differ, after a bounded number of requests', async () => {
    const shared = createMemorySessionHintStore();
    // Answers at once, in microtasks only; the cap keeps a regression from starving the event loop.
    const perTab = (actorId: string) => {
      const calls: string[] = [];
      const fetchSession: AuthFnRestorableSessionOptions['fetchSession'] = ({ authority }) => {
        calls.push(authority);
        return calls.length > 50 ? new Promise(() => undefined) : Promise.resolve(answer(userSession(actorId, `session-${actorId}`)));
      };
      return { calls, fetchSession };
    };
    const alice = perTab('user-a');
    const bob = perTab('user-b');
    const tabA = tab({ fetchSession: alice.fetchSession, store: shared });
    const tabB = tab({ fetchSession: bob.fetchSession, store: shared });

    await tabA.session.start();
    await tabB.session.start();
    await settle();
    const counts = [alice.calls.length, bob.calls.length];
    await settle();

    expect([alice.calls.length, bob.calls.length]).toEqual(counts);
    expect(counts[0]! + counts[1]!).toBeLessThanOrEqual(4);
    expect(tabA.session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-a' } });
    expect(tabB.session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
    tabA.session.dispose();
    tabB.session.dispose();
  });
});

describe('createRestorableSession: host transitions over a revalidation', () => {
  it('persists an offline sign-out over a revalidation of a stored session the policy never showed', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const a = recordingStore(shared);
    const authorityA = fakeAuthority();
    const authorityB = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: a.store, restore: false });
    const tabB = tab({ fetchSession: authorityB.fetchSession, store: shared });
    void tabA.session.start();
    void tabB.session.start();
    await settle();
    authorityA.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(tabA.session.getState()).toMatchObject({ status: 'unverified', hint: null });

    a.writeGate.hold();
    const signedOut = tabA.session.signedOut();
    await settle();
    authorityB.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(await shared.read(EU)).toMatchObject({ revision: 2, hint: { actorId: 'user-a' } });
    a.writeGate.release();
    await signedOut;
    await settle();

    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: null });
    expect(authorityA.calls).toHaveLength(1);
    expect(tabB.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
  });

  it('writes a sign-out reported before any read over the first record read after it, fail closed', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const a = recordingStore(shared);
    const authorityA = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: a.store });
    const tabB = tab({ fetchSession: fakeAuthority().fetchSession, store: shared });
    void tabB.session.start();
    await settle();

    a.readGate.hold();
    const signedOut = tabA.session.signedOut();
    await tabB.session.signedIn(userSession('user-b', 'session-b'));
    a.readGate.release();
    await signedOut;
    await settle();

    // Tab A read no record before its report, so B's sign-in has no known
    // order to it: the sign-out replaces the first record A reads.
    expect(a.writes).toEqual([expect.objectContaining({ revision: 3, hint: null })]);
    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: null });
    expect(tabA.session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out' });
    expect(tabB.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    expect(authorityA.calls).toEqual([]);
  });
});

/** Holds the acknowledgement of a write the inner store already committed. */
function ackHeldStore(inner: AuthFnSessionHintStore) {
  const ackGate = gate();
  const store: AuthFnSessionHintStore = {
    read: (authority) => inner.read(authority),
    async compareAndSet(write) {
      const replaced = await inner.compareAndSet(write);
      await ackGate.pass();
      return replaced;
    },
    ...(inner.subscribe ? { subscribe: inner.subscribe.bind(inner) } : {})
  };
  return { store, ackGate };
}

const offline: AuthFnRestorableSessionOptions['fetchSession'] = () => Promise.reject(new TypeError('Failed to fetch'));

type Finish = 'signedOut' | 'signedIn' | 'signedOut+dispose';
/** How the host finishes, and the actor it leaves stored (`null`: a sign-out). */
const finishes: Array<[Finish, string | null]> = [
  ['signedOut', null],
  ['signedIn', 'user-c'],
  ['signedOut+dispose', null]
];

function finish(session: ReturnType<typeof createRestorableSession>, how: Finish): Promise<unknown> {
  if (how === 'signedIn') {
    return session.signedIn(userSession('user-c', 'session-c'));
  }
  const done = session.signedOut();
  if (how === 'signedOut+dispose') {
    session.dispose();
  }
  return done;
}

describe('createRestorableSession: host transitions over this tab\'s own writes', () => {
  it('persists a transition over its own refresh write that committed before the store acknowledged it', async () => {
    for (const [how, actor] of finishes) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      const { store, ackGate } = ackHeldStore(shared);
      const authority = fakeAuthority();
      const tabA = tab({ fetchSession: authority.fetchSession, store });
      const tabB = tab({ fetchSession: offline, store: shared });
      void tabA.session.start();
      void tabB.session.start();
      await settle();

      ackGate.hold();
      authority.last().resolve(answer(userSession('user-b', 'session-b')));
      await settle();
      expect(await shared.read(EU), how).toMatchObject({ revision: 2, hint: { actorId: 'user-b' } });
      const transition = finish(tabA.session, how);
      ackGate.release();
      await transition;
      await settle();

      expect(await shared.read(EU), how).toMatchObject({ revision: 3, hint: actor === null ? null : { actorId: actor } });
      expect(tabA.statuses, how).not.toContain('authenticated:user-b');
      expect(label(tabB.session.getState()), how).toBe(actor === null ? 'signed-out:storage' : `unverified`);
      expect(tabB.session.getState(), how).not.toMatchObject({ hint: { actorId: 'user-b' } });
      tabA.session.dispose();
      tabB.session.dispose();
    }
  });

  it('persists a transition over its own earlier transition write still awaiting acknowledgement', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const { store, ackGate } = ackHeldStore(shared);
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store });
    void session.start();
    await settle();
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();

    ackGate.hold();
    const out = session.signedOut();
    await settle();
    expect(await shared.read(EU)).toMatchObject({ revision: 2, hint: null });
    const inC = session.signedIn(userSession('user-c', 'session-c'));
    ackGate.release();
    await Promise.all([out, inC]);
    await settle();
    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-c' } });
    expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-c' } });
  });

  it('rolls back an IndexedDB refresh write superseded before its transaction commits', async () => {
    const originalPut = FakeIDBObjectStore.prototype.put;
    let onPut: (() => void) | null = null;
    FakeIDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      const request = originalPut.apply(this, args);
      const hook = onPut;
      onPut = null;
      if (hook) {
        request.addEventListener('success', hook);
      }
      return request;
    } as typeof originalPut;
    try {
      for (const [how, actor] of finishes) {
        const indexedDB = new IDBFactory();
        const storeA = createIndexedDbSessionHintStore({ indexedDB });
        const storeB = createIndexedDbSessionHintStore({ indexedDB });
        await seed(storeA, 'user-a', 'session-a');
        const authority = fakeAuthority();
        const tabA = tab({ fetchSession: authority.fetchSession, store: storeA });
        const tabB = tab({ fetchSession: offline, store: storeB });
        void tabA.session.start();
        void tabB.session.start();
        await vi.waitFor(() => expect(authority.calls).toHaveLength(1));
        await vi.waitFor(() => expect(tabB.session.getState().status).toBe('unverified'));

        let transition: Promise<unknown> | undefined;
        // The host reports the transition from the success event of the refresh's put.
        onPut = () => {
          transition = finish(tabA.session, how);
        };
        authority.last().resolve(answer(userSession('user-b', 'session-b')));
        await vi.waitFor(() => expect(transition).toBeDefined());
        await transition;
        await vi.waitFor(async () => expect(await storeB.read(EU), how)
          .toMatchObject({ revision: 2, hint: actor === null ? null : { actorId: actor } }));
        await vi.waitFor(() => expect(label(tabB.session.getState()), how)
          .toBe(actor === null ? 'signed-out:storage' : 'unverified'));
        expect(tabA.statuses, how).not.toContain('authenticated:user-b');
        expect(tabB.statuses.join(), how).not.toMatch(/user-b/);
        tabA.session.dispose();
        tabB.session.dispose();
      }
    } finally {
      FakeIDBObjectStore.prototype.put = originalPut;
    }
  });
});

/** A store without notifications whose first `failReads` reads and `failWrites` writes throw. */
function flakyStore(inner: AuthFnSessionHintStore, failReads: number, failWrites: number): AuthFnSessionHintStore {
  return {
    async read(authority) {
      if (failReads > 0) {
        failReads -= 1;
        throw new Error('test read failure');
      }
      return inner.read(authority);
    },
    async compareAndSet(write) {
      if (failWrites > 0) {
        failWrites -= 1;
        throw new Error('test write failure');
      }
      return inner.compareAndSet(write);
    }
  };
}

describe('createRestorableSession: publication fence', () => {
  const peers: Array<[string, AuthFnSessionHint | null, string]> = [
    ['a peer sign-out', null, 'signed-out:storage'],
    ['a peer account C', hintOf('user-c', 'session-c'), 'tentative:user-c']
  ];

  it('keeps a newer record over an answer contradicting another tab\'s record', async () => {
    for (const [name, peer, expected] of peers) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      const authority = fakeAuthority();
      const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: recordingStore(shared, false).store });
      void session.start();
      await settle();
      // Another tab stores B, so A's answer loses its write and A revalidates B.
      await put(shared, 1, hintOf('user-b', 'session-b'));
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(session.getState(), name).toMatchObject({ status: 'tentative', hint: { actorId: 'user-b' } });

      const contradicting = authority.last();
      await put(shared, 2, peer);
      contradicting.resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(label(session.getState()), name).toBe(expected);
      expect(statuses, name).not.toContain('authenticated:user-a');
      expect(await shared.read(EU), name).toEqual({ revision: 3, hint: peer });
    }
  });

  it('asks again over a record that a failed baseline read missed', async () => {
    for (const [name, peer] of peers) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      const authority = fakeAuthority();
      const onError = vi.fn();
      const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: flakyStore(shared, 1, 0), onError });
      void session.refresh();
      await settle();
      await put(shared, 1, peer);
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(statuses, name).not.toContain('authenticated:user-a');
      expect(authority.calls, name).toHaveLength(2);
      expect(await shared.read(EU), name).toEqual({ revision: 2, hint: peer });

      // The second request was sent after the record was read: it is compared with it.
      const actor = peer ? 'user-c' : 'user-a';
      authority.last().resolve(answer(userSession(actor, `session-${actor.slice(-1)}`)));
      await settle();
      expect(session.getState(), name).toMatchObject({ status: 'authenticated', session: { actorId: actor } });
      expect(await shared.read(EU), name).toMatchObject({ revision: 3, hint: { actorId: actor } });
      expect(onError, name).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps a newer record when its compare-and-set throws', async () => {
    for (const [name, peer, expected] of peers) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      const authority = fakeAuthority();
      const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: flakyStore(shared, 0, 1), onError: () => undefined });
      void session.refresh();
      await settle();
      await put(shared, 1, peer);
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(label(session.getState()), name).toBe(expected);
      expect(statuses, name).not.toContain('authenticated:user-a');
      expect(await shared.read(EU), name).toEqual({ revision: 2, hint: peer });
    }
  });
});

describe('createRestorableSession: reentrant host hooks', () => {
  it('does not publish over a transition or dispose reported from persist or restore', async () => {
    for (const hook of ['persist', 'restore'] as const) {
      for (const action of ['signedOut', 'dispose'] as const) {
        const shared = createMemorySessionHintStore();
        await seed(shared, 'user-a', 'session-a');
        const authority = answeringAuthority(() => answer(userSession('user-a', 'session-a')));
        let armed = true;
        let target: ReturnType<typeof createRestorableSession> | null = null;
        const react = () => {
          if (armed && target) {
            armed = false;
            if (action === 'signedOut') {
              void target.signedOut();
            } else {
              target.dispose();
            }
          }
        };
        const { session, statuses } = tab({
          fetchSession: authority.fetchSession,
          store: shared,
          ...(hook === 'persist'
            ? { persist: () => { react(); return undefined; } }
            : { restore: () => { react(); return true; } })
        });
        target = session;
        const name = `${hook} ${action}`;
        await session.start();
        await settle();
        expect(label(session.getState()), name).toBe(action === 'signedOut' ? 'signed-out:sign-out' : 'disposed');
        expect(statuses.slice(statuses.indexOf(action === 'signedOut' ? 'signed-out:sign-out' : 'disposed') + 1), name).toEqual([]);
        expect(await shared.read(EU), name).toMatchObject(action === 'signedOut'
          ? { revision: 2, hint: null }
          : { revision: 1, hint: hintOf('user-a', 'session-a') });
      }
    }
  });

  it('does not show a sign-in over a sign-out or dispose reported from its persist hook', async () => {
    for (const action of ['signedOut', 'dispose'] as const) {
      const shared = createMemorySessionHintStore();
      let target: ReturnType<typeof createRestorableSession> | null = null;
      const { session } = tab({
        fetchSession: fakeAuthority().fetchSession,
        store: shared,
        persist: () => {
          if (action === 'signedOut') {
            void target?.signedOut();
          } else {
            target?.dispose();
          }
          return undefined;
        }
      });
      target = session;
      await session.signedIn(userSession('user-a', 'session-a'));
      await settle();
      expect(label(session.getState()), action).toBe(action === 'signedOut' ? 'signed-out:sign-out' : 'disposed');
      // A reported sign-in is still persisted after dispose; the later sign-out replaces it.
      expect(await shared.read(EU), action).toMatchObject(action === 'signedOut'
        ? { revision: 1, hint: null }
        : { revision: 1, hint: { actorId: 'user-a' } });
    }
  });
});

describe('createRestorableSession: host transitions over another writer\'s record', () => {
  it('keeps a peer sign-out stored at the revision of its own refused write, and shows it until the authority answers', async () => {
    for (const online of [true, false]) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      const { store, writeGate } = recordingStore(shared);
      const authority = fakeAuthority();
      const { session, statuses } = tab({ fetchSession: authority.fetchSession, store });
      void session.start();
      await settle();

      writeGate.hold();
      authority.last().resolve(answer(null));
      await settle();
      expect(writeGate.pending()).toBe(1);
      const inC = session.signedIn(userSession('user-c', 'session-c'));
      // Another tab signs out at the revision this tab's held write attempts.
      expect(await put(shared, 1, null)).toBe(true);
      writeGate.release();
      await inC;
      await settle();

      expect(await shared.read(EU)).toEqual({ revision: 2, hint: null });
      expect(authority.calls).toHaveLength(2);
      // The peer sign-out won over the unpersisted sign-in: it fails closed until the authority answers.
      expect(label(session.getState())).toBe('signed-out:storage');
      if (online) {
        authority.last().resolve(answer(userSession('user-c', 'session-c')));
        await settle();
        expect(label(session.getState())).toBe('authenticated:user-c');
        expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-c' } });
      } else {
        authority.last().reject(new TypeError('Failed to fetch'));
        await settle();
        expect(label(session.getState())).toBe('signed-out:storage');
        expect(statuses).not.toContain('unverified');
        expect(await shared.read(EU)).toEqual({ revision: 2, hint: null });
      }
      session.dispose();
    }
  });

  it('keeps another writer\'s record naming the session of its own refused write', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const { store, writeGate } = recordingStore(shared);
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store });
    void session.start();
    await settle();

    writeGate.hold();
    authority.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    const out = session.signedOut();
    expect(await put(shared, 1, hintOf('user-b', 'session-b'))).toBe(true);
    writeGate.release();
    await out;
    await settle();

    expect(await shared.read(EU)).toEqual({ revision: 2, hint: hintOf('user-b', 'session-b') });
    expect(authority.calls).toHaveLength(2);
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out' });
  });
});

describe('createRestorableSession: host callbacks reporting a transition', () => {
  async function started() {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: shared });
    void session.start();
    await settle();
    return { shared, authority, session, statuses };
  }
  const onAbort = (signal: AbortSignal, react: () => void) =>
    signal.addEventListener('abort', react, { once: true });

  it('lets a sign-out reported from an abort listener win over the sign-in that aborted the refresh', async () => {
    const { shared, authority, session, statuses } = await started();
    onAbort(authority.last().signal, () => void session.signedOut());
    await session.signedIn(userSession('user-c', 'session-c'));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out' });
    expect(statuses).not.toContain('authenticated:user-c');
    expect(await shared.read(EU)).toMatchObject({ hint: null });
  });

  it('lets a sign-in reported from an abort listener win over the sign-out that aborted the refresh', async () => {
    const { shared, authority, session } = await started();
    onAbort(authority.last().signal, () => void session.signedIn(userSession('user-c', 'session-c')));
    await session.signedOut();
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-c' } });
    expect(await shared.read(EU)).toMatchObject({ hint: { actorId: 'user-c' } });
  });

  it('persists nothing for a sign-in under an authority an abort listener switched to', async () => {
    const { shared, authority, session } = await started();
    onAbort(authority.last().signal, () => void session.setAuthority(US));
    await session.signedIn(userSession('user-c', 'session-c'));
    await settle();
    expect(session.getState()).toMatchObject({ authority: US });
    expect(session.getState().status).not.toBe('authenticated');
    expect(await shared.read(US)).toBeNull();
  });

  it('dispatches no refresh for a restore that a state listener superseded', async () => {
    // Nothing stored, so the sign-out itself has no record to let the authority decide.
    const shared = createMemorySessionHintStore();
    const authority = fakeAuthority();
    const session = createRestorableSession({ authority: EU, now: () => NOW, fetchSession: authority.fetchSession, store: shared });
    let armed = true;
    session.subscribe((state) => {
      if (armed && state.status === 'restoring') {
        armed = false;
        void session.signedOut();
      }
    });
    await session.start();
    await settle();
    expect(authority.calls).toHaveLength(0);
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out' });
    expect(await shared.read(EU)).toMatchObject({ revision: 1, hint: null });

    const moved = await started();
    moved.authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    let armedMove = true;
    moved.session.subscribe((state) => {
      if (armedMove && state.authority === US) {
        armedMove = false;
        void moved.session.signedOut();
      }
    });
    await moved.session.setAuthority(US);
    await settle();
    expect(moved.authority.calls).toHaveLength(1);
    expect(moved.session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out', authority: US });
  });

  it('releases a store subscription whose subscribe disposed the session', async () => {
    const unsubscribe = vi.fn();
    let target: ReturnType<typeof createRestorableSession> | null = null;
    const shared = createMemorySessionHintStore();
    const store: AuthFnSessionHintStore = {
      read: (scope) => shared.read(scope),
      compareAndSet: (write) => shared.compareAndSet(write),
      subscribe: () => {
        target?.dispose();
        return unsubscribe;
      }
    };
    const authority = fakeAuthority();
    target = createRestorableSession({ authority: EU, fetchSession: authority.fetchSession, store });
    await target.start();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(target.getState().status).toBe('disposed');
    expect(authority.calls).toHaveLength(0);
  });
});

describe('createRestorableSession: operations reported from store subscription and abort callbacks', () => {
  /** A memory store whose `subscribe` runs `onSubscribe` synchronously, once. */
  function subscribingStore(onSubscribe: () => void) {
    const shared = createMemorySessionHintStore();
    let armed = true;
    const store: AuthFnSessionHintStore = {
      read: (scope) => shared.read(scope),
      compareAndSet: (write) => shared.compareAndSet(write),
      subscribe: (listener) => {
        const unsubscribe = shared.subscribe!(listener);
        if (armed) {
          armed = false;
          onSubscribe();
        }
        return unsubscribe;
      }
    };
    return { shared, store };
  }

  it('lets a sign-out reported from subscribe win over the first sign-in, and the converse', async () => {
    let target: ReturnType<typeof createRestorableSession> | null = null;
    const signOut = subscribingStore(() => void target!.signedOut());
    const authority = fakeAuthority();
    target = createRestorableSession({ authority: EU, now: () => NOW, fetchSession: authority.fetchSession, store: signOut.store });
    await target.signedIn(userSession('user-a', 'session-a'));
    await settle();
    expect(target.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out' });
    expect(await signOut.shared.read(EU)).toMatchObject({ revision: 1, hint: null });

    const signIn = subscribingStore(() => void target!.signedIn(userSession('user-c', 'session-c')));
    target = createRestorableSession({ authority: EU, now: () => NOW, fetchSession: authority.fetchSession, store: signIn.store });
    await target.signedOut();
    await settle();
    expect(target.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-c' } });
    expect(await signIn.shared.read(EU)).toMatchObject({ revision: 1, hint: { actorId: 'user-c' } });
    expect(authority.calls).toHaveLength(0);
  });

  it('keeps the destination refresh of an authority change reported from subscribe during refresh()', async () => {
    let target: ReturnType<typeof createRestorableSession> | null = null;
    const { shared, store } = subscribingStore(() => void target!.setAuthority(US));
    await seed(shared, 'user-b', 'session-b', US);
    const authority = answeringAuthority((scope) => answer(scope === US ? userSession('user-b', 'session-b') : null));
    target = createRestorableSession({ authority: EU, now: () => NOW, fetchSession: authority.fetchSession, store });
    const result = await target.refresh();
    expect(authority.calls).toEqual([US]);
    expect(result).toMatchObject({ status: 'authenticated', authority: US, session: { actorId: 'user-b' } });
    await settle();
    expect(target.getState()).toMatchObject({ status: 'authenticated', authority: US });
    expect(await shared.read(EU)).toBeNull();
  });

  it('lets only a refresh reported from an abort listener publish, and a later transition abort it', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: shared });
    void session.start();
    await settle();
    const first = authority.last();
    first.signal.addEventListener('abort', () => void session.refresh(), { once: true });
    const outer = session.refresh();
    await settle();
    // The outer refresh yielded to the nested one before asking: only one request is live.
    expect(authority.calls).toHaveLength(2);
    const nested = authority.last();
    expect(nested.signal.aborted).toBe(false);
    first.resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    expect(statuses).not.toContain('authenticated:user-b');

    nested.resolve(answer(userSession('user-a', 'session-a')));
    expect(await outer).toMatchObject({ status: 'authenticated', session: { actorId: 'user-a' } });

    void session.refresh();
    await settle();
    const later = authority.last();
    await session.signedOut();
    expect(later.signal.aborted).toBe(true);
    later.resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out' });
  });
});

describe('createRestorableSession: records read before asking', () => {
  it('shows a sign-out a refresh read before asking and keeps it through an offline answer', async () => {
    for (const online of [false, true]) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      const authority = fakeAuthority();
      const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: recordingStore(shared, false).store });
      void session.start();
      await settle();
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(session.getState().status).toBe('authenticated');

      // Another tab signs out; this store sends no notification.
      const validated = (await shared.read(EU))!.revision;
      await put(shared, validated, null);
      void session.refresh();
      await settle();
      expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
      if (online) {
        authority.last().resolve(answer(userSession('user-a', 'session-a')));
        await settle();
        expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-a' } });
        expect(await shared.read(EU)).toMatchObject({ revision: validated + 2, hint: { actorId: 'user-a' } });
      } else {
        authority.last().reject(new TypeError('Failed to fetch'));
        await settle();
        expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
        expect(statuses.filter((status) => status === 'authenticated:user-a')).toHaveLength(1);
        expect(await shared.read(EU)).toEqual({ revision: validated + 1, hint: null });
      }
    }
  });

  it('keeps showing a host sign-in whose write failed over a record a later refresh reads', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    let failWrites = 0;
    const store: AuthFnSessionHintStore = {
      read: (scope) => shared.read(scope),
      async compareAndSet(write) {
        if (failWrites > 0) {
          failWrites -= 1;
          throw new Error('test write failure');
        }
        return shared.compareAndSet(write);
      }
    };
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store, onError: () => undefined });
    void session.start();
    await settle();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    failWrites = 1;
    await session.signedIn(userSession('user-c', 'session-c'));
    // Another tab's record, in no known order to the sign-in this tab could not write.
    await put(shared, (await shared.read(EU))!.revision, hintOf('user-b', 'session-b'));
    void session.refresh();
    await settle();
    expect(label(session.getState())).toBe('authenticated:user-c');
    authority.last().resolve(answer(userSession('user-c', 'session-c')));
    await settle();
    expect(statuses).not.toContain('tentative:user-b');
    expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-c' } });
    expect(await shared.read(EU)).toMatchObject({ hint: { actorId: 'user-c' } });
  });

  it('keeps a recovered sign-out when the read before asking again fails too and the authority is offline', async () => {
    for (const move of [false, true]) {
      const shared = createMemorySessionHintStore();
      // Planned outcomes of the next reads: `false` fails one.
      let plan: boolean[] = [];
      const store: AuthFnSessionHintStore = {
        async read(scope) {
          if (plan.shift() === false) {
            throw new Error('test read failure');
          }
          return shared.read(scope);
        },
        compareAndSet: (write) => shared.compareAndSet(write)
      };
      await seed(shared, 'user-a', 'session-a');
      await seed(shared, 'user-b', 'session-b', US);
      await put(shared, 1, null, move ? US : EU);
      const authority = fakeAuthority();
      const { session } = tab({ fetchSession: authority.fetchSession, store, restore: () => true, onError: () => undefined });
      if (move) {
        await put(shared, 1, null);
        await put(shared, 2, hintOf('user-a', 'session-a'));
        void session.start();
        await settle();
        authority.last().resolve(answer(userSession('user-a', 'session-a')));
        await settle();
        expect(session.getState().status).toBe('authenticated');
        // The first read fails; the recovery read finds the sign-out; the read before asking again fails.
        plan = [false, true, false];
        void session.setAuthority(US);
      } else {
        plan = [false, true, false];
        void session.start();
      }
      await settle();
      const answered = authority.last();
      answered.resolve(answer(userSession(move ? 'user-b' : 'user-a', move ? 'session-b' : 'session-a')));
      await settle();
      expect(session.getState(), `move=${move}`).toMatchObject({ status: 'signed-out', cause: 'storage' });
      authority.last().reject(new TypeError('Failed to fetch'));
      await settle();
      expect(session.getState(), `move=${move}`).toMatchObject({ status: 'signed-out', cause: 'storage', authority: move ? US : EU });
    }
  });
});

describe('createRestorableSession: restoring a new authority', () => {
  it('starts a new generation when the destination record replaces the carried hint', async () => {
    for (const destination of [hintOf('user-b', 'session-b', US), null]) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      await seed(shared, 'user-b', 'session-b', US);
      if (destination === null) {
        await put(shared, 1, null, US);
      }
      const authority = fakeAuthority();
      const { session } = tab({ fetchSession: authority.fetchSession, store: shared, restore: () => true });
      void session.start();
      await settle();
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();

      void session.setAuthority(US);
      const carried = session.getState();
      expect(carried).toMatchObject({ status: 'tentative', authority: US, hint: { actorId: 'user-a' } });
      await settle();
      expect(session.isCurrent(carried.generation)).toBe(false);
      expect(label(session.getState())).toBe(destination ? 'tentative:user-b' : 'signed-out:storage');
      // The destination revalidation still completes.
      authority.last().resolve(answer(destination ? userSession('user-b', 'session-b') : null));
      await settle();
      expect(label(session.getState())).toBe(destination ? 'authenticated:user-b' : 'signed-out:authority');
    }
  });

  it('applies the record a failed first read missed as restored before asking again', async () => {
    const shared = createMemorySessionHintStore();
    let failReads = 0;
    const store: AuthFnSessionHintStore = {
      async read(scope) {
        if (failReads > 0) {
          failReads -= 1;
          throw new Error('test read failure');
        }
        return shared.read(scope);
      },
      compareAndSet: (write) => shared.compareAndSet(write)
    };
    await seed(shared, 'user-a', 'session-a');
    await put(shared, 1, null);
    const startAuthority = fakeAuthority();
    failReads = 1;
    const started = tab({ fetchSession: startAuthority.fetchSession, store, onError: () => undefined });
    void started.session.start();
    await settle();
    startAuthority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(startAuthority.calls).toHaveLength(2);
    expect(started.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    startAuthority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(started.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });

    await seed(shared, 'user-b', 'session-b', US);
    const moveAuthority = fakeAuthority();
    const moved = tab({ fetchSession: moveAuthority.fetchSession, store, restore: () => true, onError: () => undefined });
    await put(shared, 2, hintOf('user-a', 'session-a'));
    void moved.session.start();
    await settle();
    moveAuthority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    failReads = 1;
    void moved.session.setAuthority(US);
    await settle();
    moveAuthority.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    expect(moveAuthority.calls).toHaveLength(3);
    expect(moved.session.getState()).toMatchObject({ status: 'tentative', hint: { actorId: 'user-b' } });
    moveAuthority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(moved.session.getState()).toMatchObject({ status: 'unverified', authority: US, hint: { actorId: 'user-b' } });
  });

  it('never shows another tab\'s hint of the held session that the restore policy rejects', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const shown: Array<AuthFnSessionHint | null> = [];
    const { session } = tab({
      fetchSession: authority.fetchSession,
      store: shared,
      restore: (hint) => hint.metadata?.trusted !== false
    });
    session.subscribe((state) => shown.push('hint' in state ? state.hint : null));
    void session.start();
    await settle();
    expect(session.getState()).toMatchObject({ status: 'tentative', hint: { actorId: 'user-a' } });

    await put(shared, 1, { ...hintOf('user-a', 'session-a'), metadata: { trusted: false } });
    await settle();
    for (const call of authority.calls) {
      call.reject(new TypeError('Failed to fetch'));
    }
    await settle();
    expect(shown.some((hint) => hint?.metadata?.trusted === false)).toBe(false);
    expect(session.getState()).toMatchObject({ status: 'unverified', hint: null });
  });
});

describe('createIndexedDbSessionHintStore', () => {
  it('compares revisions per authority in one transaction and announces writes to the other tabs', async () => {
    const indexedDB = new IDBFactory();
    const storeA = createIndexedDbSessionHintStore({ indexedDB });
    const storeB = createIndexedDbSessionHintStore({ indexedDB });
    const authorityA = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: storeA });
    const tabB = tab({ fetchSession: fakeAuthority().fetchSession, store: storeB });

    expect(await put(storeA, 1, null)).toBe(false);
    await tabA.session.signedIn(userSession('user-a', 'session-a'));
    expect(await storeB.read(EU)).toMatchObject({ revision: 1, hint: { actorId: 'user-a' } });
    expect(await storeB.read(US)).toBeNull();
    expect(await put(storeB, 0, null)).toBe(false);
    // A refused fence leaves the record as it is.
    expect(await storeB.compareAndSet({
      authority: EU,
      expectedRevision: 1,
      record: { revision: 2, hint: null },
      isCurrent: () => false
    })).toBe(false);
    expect(await storeB.read(EU)).toMatchObject({ revision: 1 });

    await tabB.session.signedIn(userSession('user-a', 'session-a'));
    await tabB.session.signedOut();
    await vi.waitFor(() => expect(tabA.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' }));
    expect(authorityA.calls).toHaveLength(0);
    tabA.session.dispose();
    tabB.session.dispose();
  });

  it('tells sessions sharing one store instance about each other\'s writes', async () => {
    const indexedDB = new IDBFactory();
    const shared = createIndexedDbSessionHintStore({ indexedDB });
    const tabA = tab({ fetchSession: fakeAuthority().fetchSession, store: shared });
    const tabB = tab({ fetchSession: fakeAuthority().fetchSession, store: shared });

    await tabA.session.signedIn(userSession('user-a', 'session-a'));
    await tabB.session.signedIn(userSession('user-a', 'session-a'));
    await tabA.session.signedOut();
    await vi.waitFor(() => expect(tabB.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' }));
    tabA.session.dispose();
    tabB.session.dispose();
  });

  it('fails clearly when another store already uses its database', async () => {
    const indexedDB = new IDBFactory();
    const onError = vi.fn();
    const handoffFirst = indexedDB.open('shared-app-db', 1);
    await new Promise<void>((resolve) => {
      handoffFirst.onupgradeneeded = () => handoffFirst.result.createObjectStore('records');
      handoffFirst.onsuccess = () => {
        handoffFirst.result.close();
        resolve();
      };
    });
    const store = createIndexedDbSessionHintStore({ indexedDB, databaseName: 'shared-app-db', broadcastChannel: null });
    await expect(store.read(EU)).rejects.toThrow(/has no "session-hints" object store/);
    const { session } = tab({ fetchSession: async () => answer(null), store, onError });
    await session.refresh();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'authority' });
    expect(String(onError.mock.calls[0]?.[0])).toMatch(/own databaseName/);
  });
});

describe('createRestorableSession with the AuthFn client and server', () => {
  it('revalidates through getSession, which aborts when superseded', async () => {
    const auth = createTestServer({
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      plugins: [authFnPasswordPlugin()]
    } satisfies AuthFnRuntimeConfig);
    const cookies = new Map<string, string>();
    const signals: Array<AbortSignal | undefined> = [];
    const client = createAuthFnClient({
      baseUrl: EU,
      cookieAccessor: () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      fetch: async (input, init) => {
        signals.push(init?.signal ?? undefined);
        init?.signal?.throwIfAborted();
        const headers = new Headers(init?.headers);
        headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
        const response = await auth.router.handle(new Request(String(input), { method: init?.method, headers, body: init?.body }));
        for (const cookie of response.headers.getSetCookie()) {
          const [pair] = cookie.split(';');
          const [name, value] = [pair!.slice(0, pair!.indexOf('=')), pair!.slice(pair!.indexOf('=') + 1)];
          if (value === '') {
            cookies.delete(name);
          } else {
            cookies.set(name, value);
          }
        }
        return response;
      }
    });
    const { store, stored } = recordingStore();
    const session = createRestorableSession({
      authority: EU,
      store,
      fetchSession: ({ signal }) => client.getSession({ signal })
    });

    const signUp = await client.signUpWithPassword({ email: 'ada@example.com', password: 'test-restorable-password' });
    if (!signUp.ok || !signUp.data.session) {
      throw new Error('sign-up failed');
    }
    await session.signedIn(signUp.data.session);
    expect(await session.refresh()).toMatchObject({ status: 'authenticated', session: { id: signUp.data.session.id } });
    expect(signals.at(-1)).toBeInstanceOf(AbortSignal);

    expect((await client.signOut()).ok).toBe(true);
    expect(await session.refresh()).toMatchObject({ status: 'signed-out', cause: 'authority' });
    expect((await stored())?.hint).toBeNull();

    const aborted = new AbortController();
    aborted.abort();
    expect(await client.getSession({ signal: aborted.signal })).toMatchObject({
      ok: false,
      error: { code: 'AUTHFN_NETWORK_ERROR', retryable: true }
    });
  });

  it('settles getSession as a retryable network error when aborted while the body is read', async () => {
    const headersArrived: string[] = [];
    const fetchWithPendingBody: typeof fetch = async (input, init) => {
      headersArrived.push(String(input));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
        }
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const direct = createAuthFnClient({ baseUrl: EU, fetch: fetchWithPendingBody });
    const regional = createAuthFnRegionalClient({
      defaultRegionId: 'eu',
      resolveBaseUrl: () => EU,
      storage: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      clientOptions: { fetch: fetchWithPendingBody }
    });
    for (const client of [direct, regional]) {
      const controller = new AbortController();
      const pending = client.getSession({ signal: controller.signal });
      await vi.waitFor(() => expect(headersArrived.length).toBeGreaterThan(0));
      headersArrived.length = 0;
      controller.abort();
      await expect(pending).resolves.toMatchObject({
        ok: false,
        error: { code: 'AUTHFN_NETWORK_ERROR', retryable: true }
      });
    }
  });

  it('settles an aborted getSession without waiting for the bearer token or sending the request', async () => {
    const sent: string[] = [];
    const recordFetch: typeof fetch = async (input) => {
      sent.push(String(input));
      return new Response('{}');
    };
    const pendingToken = () => new Promise<string>(() => undefined);
    const direct = createAuthFnClient({ baseUrl: EU, fetch: recordFetch, bearerToken: pendingToken });
    const regional = createAuthFnRegionalClient({
      defaultRegionId: 'eu',
      resolveBaseUrl: () => EU,
      storage: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      clientOptions: { fetch: recordFetch, bearerToken: pendingToken }
    });
    for (const client of [direct, regional]) {
      for (const early of [false, true]) {
        const controller = new AbortController();
        if (early) {
          controller.abort();
        }
        const pending = client.getSession({ signal: controller.signal });
        await settle();
        controller.abort();
        await expect(pending).resolves.toMatchObject({
          ok: false,
          error: { code: 'AUTHFN_NETWORK_ERROR', retryable: true }
        });
      }
    }
    expect(sent).toEqual([]);
  });

  it('settles an aborted getSession at the abort when fetch ignores the signal, and drops a late success', async () => {
    const regionalOver = (fetchImpl: typeof fetch) => createAuthFnRegionalClient({
      defaultRegionId: 'eu',
      resolveBaseUrl: () => EU,
      storage: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      clientOptions: { fetch: fetchImpl }
    });
    const success = () => new Response(JSON.stringify({ ok: true, data: { session: null }, requestId: 'test-late' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
    for (const lateness of ['never', 'late'] as const) {
      const answers: Array<(response: Response) => void> = [];
      const deafFetch: typeof fetch = () => new Promise<Response>((resolve) => {
        answers.push(resolve);
      });
      for (const client of [createAuthFnClient({ baseUrl: EU, fetch: deafFetch }), regionalOver(deafFetch)]) {
        const controller = new AbortController();
        const pending = client.getSession({ signal: controller.signal });
        await vi.waitFor(() => expect(answers).toHaveLength(1));
        controller.abort();
        await expect(pending).resolves.toMatchObject({
          ok: false,
          error: { code: 'AUTHFN_NETWORK_ERROR', retryable: true }
        });
        if (lateness === 'late') {
          const late = success();
          answers[0]!(late);
          await settle();
          await expect(pending).resolves.toMatchObject({ ok: false });
        }
        answers.length = 0;
      }
    }
  });

  it('settles an aborted getSession at the abort when the body reader ignores the signal', async () => {
    const headersArrived: string[] = [];
    const deafBody: typeof fetch = async (input) => {
      headersArrived.push(String(input));
      return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };
    const direct = createAuthFnClient({ baseUrl: EU, fetch: deafBody });
    const regional = createAuthFnRegionalClient({
      defaultRegionId: 'eu',
      resolveBaseUrl: () => EU,
      storage: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      clientOptions: { fetch: deafBody }
    });
    for (const client of [direct, regional]) {
      const controller = new AbortController();
      const pending = client.getSession({ signal: controller.signal });
      await vi.waitFor(() => expect(headersArrived.length).toBeGreaterThan(0));
      headersArrived.length = 0;
      await settle();
      controller.abort();
      await expect(pending).resolves.toMatchObject({
        ok: false,
        error: { code: 'AUTHFN_NETWORK_ERROR', retryable: true }
      });
    }
  });
  it('never dispatches a getSession aborted after its credential resolved, even with a fetch that ignores the signal', async () => {
    /** Requests dispatched although their signal had already aborted, with their credential. */
    const sentAborted: Array<string | null> = [];
    let dispatched = 0;
    const deafFetch: typeof fetch = async (_input, init) => {
      dispatched += 1;
      if (init?.signal?.aborted) {
        sentAborted.push(new Headers(init.headers).get('authorization'));
      }
      return new Response(JSON.stringify({ ok: true, data: { session: null }, requestId: 'test-sent' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };
    let controller = new AbortController();
    let depth = 0;
    // The credential resolves, and an abort is queued `depth` microtasks
    // behind it: one of the depths lands after the wait for the credential
    // settled and before the request goes out.
    const bearerToken = () => {
      const aborting = controller;
      let queued = Promise.resolve();
      for (let hop = 0; hop < depth; hop += 1) {
        queued = queued.then(() => undefined);
      }
      void queued.then(() => aborting.abort());
      return 'test-bearer-token';
    };
    const regional = createAuthFnRegionalClient({
      defaultRegionId: 'eu',
      resolveBaseUrl: () => EU,
      storage: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      clientOptions: { fetch: deafFetch, bearerToken }
    });
    for (const client of [createAuthFnClient({ baseUrl: EU, fetch: deafFetch, bearerToken }), regional]) {
      for (depth = 0; depth < 6; depth += 1) {
        controller = new AbortController();
        const pending = client.getSession({ signal: controller.signal });
        await expect(pending).resolves.toMatchObject({
          ok: false,
          error: { code: 'AUTHFN_NETWORK_ERROR', retryable: true }
        });
        expect(controller.signal.aborted).toBe(true);
        expect(sentAborted).toEqual([]);
      }
    }
    // The deeper aborts land after the request went out, which settles at the abort too.
    expect(dispatched).toBeGreaterThan(0);
  });

  it('settles a getSession its metric hook aborted on a redirect as a retryable network error, and releases the body', async () => {
    const released: string[] = [];
    const redirecting: typeof fetch = async (input) => new Response(new ReadableStream<Uint8Array>({
      cancel() {
        released.push(String(input));
      }
    }), { status: 302, headers: { location: `${EU}/elsewhere` } });
    let controller = new AbortController();
    const onRequestMetric = () => controller.abort();
    const regional = createAuthFnRegionalClient({
      defaultRegionId: 'eu',
      resolveBaseUrl: () => EU,
      storage: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      clientOptions: { fetch: redirecting, onRequestMetric }
    });
    for (const client of [createAuthFnClient({ baseUrl: EU, fetch: redirecting, onRequestMetric }), regional]) {
      controller = new AbortController();
      released.length = 0;
      await expect(client.getSession({ signal: controller.signal })).resolves.toMatchObject({
        ok: false,
        error: { code: 'AUTHFN_NETWORK_ERROR', retryable: true }
      });
      await settle();
      expect(released).toHaveLength(1);
    }
  });
});

describe('createRestorableSession: abort callbacks of an authority change or dispose', () => {
  async function started() {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    await seed(shared, 'user-b', 'session-b', US);
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: shared });
    void session.start();
    await settle();
    return { shared, authority, session, statuses };
  }

  it('returns the destination refresh an abort listener started during setAuthority instead of superseding it', async () => {
    const { authority, session } = await started();
    let nested: Promise<AuthFnRestorableSessionState> | null = null;
    authority.last().signal.addEventListener('abort', () => {
      nested = session.refresh();
    }, { once: true });
    const moved = session.setAuthority(US);
    expect(nested).not.toBeNull();
    await settle();
    const destination = authority.calls.filter((call) => call.authority === US);
    expect(destination).toHaveLength(1);
    expect(destination[0]!.signal.aborted).toBe(false);
    destination[0]!.resolve(answer(userSession('user-b', 'session-b')));
    // Both resolve with the state the destination refresh published.
    const result = await moved;
    expect(result).toMatchObject({ status: 'authenticated', authority: US, session: { actorId: 'user-b' } });
    expect(await nested!).toBe(result);
  });

  it('refuses a sign-in an abort listener reports while the session is disposed', async () => {
    const { shared, authority, session, statuses } = await started();
    authority.last().signal.addEventListener('abort', () => {
      void session.signedIn(userSession('user-late', 'session-late'));
    }, { once: true });
    session.dispose();
    await settle();
    expect(statuses).not.toContain('authenticated:user-late');
    expect(session.getState().status).toBe('disposed');
    expect(await shared.read(EU)).toMatchObject({ revision: 1, hint: { actorId: 'user-a' } });
  });
});

describe('createRestorableSession: notifications over a host transition that could not be written', () => {
  it('keeps the transition shown over a notified peer revalidation until the authority answers', async () => {
    for (const how of ['signedOut', 'signedIn'] as const) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      let failWrites = 0;
      const store: AuthFnSessionHintStore = {
        read: (scope) => shared.read(scope),
        async compareAndSet(write) {
          if (failWrites > 0) {
            failWrites -= 1;
            throw new Error('test write failure');
          }
          return shared.compareAndSet(write);
        },
        subscribe: (listener) => shared.subscribe!(listener)
      };
      const authority = fakeAuthority();
      const { session, statuses } = tab({ fetchSession: authority.fetchSession, store, onError: () => undefined });
      void session.start();
      await settle();
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      failWrites = 1;
      await (how === 'signedOut' ? session.signedOut() : session.signedIn(userSession('user-c', 'session-c')));
      const shownLabel = how === 'signedOut' ? 'signed-out:sign-out' : 'authenticated:user-c';
      expect(label(session.getState()), how).toBe(shownLabel);
      const fetches = authority.calls.length;

      // Another tab's revalidation of the replaced session, notified to this tab.
      const revision = (await shared.read(EU) as AuthFnSessionHintRecord).revision;
      await put(shared, revision, { ...hintOf('user-a', 'session-a'), validatedAt: NOW });
      await settle();
      expect(label(session.getState()), how).toBe(shownLabel);
      expect(statuses.slice(statuses.lastIndexOf(shownLabel)), how).not.toContain('tentative:user-a');
      expect(authority.calls, how).toHaveLength(fetches + 1);

      authority.last().resolve(answer(how === 'signedOut' ? null : userSession('user-c', 'session-c')));
      await settle();
      expect(label(session.getState()), how).toBe(how === 'signedOut' ? 'signed-out:authority' : 'authenticated:user-c');
      expect(await shared.read(EU), how)
        .toMatchObject({ revision: revision + 2, hint: how === 'signedOut' ? null : { actorId: 'user-c' } });
      session.dispose();
    }
  });
});

describe('createRestorableSession: a record a second failed read missed', () => {
  /** A store without notifications whose reads fail as `plan` says, in order. */
  function plannedStore(inner: AuthFnSessionHintStore, plan: boolean[]): AuthFnSessionHintStore {
    return {
      async read(scope) {
        if (plan.shift() === true) {
          throw new Error('test read failure');
        }
        return inner.read(scope);
      },
      compareAndSet: (write) => inner.compareAndSet(write)
    };
  }

  it('applies the record recovered after asking again, at start and on an authority change', async () => {
    const atStart = createMemorySessionHintStore();
    await seed(atStart, 'user-b', 'session-b');
    const startAuthority = fakeAuthority();
    const started = tab({
      fetchSession: startAuthority.fetchSession,
      store: plannedStore(atStart, [true, false, true, false]),
      onError: () => undefined
    });
    void started.session.start();
    await settle();
    startAuthority.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    expect(started.session.getState()).toMatchObject({ status: 'tentative', hint: { actorId: 'user-b' } });
    // Another tab replaces B by C between this tab's failed read and the next one.
    await put(atStart, 1, hintOf('user-c', 'session-c'));
    startAuthority.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    expect(startAuthority.calls).toHaveLength(2);
    expect(started.session.getState()).toMatchObject({ status: 'unverified', hint: { actorId: 'user-c' } });
    expect(await atStart.read(EU)).toMatchObject({ revision: 2, hint: { actorId: 'user-c' } });

    const onMove = createMemorySessionHintStore();
    await seed(onMove, 'user-b', 'session-b', US);
    const plan: boolean[] = [];
    const moveAuthority = fakeAuthority();
    const moved = tab({ fetchSession: moveAuthority.fetchSession, store: plannedStore(onMove, plan), onError: () => undefined });
    await moved.session.signedIn(userSession('user-a', 'session-a'));
    plan.push(true, false, true, false);
    void moved.session.setAuthority(US);
    await settle();
    moveAuthority.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    await put(onMove, 1, null, US);
    moveAuthority.last().resolve(answer(userSession('user-b', 'session-b')));
    await settle();
    expect(moveAuthority.calls).toHaveLength(2);
    expect(moved.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage', authority: US });
    expect(await onMove.read(US)).toMatchObject({ revision: 2, hint: null });
  });
});

describe('createRestorableSession: the restore policy in an authenticated tab', () => {
  it('keeps the hint it validated over another tab\'s same-session hint the policy rejects', async () => {
    for (const via of ['notification', 'baseline read'] as const) {
      const shared = createMemorySessionHintStore();
      const store: AuthFnSessionHintStore = via === 'notification'
        ? shared
        : { read: (scope) => shared.read(scope), compareAndSet: (write) => shared.compareAndSet(write) };
      await seed(shared, 'user-a', 'session-a');
      const authority = fakeAuthority();
      const shown: Array<AuthFnSessionHint | null> = [];
      const { session } = tab({
        fetchSession: authority.fetchSession,
        store,
        restore: (hint) => hint.metadata?.trusted !== false
      });
      void session.start();
      await settle();
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(session.getState(), via).toMatchObject({ status: 'authenticated' });
      session.subscribe((state) => shown.push('hint' in state ? state.hint : null));

      await put(shared, 2, { ...hintOf('user-a', 'session-a'), metadata: { trusted: false } });
      await settle();
      void session.refresh();
      await settle();
      authority.last().reject(new TypeError('Failed to fetch'));
      await settle();
      expect(shown.some((hint) => hint?.metadata?.trusted === false), via).toBe(false);
      expect(session.getState(), via).toMatchObject({ status: 'unverified', hint: { actorId: 'user-a' } });
      expect((session.getState() as { hint: AuthFnSessionHint }).hint.metadata, via).toBeUndefined();
      session.dispose();
    }
  });
});

describe('createRestorableSession: a store that was reset', () => {
  /** A memory store without notifications that can be emptied, as a cleared browser store is. */
  function resettableStore() {
    const records = new Map<string, unknown>();
    const store: AuthFnSessionHintStore = {
      read: async (scope) => (records.has(scope) ? JSON.parse(JSON.stringify(records.get(scope))) : null),
      async compareAndSet(write) {
        const stored = records.get(write.authority) ?? null;
        const revision = (stored as { revision?: number } | null)?.revision ?? 0;
        if (revision !== write.expectedRevision || write.isCurrent(stored) !== true) {
          return false;
        }
        records.set(write.authority, JSON.parse(JSON.stringify(write.record)));
        return true;
      }
    };
    return { store, reset: () => records.clear() };
  }

  async function deleteIndexedDbRecord(indexedDB: IDBFactory, authority: string): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('authfn-session');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('session-hints', 'readwrite');
      transaction.objectStore('session-hints').delete(['session-hint', authority]);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    db.close();
  }

  it('never lets a delayed refresh replace another record stored at a reused revision', async () => {
    const memory = resettableStore();
    const indexedDB = new IDBFactory();
    const cases: Array<[string, AuthFnSessionHintStore, () => Promise<void>]> = [
      ['memory', memory.store, async () => memory.reset()],
      ['indexeddb', createIndexedDbSessionHintStore({ indexedDB, broadcastChannel: null }), () => deleteIndexedDbRecord(indexedDB, EU)]
    ];
    for (const [name, store, reset] of cases) {
      await seed(store, 'user-a', 'session-a');
      const authority = fakeAuthority();
      const { session, statuses } = tab({ fetchSession: authority.fetchSession, store, onError: () => undefined });
      void session.start();
      await settle();
      expect(authority.calls, name).toHaveLength(1);
      await reset();
      // Another tab signs out into the emptied store: its record reuses revision 1.
      expect(await put(store, 0, null), name).toBe(true);
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(await store.read(EU), name).toMatchObject({ revision: 1, hint: null });
      expect(session.getState(), name).toMatchObject({ status: 'signed-out', cause: 'storage' });
      expect(statuses, name).not.toContain('authenticated:user-a');
      session.dispose();
    }
  });

  it('tells apart two writes at a reused revision that differ only in when or what was written', async () => {
    // The same tab signs out twice around a reset: both tombstones carry its writer at revision 1.
    const tombstones = resettableStore();
    const peerAuthority = answeringAuthority(() => answer(null));
    const peer = tab({ fetchSession: peerAuthority.fetchSession, store: tombstones.store, onError: () => undefined });
    await peer.session.signedOut();
    expect(await tombstones.store.read(EU)).toMatchObject({ revision: 1, hint: null });
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: tombstones.store, onError: () => undefined });
    void session.start();
    await settle();
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    tombstones.reset();
    await peer.session.signedOut();
    const second = await tombstones.store.read(EU);
    expect(second).toMatchObject({ revision: 1, hint: null });
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(await tombstones.store.read(EU)).toEqual(second);
    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' });
    expect(statuses).not.toContain('authenticated:user-a');
    session.dispose();
    peer.session.dispose();

    // Another writer stores the same session with other metadata at the same revision and validation time.
    const hints = resettableStore();
    expect(await put(hints.store, 0, { ...hintOf('user-a', 'session-a'), metadata: { device: 'first' } })).toBe(true);
    const sameAuthority = fakeAuthority();
    const same = tab({ fetchSession: sameAuthority.fetchSession, store: hints.store, onError: () => undefined });
    void same.session.start();
    await settle();
    hints.reset();
    expect(await put(hints.store, 0, { ...hintOf('user-a', 'session-a'), metadata: { device: 'second' } })).toBe(true);
    sameAuthority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(await hints.store.read(EU)).toMatchObject({ revision: 1, hint: { metadata: { device: 'second' } } });
    expect(same.session.getState()).toMatchObject({ status: 'authenticated', hint: { metadata: { device: 'second' } } });
    same.session.dispose();
  });
});

describe('createRestorableSession: refused writes over a host transition that could not be written', () => {
  it('overwrites a revalidation of the replaced session stored during the refresh, and never shows it', async () => {
    for (const how of ['signedOut', 'signedIn'] as const) {
      for (const online of [true, false]) {
        const name = `${how} ${online ? 'online' : 'offline'}`;
        const shared = createMemorySessionHintStore();
        await seed(shared, 'user-a', 'session-a');
        let failWrites = 0;
        const store: AuthFnSessionHintStore = {
          read: (scope) => shared.read(scope),
          async compareAndSet(write) {
            if (failWrites > 0) {
              failWrites -= 1;
              throw new Error('test write failure');
            }
            return shared.compareAndSet(write);
          },
          subscribe: (listener) => shared.subscribe!(listener)
        };
        const authority = fakeAuthority();
        const { session, statuses } = tab({ fetchSession: authority.fetchSession, store, onError: () => undefined });
        void session.start();
        await settle();
        authority.last().resolve(answer(userSession('user-a', 'session-a')));
        await settle();
        failWrites = 1;
        await (how === 'signedOut' ? session.signedOut() : session.signedIn(userSession('user-c', 'session-c')));
        const shownLabel = how === 'signedOut' ? 'signed-out:sign-out' : 'authenticated:user-c';
        expect(label(session.getState()), name).toBe(shownLabel);
        const fetches = authority.calls.length;

        void session.refresh();
        await settle();
        expect(authority.calls, name).toHaveLength(fetches + 1);
        // Another tab's revalidation of the replaced session lands after this refresh read its baseline.
        await put(shared, 2, { ...hintOf('user-a', 'session-a'), validatedAt: NOW });
        await settle();
        if (online) {
          authority.last().resolve(answer(how === 'signedOut' ? null : userSession('user-c', 'session-c')));
        } else {
          authority.last().reject(new TypeError('Failed to fetch'));
        }
        await settle();
        expect(statuses.slice(statuses.lastIndexOf(shownLabel)), name).not.toContain('tentative:user-a');
        expect(authority.calls, name).toHaveLength(fetches + 1);
        if (online) {
          expect(label(session.getState()), name)
            .toBe(how === 'signedOut' ? 'signed-out:authority' : 'authenticated:user-c');
          expect(await shared.read(EU), name)
            .toMatchObject({ revision: 4, hint: how === 'signedOut' ? null : { actorId: 'user-c' } });
        } else if (how === 'signedOut') {
          expect(label(session.getState()), name).toBe('signed-out:sign-out');
        } else {
          expect(session.getState(), name).toMatchObject({ status: 'unverified', hint: { actorId: 'user-c' } });
        }
        session.dispose();
      }
    }
  });

  it('keeps the transition shown over another account stored during the refresh and asks the authority once more', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    let failWrites = 0;
    const store: AuthFnSessionHintStore = {
      read: (scope) => shared.read(scope),
      async compareAndSet(write) {
        if (failWrites > 0) {
          failWrites -= 1;
          throw new Error('test write failure');
        }
        return shared.compareAndSet(write);
      }
    };
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store, onError: () => undefined });
    void session.start();
    await settle();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    failWrites = 1;
    await session.signedIn(userSession('user-c', 'session-c'));
    const fetches = authority.calls.length;
    const refreshed = session.refresh();
    await settle();
    await put(shared, 2, hintOf('user-b', 'session-b'));
    authority.last().resolve(answer(userSession('user-c', 'session-c')));
    await settle();
    expect(authority.calls).toHaveLength(fetches + 2);
    expect(label(session.getState())).toBe('authenticated:user-c');
    authority.last().resolve(answer(userSession('user-c', 'session-c')));
    expect(label(await refreshed)).toBe('authenticated:user-c');
    expect(statuses.slice(statuses.lastIndexOf('authenticated:user-c'))).not.toContain('tentative:user-b');
    expect(await shared.read(EU)).toMatchObject({ revision: 4, hint: { actorId: 'user-c' } });
    session.dispose();
  });
});

describe('createRestorableSession: unverified answers over a record changed without notification', () => {
  it('shows a sign-out or replacement stored during an offline or malformed revalidation, never the old hint', async () => {
    const malformed = { ok: true, data: { session: null } } as unknown as AuthFnSessionEnvelope;
    for (const kind of ['memory', 'indexeddb'] as const) {
      for (const peer of ['sign-out', 'user-b'] as const) {
        for (const failure of ['offline', 'malformed'] as const) {
          const name = `${kind} ${peer} ${failure}`;
          const inner = kind === 'memory'
            ? createMemorySessionHintStore()
            : createIndexedDbSessionHintStore({ indexedDB: new IDBFactory(), broadcastChannel: null });
          const store: AuthFnSessionHintStore = {
            read: (scope) => inner.read(scope),
            compareAndSet: (write) => inner.compareAndSet(write)
          };
          await seed(inner, 'user-a', 'session-a');
          const authority = fakeAuthority();
          const { session } = tab({ fetchSession: authority.fetchSession, store, onError: () => undefined });
          const unverifiedHints: Array<string | null> = [];
          session.subscribe((state) => {
            if (state.status === 'unverified') {
              unverifiedHints.push(state.hint?.actorId ?? null);
            }
          });
          void session.start();
          await settle();
          expect(session.getState(), name).toMatchObject({ status: 'tentative', hint: { actorId: 'user-a' } });
          await put(inner, 1, peer === 'sign-out' ? null : hintOf('user-b', 'session-b'));
          const fail = () => {
            if (failure === 'offline') {
              authority.last().reject(new TypeError('Failed to fetch'));
            } else {
              authority.last().resolve(malformed);
            }
          };
          fail();
          await settle();
          if (peer === 'sign-out') {
            expect(session.getState(), name).toMatchObject({ status: 'signed-out', cause: 'storage' });
            expect(authority.calls, name).toHaveLength(1);
          } else {
            // Restored from the record and revalidated once.
            expect(authority.calls, name).toHaveLength(2);
            expect(session.getState(), name).toMatchObject({ status: 'tentative', hint: { actorId: 'user-b' } });
            fail();
            await settle();
            expect(session.getState(), name).toMatchObject({ status: 'unverified', hint: { actorId: 'user-b' } });
          }
          expect(unverifiedHints, name).not.toContain('user-a');
          session.dispose();
        }
      }
    }
  });

  it('drops the replaced hint when the restore policy rejects the replacement, and keeps it when the store fails', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session } = tab({
      fetchSession: authority.fetchSession,
      store: { read: (scope) => shared.read(scope), compareAndSet: (write) => shared.compareAndSet(write) },
      restore: (hint) => hint.actorId !== 'user-b'
    });
    void session.start();
    await settle();
    await put(shared, 1, hintOf('user-b', 'session-b'));
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'unverified', hint: null, transient: true });
    session.dispose();

    const failingAuthority = fakeAuthority();
    const failing = tab({
      fetchSession: failingAuthority.fetchSession,
      store: {
        read: () => Promise.reject(new Error('test read failure')),
        compareAndSet: () => Promise.reject(new Error('test write failure'))
      },
      onError: () => undefined
    });
    await failing.session.signedIn(userSession('user-a', 'session-a'));
    void failing.session.refresh();
    await settle();
    failingAuthority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(failing.session.getState()).toMatchObject({ status: 'unverified', hint: { actorId: 'user-a' }, transient: true });
    failing.session.dispose();
  });
});

describe('createRestorableSession: work that began before an unwritten host transition', () => {
  it('never settles the transition with the acknowledgement of a refresh write sent before it', async () => {
    for (const how of ['signedOut', 'signedIn'] as const) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      const ackGate = gate();
      let failWrites = 0;
      const store: AuthFnSessionHintStore = {
        read: (scope) => shared.read(scope),
        async compareAndSet(write) {
          if (failWrites > 0) {
            failWrites -= 1;
            throw new Error('test write failure');
          }
          const replaced = await shared.compareAndSet(write);
          await ackGate.pass();
          return replaced;
        },
        subscribe: (listener) => shared.subscribe!(listener)
      };
      const authority = fakeAuthority();
      const { session, statuses } = tab({ fetchSession: authority.fetchSession, store, onError: () => undefined });
      void session.start();
      await settle();
      // The refresh answer for A is written, but its acknowledgement is held past the host transition.
      ackGate.hold();
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(ackGate.pending(), how).toBe(1);
      failWrites = 1;
      const transition = how === 'signedOut' ? session.signedOut() : session.signedIn(userSession('user-c', 'session-c'));
      const shownLabel = how === 'signedOut' ? 'signed-out:sign-out' : 'authenticated:user-c';
      ackGate.release();
      await transition;
      await settle();
      expect(label(session.getState()), how).toBe(shownLabel);
      const fetches = authority.calls.length;

      // Another tab's revalidation of the replaced session, notified to this tab.
      const revision = (await shared.read(EU) as AuthFnSessionHintRecord).revision;
      await put(shared, revision, { ...hintOf('user-a', 'session-a'), validatedAt: NOW });
      await settle();
      expect(label(session.getState()), how).toBe(shownLabel);
      expect(statuses.slice(statuses.lastIndexOf(shownLabel)), how).not.toContain('tentative:user-a');
      expect(authority.calls, how).toHaveLength(fetches + 1);

      authority.last().resolve(answer(how === 'signedOut' ? null : userSession('user-c', 'session-c')));
      await settle();
      expect(label(session.getState()), how).toBe(how === 'signedOut' ? 'signed-out:authority' : 'authenticated:user-c');
      expect(await shared.read(EU), how)
        .toMatchObject({ revision: revision + 2, hint: how === 'signedOut' ? null : { actorId: 'user-c' } });
      session.dispose();
    }
  });

  it('never restores the stored session over an unwritten host sign-in at the first start', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({
      fetchSession: authority.fetchSession,
      // Unavailable while the host reports the sign-in: it is neither read nor written.
      store: flakyStore(shared, 1, 0),
      onError: () => undefined
    });
    await session.signedIn(userSession('user-c', 'session-c'));
    expect(label(session.getState())).toBe('authenticated:user-c');

    void session.refresh();
    await settle();
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'unverified', hint: { actorId: 'user-c' } });

    const started = session.start();
    await settle();
    expect(session.getState()).toMatchObject({ status: 'tentative', hint: { actorId: 'user-c' } });
    authority.last().resolve(answer(userSession('user-c', 'session-c')));
    expect(label(await started)).toBe('authenticated:user-c');
    expect(statuses).not.toContain('tentative:user-a');
    expect(statuses).not.toContain('unverified:user-a');
    expect(await shared.read(EU)).toMatchObject({ revision: 2, hint: { actorId: 'user-c' } });
    session.dispose();
  });
});

describe('createRestorableSession: an unverified answer over a session this tab contradicted', () => {
  it('keeps the hint its authority validated when the contradicted session is stored again during the fetch', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session } = tab({
      fetchSession: authority.fetchSession,
      store: { read: (scope) => shared.read(scope), compareAndSet: (write) => shared.compareAndSet(write) }
    });
    void session.start();
    await settle();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(label(session.getState())).toBe('authenticated:user-a');

    // Another tab stores B; this tab's authority answers C for it, contradicting B.
    await put(shared, 2, hintOf('user-b', 'session-b'));
    void session.refresh();
    await settle();
    authority.last().resolve(answer(userSession('user-c', 'session-c')));
    await settle();
    expect(label(session.getState())).toBe('authenticated:user-c');
    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-b' } });

    // The other tab revalidates B while this tab's next revalidation is offline.
    const fetches = authority.calls.length;
    void session.refresh();
    await settle();
    await put(shared, 3, { ...hintOf('user-b', 'session-b'), validatedAt: NOW + 1 });
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'unverified', hint: { actorId: 'user-c' }, transient: true });
    expect(authority.calls).toHaveLength(fetches + 1);
    session.dispose();
  });
});

describe('createRestorableSession: an unwritten host transition belongs to its authority', () => {
  it('is not settled by the acknowledgement of another authority\'s write dispatched after it', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    await seed(shared, 'user-a', 'session-a-us', US);
    let failUsReads = false;
    const { store, readGate } = recordingStore({
      read: async (scope) => {
        if (failUsReads && scope === US) {
          throw new Error('test read failure');
        }
        return shared.read(scope);
      },
      compareAndSet: (write) => shared.compareAndSet(write),
      subscribe: (listener) => shared.subscribe!(listener)
    });
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store, onError: () => undefined });
    void session.start();
    await settle();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();

    // The EU sign-out's write waits in the queue behind a held read.
    readGate.hold();
    void session.refresh();
    await settle();
    void session.signedOut();
    failUsReads = true;
    void session.setAuthority(US);
    // The US sign-in can be neither read against nor written: it is unsettled.
    void session.signedIn(userSession('user-c', 'session-c'));
    readGate.release();
    await settle();
    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: null });
    expect(label(session.getState())).toBe('authenticated:user-c');
    failUsReads = false;
    const fetches = authority.calls.length;
    const from = statuses.length;

    // Another tab revalidates the US session this tab had before, notified to this tab.
    await put(shared, 1, hintOf('user-a', 'session-a-us', US), US);
    await settle();
    expect(label(session.getState())).toBe('authenticated:user-c');
    expect(statuses.slice(from)).not.toContain('tentative:user-a');
    expect(authority.calls).toHaveLength(fetches + 1);
    expect(authority.last().authority).toBe(US);

    authority.last().resolve(answer(userSession('user-c', 'session-c')));
    await settle();
    expect(label(session.getState())).toBe('authenticated:user-c');
    expect(await shared.read(US)).toMatchObject({ revision: 3, hint: { actorId: 'user-c' } });
    session.dispose();
  });

  it('stays unsettled through a move to another authority and back, still showing what the host reported', async () => {
    for (const how of ['signedIn', 'signedOut'] as const) {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      // The other authority's hint is one the restore policy approves.
      await seed(shared, 'user-u', 'session-u', US);
      let failWrites = 0;
      const store: AuthFnSessionHintStore = {
        read: (scope) => shared.read(scope),
        async compareAndSet(write) {
          if (failWrites > 0) {
            failWrites -= 1;
            throw new Error('test write failure');
          }
          return shared.compareAndSet(write);
        },
        subscribe: shared.subscribe!.bind(shared)
      };
      const authority = fakeAuthority();
      const { session, statuses } = tab({
        fetchSession: authority.fetchSession,
        store,
        restore: () => true,
        onError: () => undefined
      });
      void session.start();
      await settle();
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(label(session.getState()), how).toBe('authenticated:user-a');

      failWrites = 1;
      await (how === 'signedIn' ? session.signedIn(userSession('user-b', 'session-b')) : session.signedOut());
      expect(label(session.getState()), how).toBe(how === 'signedIn' ? 'authenticated:user-b' : 'signed-out:sign-out');

      void session.setAuthority(US);
      await settle();
      expect(label(session.getState()), how).toBe('tentative:user-u');
      authority.last().reject(new TypeError('Failed to fetch'));
      await settle();
      const from = statuses.length;
      void session.setAuthority(EU);
      // Shown at once, before the restore reads the store: never the carried hint.
      const reported = how === 'signedIn' ? 'tentative:user-b' : 'signed-out:sign-out';
      expect(label(session.getState()), how).toBe(reported);
      await settle();
      authority.last().reject(new TypeError('Failed to fetch'));
      await settle();
      const offline = how === 'signedIn'
        ? { status: 'unverified', authority: EU, hint: { actorId: 'user-b' }, transient: true }
        : { status: 'signed-out', authority: EU, cause: 'sign-out' };
      expect(session.getState(), how).toMatchObject(offline);

      // A second offline refresh and another tab's revalidation of the replaced session leave it shown.
      void session.refresh();
      await settle();
      authority.last().reject(new TypeError('Failed to fetch'));
      await settle();
      expect(session.getState(), how).toMatchObject(offline);
      const fetches = authority.calls.length;
      expect(await put(shared, 2, hintOf('user-a', 'session-a'))).toBe(true);
      await settle();
      if (authority.calls.length > fetches) {
        authority.last().reject(new TypeError('Failed to fetch'));
        await settle();
      }
      expect(session.getState(), how).toMatchObject(offline);
      const returned = statuses.slice(from);
      expect(returned, how).not.toContain('tentative:user-a');
      expect(returned, how).not.toContain('tentative:user-u');
      expect(returned, how).not.toContain('restoring');
      if (how === 'signedOut') {
        expect(returned, how).not.toContain('unverified');
        expect(returned.every((entry) => entry === 'signed-out:sign-out'), how).toBe(true);
      } else {
        expect(returned.every((entry) => entry === 'tentative:user-b' || entry === 'unverified'), how).toBe(true);
      }

      void session.refresh();
      await settle();
      authority.last().resolve(answer(how === 'signedIn' ? userSession('user-b', 'session-b') : null));
      await settle();
      expect(label(session.getState()), how)
        .toBe(how === 'signedIn' ? 'authenticated:user-b' : 'signed-out:authority');
      expect(await shared.read(EU), how)
        .toMatchObject({ revision: 4, hint: how === 'signedIn' ? { actorId: 'user-b' } : null });
      expect(await shared.read(US), how).toMatchObject({ revision: 1, hint: { actorId: 'user-u' } });
      session.dispose();
    }
  });

  it.each([
    { name: 'sign-in B, then a memory-only authority sign-out', how: 'signedIn', later: null, shown: 'signed-out:authority', superseded: ['tentative:user-b', 'authenticated:user-b', 'unverified'] },
    { name: 'sign-out, then a memory-only authority answer A', how: 'signedOut', later: 'user-a', shown: 'tentative:user-a', superseded: ['signed-out:sign-out', 'signed-out:authority'] },
    { name: 'sign-in B, then a memory-only authority answer C', how: 'signedIn', later: 'user-c', shown: 'tentative:user-c', superseded: ['tentative:user-b', 'authenticated:user-b'] }
  ] as const)('returns to an unsettled authority showing the newest answer published there: $name', async ({ how, later, shown, superseded }) => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    await seed(shared, 'user-u', 'session-u', US);
    let writable = false;
    const store: AuthFnSessionHintStore = {
      read: (scope) => shared.read(scope),
      async compareAndSet(write) {
        if (!writable) {
          throw new Error('test write failure');
        }
        return shared.compareAndSet(write);
      },
      subscribe: shared.subscribe!.bind(shared)
    };
    const authority = fakeAuthority();
    const { session, statuses } = tab({
      fetchSession: authority.fetchSession,
      store,
      restore: () => true,
      onError: () => undefined
    });
    const laterSession = later ? userSession(later, later.replace('user', 'session')) : null;
    void session.start();
    await settle();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(label(session.getState())).toBe('authenticated:user-a');
    // Persisted before every write fails.
    expect(await shared.read(EU)).toMatchObject({ revision: 1 });

    await (how === 'signedIn' ? session.signedIn(userSession('user-b', 'session-b')) : session.signedOut());
    void session.refresh();
    await settle();
    authority.last().resolve(answer(laterSession));
    await settle();
    // Published in memory only: nothing was written.
    expect(label(session.getState())).toBe(later ? `authenticated:${later}` : 'signed-out:authority');
    expect(await shared.read(EU)).toMatchObject({ revision: 1, hint: { actorId: 'user-a' } });

    void session.setAuthority(US);
    await settle();
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    const from = statuses.length;
    void session.setAuthority(EU);
    // Shown at once on return: the newest answer, never the transition it superseded.
    expect(label(session.getState())).toBe(shown);
    await settle();
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    const offline = later
      ? { status: 'unverified', authority: EU, hint: { actorId: later }, transient: true }
      : { status: 'signed-out', authority: EU, cause: 'authority' };
    expect(session.getState()).toMatchObject(offline);
    // A second offline revalidation leaves it so.
    void session.refresh();
    await settle();
    authority.last().reject(new TypeError('Failed to fetch'));
    await settle();
    expect(session.getState()).toMatchObject(offline);
    const returned = statuses.slice(from);
    for (const entry of [...superseded, 'tentative:user-u', 'restoring']) {
      expect(returned).not.toContain(entry);
    }
    if (later !== 'user-a') {
      expect(returned).not.toContain('tentative:user-a');
    }

    // Once writable, the next online answer persists over the record the transition superseded.
    writable = true;
    void session.refresh();
    await settle();
    authority.last().resolve(answer(laterSession));
    await settle();
    expect(label(session.getState())).toBe(later ? `authenticated:${later}` : 'signed-out:authority');
    expect(await shared.read(EU)).toMatchObject({ revision: 2, hint: later ? { actorId: later } : null });
    expect(await shared.read(US)).toMatchObject({ revision: 1, hint: { actorId: 'user-u' } });
    session.dispose();
  });
});

describe('createRestorableSession: start() after a host transition', () => {
  it('applies a record another tab stored since, without notifications', async () => {
    for (const peer of [null, hintOf('user-b', 'session-b')]) {
      for (const online of [true, false]) {
        const name = `${peer ? 'peer B' : 'peer sign-out'} ${online ? 'online' : 'offline'}`;
        const shared = createMemorySessionHintStore();
        const { store, writes } = recordingStore(shared, false);
        const authority = fakeAuthority();
        const { session, statuses } = tab({ fetchSession: authority.fetchSession, store });
        await session.signedIn(userSession('user-a', 'session-a'));
        expect(await shared.read(EU), name).toMatchObject({ revision: 1, hint: { actorId: 'user-a' } });
        expect(await put(shared, 1, peer)).toBe(true);

        const started = session.start();
        await settle();
        expect(label(session.getState()), name).toBe(peer ? 'tentative:user-b' : 'signed-out:storage');
        expect(authority.calls, name).toHaveLength(1);
        if (online) {
          authority.last().resolve(answer(userSession('user-a', 'session-a')));
          expect(label(await started), name).toBe('authenticated:user-a');
          if (peer) {
            // This tab's authority contradicts the other tab's account: it is left stored.
            expect(await shared.read(EU), name).toMatchObject({ revision: 2, hint: { actorId: 'user-b' } });
            expect(writes, name).toHaveLength(1);
          } else {
            // A fresh answer is newer than the sign-out: written over it by compare-and-set.
            expect(await shared.read(EU), name).toMatchObject({ revision: 3, hint: { actorId: 'user-a' } });
            expect(writes, name).toHaveLength(2);
          }
        } else {
          authority.last().reject(new TypeError('Failed to fetch'));
          const state = await started;
          if (peer) {
            expect(state, name).toMatchObject({ status: 'unverified', hint: { actorId: 'user-b' } });
          } else {
            expect(label(state), name).toBe('signed-out:storage');
          }
          expect(await shared.read(EU), name).toMatchObject({ revision: 2, hint: peer });
        }
        if (!peer) {
          expect(statuses, name).not.toContain('unverified');
        }
        expect(authority.calls, name).toHaveLength(1);
        session.dispose();
      }
    }
  });
});

describe('createRestorableSession: a record this tab contradicted, on later refreshes', () => {
  it('holds the answer in memory on every later refresh and never writes over the record', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const { store, writes } = recordingStore(shared);
    const authority = answeringAuthority(() => answer(userSession('user-a', 'session-a')));
    const { session } = tab({ fetchSession: authority.fetchSession, store });
    await session.start();
    expect(writes).toHaveLength(1);

    // Another tab stores B; this tab's authority answers A for it.
    await put(shared, 2, hintOf('user-b', 'session-b'));
    await settle();
    expect(label(session.getState())).toBe('authenticated:user-a');
    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-b' } });

    for (let round = 0; round < 2; round += 1) {
      expect(label(await session.refresh())).toBe('authenticated:user-a');
    }
    expect(writes).toHaveLength(1);
    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-b' } });
    session.dispose();
  });

  it('leaves two tabs whose authorities answer differently on a stable stored session', async () => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const x = recordingStore(shared);
    const y = recordingStore(shared);
    const tabX = tab({ fetchSession: answeringAuthority(() => answer(userSession('user-a', 'session-a'))).fetchSession, store: x.store });
    const tabY = tab({ fetchSession: answeringAuthority(() => answer(userSession('user-b', 'session-b'))).fetchSession, store: y.store });
    await tabX.session.start();
    await tabY.session.start();
    await settle();
    expect(label(tabX.session.getState())).toBe('authenticated:user-a');
    expect(label(tabY.session.getState())).toBe('authenticated:user-b');
    const xWrites = x.writes.length;

    for (let round = 0; round < 3; round += 1) {
      await tabX.session.refresh();
      await tabY.session.refresh();
      await settle();
      expect(await shared.read(EU), `round ${round}`).toMatchObject({ hint: { actorId: 'user-b' } });
    }
    // Only the tab whose authority validated the stored session keeps writing it.
    expect(x.writes).toHaveLength(xWrites);
    expect(y.writes.every((write) => write.hint?.actorId === 'user-b')).toBe(true);
    expect(label(tabX.session.getState())).toBe('authenticated:user-a');
    expect(label(tabY.session.getState())).toBe('authenticated:user-b');
    tabX.session.dispose();
    tabY.session.dispose();
  });
});

describe('createRestorableSession: start() after an answered and then unverified state', () => {
  it('applies a record another tab stored since exactly as refresh() does', async () => {
    // `signedIn`: a host sign-in answered; `reflected`: a refresh() offline only read A, so no answer but a record reflected.
    const cases = [
      { setup: 'signedIn', peer: 'user-b', policy: 'approve', online: true },
      { setup: 'signedIn', peer: 'user-b', policy: 'reject', online: true },
      { setup: 'signedIn', peer: 'user-b', policy: 'reject', online: false },
      { setup: 'signedIn', peer: 'sign-out', policy: 'approve', online: false },
      { setup: 'reflected', peer: 'user-b', policy: 'approve', online: true }
    ] as const;
    for (const { setup, peer, policy, online } of cases) {
      const outcomes: Record<string, unknown> = {};
      for (const entry of ['start', 'refresh'] as const) {
        const name = `${entry} ${setup} ${peer} ${policy} ${online ? 'online' : 'offline'}`;
        const shared = createMemorySessionHintStore();
        // No notifications: the peer's record is seen only when a refresh reads it.
        const { store, writes } = recordingStore(shared, false);
        const authority = fakeAuthority();
        const { session, statuses } = tab({
          fetchSession: authority.fetchSession,
          store,
          ...(policy === 'reject' ? { restore: (hint: AuthFnSessionHint) => hint.actorId !== 'user-b' } : {})
        });
        if (setup === 'signedIn') {
          await session.signedIn(userSession('user-a', 'session-a'));
        } else {
          await seed(shared, 'user-a', 'session-a');
        }
        const offline = session.refresh();
        await settle();
        authority.last().reject(new TypeError('Failed to fetch'));
        expect(await offline, name).toMatchObject({ status: 'unverified', hint: { actorId: 'user-a' } });
        expect(await put(shared, 1, peer === 'sign-out' ? null : hintOf('user-b', 'session-b')), name).toBe(true);
        const unverifiedHints: Array<string | null> = [];
        session.subscribe((state) => {
          if (state.status === 'unverified') {
            unverifiedHints.push(state.hint?.actorId ?? null);
          }
        });
        // `subscribe` reported the current state; only what the entry publishes counts.
        unverifiedHints.length = 0;
        statuses.length = 0;

        const running = entry === 'start' ? session.start() : session.refresh();
        await settle();
        if (online) {
          authority.last().resolve(answer(userSession('user-a', 'session-a')));
        } else {
          authority.last().reject(new TypeError('Failed to fetch'));
        }
        const result = await running;
        const stored = await shared.read(EU);
        if (peer === 'sign-out') {
          // A stored sign-out survives the failed revalidation.
          expect(label(result), name).toBe('signed-out:storage');
          expect(statuses, name).not.toContain('unverified');
        } else {
          // This tab's authority contradicts the other tab's account, or the policy rejected it: it stays stored.
          expect(stored, name).toMatchObject({ revision: 2, hint: { actorId: 'user-b' } });
          expect(writes, name).toHaveLength(setup === 'signedIn' ? 1 : 0);
          if (!online) {
            // The rejected replacement is never shown, and the hint it replaced is dropped.
            expect(result, name).toMatchObject({ status: 'unverified', hint: null });
            expect(unverifiedHints, name).not.toContain('user-a');
          }
        }
        if (policy === 'reject') {
          expect(statuses, name).not.toContain('tentative:user-b');
        }
        outcomes[entry] = { state: label(result), hint: 'hint' in result ? result.hint?.actorId ?? null : undefined, stored, fetches: authority.calls.length, writes: writes.length };
        session.dispose();
      }
      expect(outcomes.start, `${setup} ${peer} ${policy} ${online}`).toEqual(outcomes.refresh);
    }
  });
});

describe('createRestorableSession: a peer session this tab holds an answer against', () => {
  /** Two tabs on one store: X's authority answered A, Y's answers B, and B is stored (X contradicted it). */
  async function contradictedTabs() {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const x = recordingStore(shared);
    const y = recordingStore(shared);
    const answers = {
      x: answer(userSession('user-a', 'session-a')) as AuthFnSessionEnvelope,
      y: answer(userSession('user-b', 'session-b')) as AuthFnSessionEnvelope
    };
    const tabX = tab({ fetchSession: answeringAuthority(() => answers.x).fetchSession, store: x.store });
    const tabY = tab({ fetchSession: answeringAuthority(() => answers.y).fetchSession, store: y.store });
    await tabX.session.start();
    await tabY.session.start();
    await settle();
    expect(label(tabX.session.getState())).toBe('authenticated:user-a');
    expect(await shared.read(EU)).toMatchObject({ hint: { actorId: 'user-b' } });
    return { shared, x, y, answers, tabX, tabY };
  }

  it('holds a sign-out answer in memory instead of signing out the tab that stored the peer session', async () => {
    const { shared, x, answers, tabX, tabY } = await contradictedTabs();
    answers.x = answer(null);
    const xWrites = x.writes.length;

    for (let round = 0; round < 3; round += 1) {
      expect(label(await tabX.session.refresh()), `round ${round}`).toBe('signed-out:authority');
      await settle();
      expect(await shared.read(EU), `round ${round}`).toMatchObject({ hint: { actorId: 'user-b' } });
      expect(label(tabY.session.getState()), `round ${round}`).toBe('authenticated:user-b');
      await tabY.session.refresh();
      await settle();
      expect(await shared.read(EU), `round ${round}`).toMatchObject({ hint: { actorId: 'user-b' } });
    }
    expect(x.writes).toHaveLength(xWrites);
    expect(tabY.statuses).not.toContain('signed-out:storage');
    expect(label(tabX.session.getState())).toBe('signed-out:authority');
    tabX.session.dispose();
    tabY.session.dispose();
  });

  it('lets the tab that stored the session write the sign-out when both authorities answer it', async () => {
    const { shared, y, answers, tabX, tabY } = await contradictedTabs();
    answers.x = answer(null);
    answers.y = answer(null);
    await tabX.session.refresh();
    await tabY.session.refresh();
    await settle();
    expect(await shared.read(EU)).toMatchObject({ hint: null });
    expect(y.writes.at(-1)).toMatchObject({ hint: null });
    expect(label(tabX.session.getState())).toBe('signed-out:authority');
    expect(label(tabY.session.getState())).toBe('signed-out:authority');
    await tabX.session.refresh();
    await tabY.session.refresh();
    await settle();
    expect(label(tabX.session.getState())).toMatch(/^signed-out:/);
    expect(label(tabY.session.getState())).toMatch(/^signed-out:/);
    expect(await shared.read(EU)).toMatchObject({ hint: null });
    tabX.session.dispose();
    tabY.session.dispose();
  });

  it('writes a later sign-out once this tab\'s authority answered for the peer session it had contradicted', async () => {
    const { shared, x, answers, tabX, tabY } = await contradictedTabs();
    answers.x = answer(userSession('user-b', 'session-b'));
    expect(label(await tabX.session.refresh())).toBe('authenticated:user-b');
    await settle();
    tabY.session.dispose();
    const agreed = (await shared.read(EU))!;
    expect(agreed).toMatchObject({ hint: { actorId: 'user-b' } });

    answers.x = answer(null);
    const xWrites = x.writes.length;
    expect(label(await tabX.session.refresh())).toBe('signed-out:authority');
    await settle();
    // The authority's sign-out is persisted in-session, over the session it answered for.
    expect(await shared.read(EU)).toMatchObject({ revision: agreed.revision + 1, hint: null });
    expect(x.writes.slice(xWrites)).toEqual([expect.objectContaining({ hint: null })]);

    expect(label(await tabX.session.refresh())).toBe('signed-out:authority');
    await settle();
    // Later refreshes only confirm the sign-out: nothing but a tombstone is ever written again.
    expect(x.writes.slice(xWrites).every((write) => write.hint === null)).toBe(true);
    expect(await shared.read(EU)).toMatchObject({ hint: null });
    tabX.session.dispose();
  });

  it('settles without ping-pong when the tab that answered for the peer session later signs out and the peer keeps it', async () => {
    const { shared, x, y, answers, tabX, tabY } = await contradictedTabs();
    answers.x = answer(userSession('user-b', 'session-b'));
    await tabX.session.refresh();
    await settle();
    answers.x = answer(null);

    const xWritesPerCycle: number[] = [];
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await tabX.session.refresh();
      await settle();
      await tabY.session.refresh();
      await settle();
      xWritesPerCycle.push(x.writes.length);
    }
    // X wrote its authority's sign-out once; after Y's authority stored B again, X holds its answer in memory.
    expect(xWritesPerCycle[1]).toBe(xWritesPerCycle[0]);
    expect(xWritesPerCycle[2]).toBe(xWritesPerCycle[0]);
    expect(x.writes.filter((write) => write.hint === null)).toHaveLength(1);
    expect(await shared.read(EU)).toMatchObject({ hint: { actorId: 'user-b' } });
    expect(label(tabX.session.getState())).toBe('signed-out:authority');
    expect(label(tabY.session.getState())).toBe('authenticated:user-b');
    // Y writes only its own refresh answers, one per refresh, never more.
    expect(y.writes.filter((write) => write.hint === null)).toHaveLength(0);
    tabX.session.dispose();
    tabY.session.dispose();
  });

  it('writes a later sign-out once this tab\'s answer agreed with a newer record of the contradicted session', async () => {
    const { shared, x, answers, tabX, tabY } = await contradictedTabs();
    answers.x = answer(userSession('user-b', 'session-b'));
    // X's answer for B reaches the store only after Y stored B again: X adopts Y's record and writes nothing.
    x.writeGate.hold();
    const xWrites = x.writes.length;
    const refreshing = tabX.session.refresh();
    await settle();
    await tabY.session.refresh();
    await settle();
    const newer = (await shared.read(EU))!;
    expect(newer).toMatchObject({ hint: { actorId: 'user-b' } });
    x.writeGate.release();
    expect(label(await refreshing)).toBe('authenticated:user-b');
    await settle();
    expect(x.writes).toHaveLength(xWrites);
    expect(await shared.read(EU)).toEqual(newer);
    tabY.session.dispose();

    answers.x = answer(null);
    expect(label(await tabX.session.refresh())).toBe('signed-out:authority');
    await settle();
    expect(await shared.read(EU)).toMatchObject({ revision: newer.revision + 1, hint: null });
    expect(x.writes.slice(xWrites)).toEqual([expect.objectContaining({ hint: null })]);
    tabX.session.dispose();
  });

  it.each([
    ['an offline revalidation', 'offline'],
    ['a refresh() that supersedes the revalidation', 'superseded']
  ] as const)('keeps revalidating an adopted peer session after %s, and never writes over it', async (_name, interruption) => {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const x = recordingStore(shared);
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store: x.store });
    const started = session.start();
    await settle();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await started;
    expect(x.writes).toHaveLength(1);

    // Another tab stores B: this tab shows it as restored and revalidates it.
    await put(shared, 2, hintOf('user-b', 'session-b'));
    await settle();
    expect(label(session.getState())).toBe('tentative:user-b');
    expect(authority.calls).toHaveLength(2);
    let refreshed: Promise<AuthFnRestorableSessionState>;
    if (interruption === 'offline') {
      authority.calls[1]!.reject(new TypeError('Failed to fetch'));
      await settle();
      expect(session.getState()).toMatchObject({ status: 'unverified', hint: { actorId: 'user-b' }, transient: true });
      refreshed = session.refresh();
      await settle();
    } else {
      refreshed = session.refresh();
      await settle();
      expect(authority.calls[1]!.signal.aborted).toBe(true);
    }
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    expect(label(await refreshed)).toBe('authenticated:user-a');
    await settle();
    expect(x.writes).toHaveLength(1);
    expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-b' } });
    session.dispose();
  });

  it.each(['online', 'offline'] as const)(
    'holds a %s answer over a peer sign-in that won over its sign-in write, and still follows that session',
    async (network) => {
      const shared = createMemorySessionHintStore();
      await seed(shared, 'user-a', 'session-a');
      const x = recordingStore(shared);
      const authority = fakeAuthority();
      const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: x.store });
      const started = session.start();
      await settle();
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await started;
      expect(x.writes).toHaveLength(1);
      const afterStart = statuses.length;

      x.writeGate.hold();
      const signedIn = session.signedIn(userSession('user-c', 'session-c'));
      await settle();
      expect(await put(shared, 2, hintOf('user-b', 'session-b'))).toBe(true);
      x.writeGate.release();
      await signedIn;
      await settle();
      // The peer sign-in is kept and the authority is asked.
      expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-b' } });
      expect(authority.calls).toHaveLength(2);
      if (network === 'online') {
        authority.last().resolve(answer(userSession('user-c', 'session-c')));
        await settle();
        expect(label(session.getState())).toBe('authenticated:user-c');
      } else {
        authority.last().reject(new TypeError('Failed to fetch'));
        await settle();
        expect(session.getState()).toMatchObject({ status: 'unverified', hint: { actorId: 'user-c' }, transient: true });
      }
      expect(x.writes).toHaveLength(1);
      expect(await shared.read(EU)).toMatchObject({ revision: 3, hint: { actorId: 'user-b' } });
      expect(statuses.slice(afterStart)).not.toContain('tentative:user-a');

      // A later write of that session by the peer is followed, not ignored.
      const calls = authority.calls.length;
      await put(shared, 3, { ...hintOf('user-b', 'session-b'), validatedAt: NOW });
      await settle();
      if (network === 'offline') {
        expect(label(session.getState())).toBe('tentative:user-b');
        expect(authority.calls).toHaveLength(calls + 1);
        authority.last().resolve(answer(userSession('user-c', 'session-c')));
        await settle();
        expect(label(session.getState())).toBe('authenticated:user-c');
      } else {
        // The online answer contradicted it: it is not revalidated again.
        expect(authority.calls).toHaveLength(calls);
      }
      expect(x.writes).toHaveLength(1);
      expect(await shared.read(EU)).toMatchObject({ revision: 4, hint: { actorId: 'user-b' } });
      session.dispose();
    }
  );
});

describe('createRestorableSession: the first readable record after an answer shown in memory alone', () => {
  it.each([
    ['a peer sign-out', 'refresh', null],
    ['a peer sign-out', 'start', null],
    ['another session', 'refresh', hintOf('user-b', 'session-b')],
    ['another session', 'start', hintOf('user-b', 'session-b')]
  ] as const)('applies %s the failed reads missed, through %s()', async (_kind, recoverWith, peer) => {
    const name = `${peer ? 'peer B' : 'peer sign-out'} via ${recoverWith}`;
    const shared = createMemorySessionHintStore();
    let failReads = 2;
    const writes: AuthFnSessionHintRecord[] = [];
    const store: AuthFnSessionHintStore = {
      async read(scope) {
        if (failReads > 0) {
          failReads -= 1;
          throw new Error('test read failure');
        }
        return shared.read(scope);
      },
      async compareAndSet(write) {
        const replaced = await shared.compareAndSet(write);
        if (replaced) {
          writes.push(write.record);
        }
        return replaced;
      }
    };
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store, onError: () => undefined });
    void (recoverWith === 'start' ? session.refresh() : session.start());
    await settle();
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    // Both reads failed: the answer is shown in memory alone.
    expect(label(session.getState()), name).toBe('authenticated:user-a');
    expect(failReads, name).toBe(0);
    expect(writes, name).toEqual([]);

    expect(await put(shared, 0, peer)).toBe(true);
    void (recoverWith === 'start' ? session.start() : session.refresh());
    await settle();
    if (peer === null) {
      expect(label(session.getState()), name).toBe('signed-out:storage');
      for (let round = 0; round < 2; round += 1) {
        authority.last().reject(new TypeError('Failed to fetch'));
        await settle();
        expect(label(session.getState()), name).toBe('signed-out:storage');
        if (round === 0) {
          void session.refresh();
          await settle();
        }
      }
      expect(statuses, name).not.toContain('unverified');
      void session.refresh();
      await settle();
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(label(session.getState()), name).toBe('authenticated:user-a');
      expect(writes, name).toHaveLength(1);
      expect(await shared.read(EU), name).toMatchObject({ revision: 2, hint: { actorId: 'user-a' } });
    } else {
      expect(label(session.getState()), name).toBe('tentative:user-b');
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      // This tab's authority contradicts the stored session: held in memory, never written over it.
      expect(label(session.getState()), name).toBe('authenticated:user-a');
      void session.refresh();
      await settle();
      authority.last().resolve(answer(userSession('user-a', 'session-a')));
      await settle();
      expect(label(session.getState()), name).toBe('authenticated:user-a');
      expect(writes, name).toEqual([]);
      expect(await shared.read(EU), name).toMatchObject({ revision: 1, hint: { actorId: 'user-b' } });
    }
    session.dispose();
  });
});

describe('createRestorableSession: results current when the promise settles', () => {
  /** Runs `act` after `depth` microtask turns, as a host state listener might. */
  const queue = (depth: number, act: () => void): void => {
    let chain: Promise<void> = Promise.resolve();
    for (let turn = 1; turn < depth; turn += 1) {
      chain = chain.then(() => undefined);
    }
    void chain.then(act);
  };

  /** A tab that runs `act` in a microtask the first time it shows `when` after `arm()`. */
  function reacting(respond: () => AuthFnSessionEnvelope, when: string, depth: number) {
    const shared = createMemorySessionHintStore();
    const authority = answeringAuthority(respond);
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: shared });
    let act: ((target: typeof session) => void) | null = null;
    session.subscribe((state) => {
      if (act && label(state) === when) {
        const run = act;
        act = null;
        queue(depth, () => run(session));
      }
    });
    return { shared, session, statuses, arm: (next: (target: typeof session) => void) => { act = next; } };
  }

  const expectCurrent = (session: ReturnType<typeof createRestorableSession>, result: AuthFnRestorableSessionState) => {
    expect(result).toBe(session.getState());
    expect(session.isCurrent(result.generation)).toBe(result.status !== 'disposed');
  };

  it.each([1, 2, 6])('refresh() resolves with a sign-out a state listener queued %i microtask(s) deep', async (depth) => {
    let who: AuthFnSession | null = null;
    const { session, arm } = reacting(() => answer(who), 'authenticated:user-a', depth);
    expect(label(await session.start())).toBe('signed-out:authority');
    who = userSession('user-a', 'session-a');
    arm((target) => void target.signedOut());
    const result = await session.refresh();
    expect(label(result)).toBe('signed-out:sign-out');
    expectCurrent(session, result);
  });

  it.each([1, 2, 6])('start() resolves with a sign-out a state listener queued %i microtask(s) deep, and so does a later start()', async (depth) => {
    const { session, arm } = reacting(() => answer(userSession('user-a', 'session-a')), 'authenticated:user-a', depth);
    arm((target) => void target.signedOut());
    const result = await session.start();
    expect(label(result)).toBe('signed-out:sign-out');
    expectCurrent(session, result);
    await session.signedIn(userSession('user-b', 'session-b'));
    const again = await session.start();
    expect(label(again)).toBe('authenticated:user-b');
    expectCurrent(session, again);
  });

  it.each([1, 2, 6])('refresh() resolves disposed when a state listener queued dispose() %i microtask(s) deep', async (depth) => {
    let who: AuthFnSession | null = null;
    const { session, arm } = reacting(() => answer(who), 'authenticated:user-a', depth);
    await session.start();
    who = userSession('user-a', 'session-a');
    arm((target) => target.dispose());
    const result = await session.refresh();
    expect(result.status).toBe('disposed');
    expectCurrent(session, result);
  });

  it.each([1, 2, 6])('refresh() resolves with a sign-in as another account a state listener queued %i microtask(s) deep', async (depth) => {
    let who: AuthFnSession | null = null;
    const { session, shared, arm } = reacting(() => answer(who), 'authenticated:user-a', depth);
    await session.start();
    who = userSession('user-a', 'session-a');
    arm((target) => void target.signedIn(userSession('user-b', 'session-b')));
    const result = await session.refresh();
    expect(label(result)).toBe('authenticated:user-b');
    expectCurrent(session, result);
    await settle();
    expect(await shared.read(EU)).toMatchObject({ hint: { actorId: 'user-b' } });
  });

  it.each([1, 2, 6])('signedOut() resolves with a sign-in its signed-out listener queued %i microtask(s) deep', async (depth) => {
    const { session, shared, arm } = reacting(() => answer(userSession('user-a', 'session-a')), 'signed-out:sign-out', depth);
    expect(label(await session.start())).toBe('authenticated:user-a');
    arm((target) => void target.signedIn(userSession('user-b', 'session-b')));
    const result = await session.signedOut();
    expect(label(result)).toBe('authenticated:user-b');
    expectCurrent(session, result);
    await settle();
    expect(await shared.read(EU)).toMatchObject({ hint: { actorId: 'user-b' } });
  });

  it('setAuthority() and signedIn() resolve with a sign-out a state listener queued', async () => {
    const { session, arm } = reacting(() => answer(userSession('user-a', 'session-a')), 'authenticated:user-a', 1);
    await session.start();
    await session.signedOut();
    arm((target) => void target.signedOut());
    const signedIn = await session.signedIn(userSession('user-a', 'session-a'));
    expect(label(signedIn)).toBe('signed-out:sign-out');
    expectCurrent(session, signedIn);
    arm((target) => void target.signedOut());
    const moved = await session.setAuthority(US);
    expect(label(moved)).toBe('signed-out:sign-out');
    expect(moved.authority).toBe(US);
    expectCurrent(session, moved);
  });

  /** A tab with a pending EU revalidation, whose abort listener runs `abort` when `setAuthority` supersedes it. */
  async function abortReporting(abort: (session: ReturnType<typeof createRestorableSession>) => void) {
    const shared = createMemorySessionHintStore();
    await seed(shared, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store: shared });
    void session.start();
    await settle();
    let act: { when: string; depth: number; run: () => void } | null = null;
    session.subscribe((state) => {
      if (act && label(state) === act.when) {
        const { depth, run } = act;
        act = null;
        queue(depth, run);
      }
    });
    authority.last().signal.addEventListener('abort', () => abort(session), { once: true });
    return { shared, authority, session, statuses, arm: (when: string, depth: number, run: () => void) => { act = { when, depth, run }; } };
  }

  it.each([1, 2])('setAuthority() resolves with a sign-out queued %i microtask(s) after a sign-in its abort listener reported', async (depth) => {
    let arm: (when: string, depth: number, run: () => void) => void = () => undefined;
    const tabbed = await abortReporting((target) => {
      // Armed before the sign-in publishes, so the listener sees it.
      arm('authenticated:user-b', depth, () => void target.signedOut());
      void target.signedIn(userSession('user-b', 'session-b'));
    });
    arm = tabbed.arm;
    const result = await tabbed.session.setAuthority(US);
    expect(label(result)).toBe('signed-out:sign-out');
    expect(result.authority).toBe(US);
    expectCurrent(tabbed.session, result);
  });

  it('setAuthority() resolves disposed when a refresh its abort listener started publishes and a listener queues dispose()', async () => {
    const tabbed = await abortReporting((target) => {
      void target.signedIn(userSession('user-b', 'session-b'));
      void target.refresh();
    });
    const moved = tabbed.session.setAuthority(US);
    await settle();
    const destination = tabbed.authority.calls.filter((call) => call.authority === US);
    expect(destination).toHaveLength(1);
    tabbed.arm('authenticated:user-c', 1, () => tabbed.session.dispose());
    destination[0]!.resolve(answer(userSession('user-c', 'session-c')));
    const result = await moved;
    expect(result.status).toBe('disposed');
    expectCurrent(tabbed.session, result);
    expect(tabbed.statuses).toContain('authenticated:user-c');
  });

  it('setAuthority() resolves disposed when its abort listener disposes the session', async () => {
    const tabbed = await abortReporting((target) => target.dispose());
    const result = await tabbed.session.setAuthority(US);
    expect(result.status).toBe('disposed');
    expectCurrent(tabbed.session, result);
  });
});

describe('createRestorableSession: host transitions reported before any record was read', () => {
  type Seeded = 'user-a' | 'tombstone';
  type Point = 'before start()' | 'during start()\'s read' | 'right after setAuthority';
  /** Every state a session showed, with the actor of any hint it carried. */
  const shownStates = (session: ReturnType<typeof createRestorableSession>) => {
    const shown: string[] = [];
    const describeState = (state: AuthFnRestorableSessionState) =>
      `${label(state)}${'hint' in state && state.hint ? `/${state.hint.actorId}` : ''}`;
    shown.push(describeState(session.getState()));
    session.subscribe((state) => shown.push(describeState(state)));
    return shown;
  };
  /** Stores `seeded` through an earlier session object, as a page loaded before this one would. */
  const seedByEarlierSession = async (shared: AuthFnSessionHintStore, seeded: Seeded, authority: string) => {
    const earlier = createRestorableSession({
      authority,
      store: shared,
      now: () => NOW,
      fetchSession: answeringAuthority(() => answer(seeded === 'user-a' ? userSession('user-a', 'session-a') : null)).fetchSession
    });
    await earlier.start();
    earlier.dispose();
    const record = await shared.read(authority);
    expect(record).toMatchObject({ revision: 1, hint: seeded === 'user-a' ? { actorId: 'user-a' } : null });
    return record!;
  };

  describe.each([
    ['user-a', 'signedOut'],
    ['user-a', 'signedIn'],
    ['tombstone', 'signedOut'],
    ['tombstone', 'signedIn']
  ] as Array<[Seeded, 'signedOut' | 'signedIn']>)('stored %s, then %s()', (seeded, transition) => {
    const final = transition === 'signedIn' ? userSession('user-b', 'session-b') : null;
    const expectedHint = final ? { actorId: 'user-b', sessionId: 'session-b' } : null;

    it.each(['before start()', 'during start()\'s read', 'right after setAuthority'] as Point[])('reported %s', async (point) => {
      const shared = createMemorySessionHintStore();
      const scope = point === 'right after setAuthority' ? US : EU;
      const earlier = await seedByEarlierSession(shared, seeded, scope);
      // A peer tab that adopted the stored record and whose authority has not answered.
      const peer = tab({ authority: scope, fetchSession: fakeAuthority().fetchSession, store: shared });
      void peer.session.start();
      await settle();

      const { store, writes, readGate } = recordingStore(shared);
      let respond: AuthFnSessionEnvelope = answer(final);
      const session = createRestorableSession({
        authority: EU,
        store,
        now: () => NOW,
        fetchSession: answeringAuthority(() => respond).fetchSession
      });
      const shown = shownStates(session);
      let result: Promise<AuthFnRestorableSessionState>;
      const report = () =>
        (transition === 'signedIn' ? session.signedIn(userSession('user-b', 'session-b')) : session.signedOut());
      if (point === 'before start()') {
        result = report();
        void session.start();
      } else if (point === 'during start()\'s read') {
        readGate.hold();
        void session.start();
        await settle();
        result = report();
        readGate.release();
      } else {
        respond = answer(userSession('user-c', 'session-c'));
        await session.start();
        expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-c' } });
        respond = answer(final);
        void session.setAuthority(US);
        result = report();
      }
      const resolved = await result;
      await settle();

      // The transition replaced the record stored before it, at the next
      // revision; an authority answer may confirm it afterwards.
      expect(writes.filter((write) => write.authority === scope).at(0)).toMatchObject({ revision: 2, hint: expectedHint });
      const record = await shared.read(scope);
      expect(record).toMatchObject({ hint: expectedHint });
      expect(record?.writer).toEqual(expect.any(String));
      expect(record?.writer).not.toBe(earlier.writer);
      if (final) {
        expect(resolved).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
        expect(session.getState()).toMatchObject({ status: 'authenticated', session: { actorId: 'user-b' } });
      } else {
        expect(resolved).toMatchObject({ status: 'signed-out' });
        expect(session.getState()).toMatchObject({ status: 'signed-out' });
      }
      expect(shown.filter((entry) => entry.endsWith('/user-a'))).toEqual([]);
      // The peer tab follows the record this tab wrote.
      expect(label(peer.session.getState())).toBe(final ? 'tentative:user-b' : 'signed-out:storage');

      // A restart, online or offline, never shows the replaced account.
      for (const online of [true, false]) {
        const restarted = createRestorableSession({
          authority: scope,
          store: shared,
          now: () => NOW,
          fetchSession: answeringAuthority(() => (online ? answer(final) : failure(true))).fetchSession
        });
        const restartShown = shownStates(restarted);
        await restarted.start();
        await settle();
        expect(restartShown.filter((entry) => entry.endsWith('/user-a'))).toEqual([]);
        if (final) {
          expect(restarted.getState()).toMatchObject(online
            ? { status: 'authenticated', session: { actorId: 'user-b' } }
            : { status: 'unverified', hint: { actorId: 'user-b' }, transient: true });
        } else {
          expect(restarted.getState()).toMatchObject({ status: 'signed-out', cause: online ? 'authority' : 'storage' });
        }
        restarted.dispose();
      }
      session.dispose();
      peer.session.dispose();
    });
  });

  describe('stored the same session with an older hint, then signedIn() with a newer one', () => {
    const OLD_EXPIRY = NOW + 3_600_000;
    const NEW_EXPIRY = NOW + 36_000_000;
    const sessionWith = (plan: string, expiresAt: number): AuthFnSession => {
      const base = userSession('user-a', 'session-a');
      return {
        ...base,
        subject: { ...base.subject, attributes: { plan } },
        expiresAt: new Date(expiresAt).toISOString()
      };
    };
    const persist = (current: AuthFnSession) => ({ plan: String(current.subject.attributes?.plan) });
    const newHint = { actorId: 'user-a', sessionId: 'session-a', expiresAt: NEW_EXPIRY, metadata: { plan: 'new' } };
    const hintOf = (state: AuthFnRestorableSessionState) => ('hint' in state ? state.hint : undefined);

    it.each(['before start()', 'during start()\'s read', 'right after setAuthority'] as Point[])('reported %s', async (point) => {
      const shared = createMemorySessionHintStore();
      const scope = point === 'right after setAuthority' ? US : EU;
      const earlier = createRestorableSession({
        authority: scope,
        store: shared,
        now: () => NOW,
        persist,
        fetchSession: answeringAuthority(() => answer(sessionWith('old', OLD_EXPIRY))).fetchSession
      });
      await earlier.start();
      earlier.dispose();
      const seededRecord = await shared.read(scope);
      expect(seededRecord).toMatchObject({ revision: 1, hint: { expiresAt: OLD_EXPIRY, metadata: { plan: 'old' } } });
      // A peer tab that adopted the stored record and whose authority has not answered.
      const peer = tab({ authority: scope, fetchSession: fakeAuthority().fetchSession, store: shared });
      void peer.session.start();
      await settle();
      expect(hintOf(peer.session.getState())).toMatchObject({ metadata: { plan: 'old' } });

      const { store, writes, readGate } = recordingStore(shared);
      const reported = sessionWith('new', NEW_EXPIRY);
      let respond: AuthFnSessionEnvelope = answer(reported);
      const session = createRestorableSession({
        authority: EU,
        store,
        now: () => NOW,
        persist,
        fetchSession: answeringAuthority(() => respond).fetchSession
      });
      let result: Promise<AuthFnRestorableSessionState>;
      if (point === 'before start()') {
        result = session.signedIn(reported);
        void session.start();
      } else if (point === 'during start()\'s read') {
        readGate.hold();
        void session.start();
        await settle();
        result = session.signedIn(reported);
        readGate.release();
      } else {
        respond = answer(userSession('user-c', 'session-c'));
        await session.start();
        respond = answer(reported);
        void session.setAuthority(US);
        result = session.signedIn(reported);
      }
      const resolved = await result;
      await settle();

      // The result and the state carry the reported hint, never the older record's.
      expect(hintOf(resolved)).toMatchObject(newHint);
      expect(session.getState()).toMatchObject({ status: 'authenticated', hint: newHint });
      // It replaced the record stored before it, at the next revision, written by this tab.
      expect(writes.filter((write) => write.authority === scope).at(0)).toMatchObject({ revision: 2, hint: newHint });
      const record = await shared.read(scope);
      expect(record).toMatchObject({ hint: newHint });
      expect(record?.writer).toEqual(expect.any(String));
      expect(record?.writer).not.toBe(seededRecord!.writer);
      // The peer tab follows the record this tab wrote.
      expect(peer.session.getState()).toMatchObject({ status: 'tentative', hint: newHint });

      // An offline restart shows the reported hint.
      const restarted = createRestorableSession({
        authority: scope,
        store: shared,
        now: () => NOW,
        persist,
        fetchSession: answeringAuthority(() => failure(true)).fetchSession
      });
      await restarted.start();
      expect(restarted.getState()).toMatchObject({ status: 'unverified', hint: newHint, transient: true });
      restarted.dispose();
      session.dispose();
      peer.session.dispose();
    });
  });
});

describe('createRestorableSession: host callbacks between a read and its baseline', () => {
  it('never takes the previous authority record as the baseline when onError changes the authority during a read', async () => {
    // A store without notifications whose records the test can roll back, as a restored backup would.
    const records = new Map<string, unknown>();
    const inner: AuthFnSessionHintStore = {
      read: async (scope) => (records.has(scope) ? JSON.parse(JSON.stringify(records.get(scope))) : null),
      async compareAndSet(write) {
        const stored = records.get(write.authority) ?? null;
        const revision = (stored as { revision?: number } | null)?.revision ?? 0;
        if (revision !== write.expectedRevision || write.isCurrent(stored) !== true) {
          return false;
        }
        records.set(write.authority, JSON.parse(JSON.stringify(write.record)));
        return true;
      }
    };
    const { store, readGate } = recordingStore(inner, false);
    await seed(inner, 'user-a', 'session-a');
    // An earlier session left user-a at US, at a revision the EU record never had.
    await seed(inner, 'user-a', 'session-a', US);
    await put(inner, 1, hintOf('user-a', 'session-a', US), US);
    await put(inner, 2, hintOf('user-a', 'session-a', US), US);
    const online = answeringAuthority((scope) => (scope === EU ? answer(userSession('user-a', 'session-a')) : failure(true)));
    let moved = false;
    const onError = vi.fn(() => {
      if (!moved) {
        moved = true;
        // The destination read is held so the sign-out is reported before it.
        readGate.hold();
        void session.setAuthority(US);
      }
    });
    const { session, statuses } = tab({ fetchSession: online.fetchSession, store, onError });
    await session.start();
    expect(records.get(EU)).toMatchObject({ revision: 2, hint: { actorId: 'user-a' } });

    // The EU record rolls back, so the next read reports a reset.
    records.set(EU, { revision: 1, hint: hintOf('user-a', 'session-a') });
    void session.refresh();
    await settle();
    expect(moved).toBe(true);
    expect(session.getState().authority).toBe(US);
    const signedOut = session.signedOut();
    readGate.release();
    await signedOut;
    await settle();

    expect(session.getState()).toMatchObject({ status: 'signed-out', cause: 'sign-out', authority: US });
    expect(records.get(US)).toMatchObject({ revision: 4, hint: null });
    for (const [name, fetchSession] of [
      ['online', answeringAuthority(() => answer(null)).fetchSession],
      ['offline', offline]
    ] as const) {
      const restarted = tab({ fetchSession, store: inner, authority: US });
      await restarted.session.start();
      expect(restarted.statuses, name).not.toContain('tentative:user-a');
      expect(restarted.session.getState(), name).toMatchObject({ status: 'signed-out' });
    }
    expect(statuses.slice(-1)).toEqual(['signed-out:sign-out']);
  });
});

describe('createRestorableSession: an adapter that ignores the abort signal', () => {
  /** Rejects if `work` has not settled within a few timer turns, instead of hanging the test. */
  async function within<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('did not settle')), 200);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  it('settles start() and refresh() it superseded, and discards the late answer', async () => {
    const { store, stored } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const stuck: Array<(result: AuthFnSessionEnvelope) => void> = [];
    const fetchSession: AuthFnRestorableSessionOptions['fetchSession'] = ({ authority }) =>
      authority === EU
        // Never settles on abort.
        ? new Promise((resolve) => stuck.push(resolve))
        : Promise.resolve(answer(userSession('user-a', 'session-a')));
    const { session } = tab({ fetchSession, store });

    const started = session.start();
    await settle();
    const refreshed = session.refresh();
    await settle();
    expect(stuck).toHaveLength(2);
    const moved = session.setAuthority(US);

    await within(moved);
    await within(started);
    await within(refreshed);
    expect(session.getState()).toMatchObject({ status: 'authenticated', authority: US });
    expect(await within(session.start())).toBe(session.getState());

    // The superseded answers arrive late, for another account: they are discarded.
    for (const resolve of stuck) {
      resolve(answer(userSession('user-b', 'session-b')));
    }
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', authority: US, session: { actorId: 'user-a' } });
    expect(await stored()).toMatchObject({ revision: 1, hint: { actorId: 'user-a' } });
    expect(await stored(US)).toMatchObject({ hint: { actorId: 'user-a', authority: US } });
  });
});

describe('createRestorableSession: round-1 delta review cases', () => {
  it('keeps a peer record when a reset reported by an obsolete read signs out from onError', async () => {
    // Reads take their snapshot, then wait, so a held read returns what the store held when it began.
    const records = new Map<string, unknown>();
    const reads = gate();
    const inner: AuthFnSessionHintStore = {
      async read(scope) {
        const snapshot = records.has(scope) ? JSON.parse(JSON.stringify(records.get(scope))) : null;
        await reads.pass();
        return snapshot;
      },
      async compareAndSet(write) {
        const stored = records.get(write.authority) ?? null;
        const revision = (stored as { revision?: number } | null)?.revision ?? 0;
        if (revision !== write.expectedRevision || write.isCurrent(stored) !== true) {
          return false;
        }
        records.set(write.authority, JSON.parse(JSON.stringify(write.record)));
        return true;
      }
    };
    records.set(EU, { revision: 2, hint: hintOf('user-b', 'session-b') });
    let signedOut: Promise<AuthFnRestorableSessionState> | undefined;
    const onError = vi.fn(() => {
      signedOut ??= session.signedOut();
    });
    const { session } = tab({ fetchSession: offline, store: inner, onError });
    await session.start();
    expect(session.getState()).toMatchObject({ status: 'unverified', hint: { actorId: 'user-b' } });

    // The store rolls back to C at revision 1; a refresh reads that and is held.
    records.set(EU, { revision: 1, hint: hintOf('user-c', 'session-c') });
    reads.hold();
    const obsolete = session.refresh();
    await settle();
    void session.refresh();
    // A peer stores a newer C record before the obsolete read returns.
    records.set(EU, { revision: 2, hint: hintOf('user-c', 'session-c'), writer: 'peer-tab', writeId: 'peer-write' });
    reads.release();
    await obsolete;
    await signedOut;
    await settle();

    expect(onError).toHaveBeenCalled();
    expect(records.get(EU)).toMatchObject({ revision: 2, hint: { actorId: 'user-c' }, writer: 'peer-tab' });
  });

  it('settles a superseded start() when the adapter suppresses later abort listeners and never answers', async () => {
    const { store } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const fetchSession: AuthFnRestorableSessionOptions['fetchSession'] = ({ authority, signal }) => {
      if (authority === US) {
        return Promise.resolve(answer(userSession('user-a', 'session-a')));
      }
      // A capture listener runs before every other one at the target and stops the event.
      signal.addEventListener('abort', (event) => event.stopImmediatePropagation(), { capture: true });
      return new Promise(() => undefined);
    };
    const { session } = tab({ fetchSession, store });
    let done = false;
    const started = session.start().then((state) => {
      done = true;
      return state;
    });
    await settle();
    await session.setAuthority(US);
    await settle();
    expect(done).toBe(true);
    await started;
    expect(await session.start()).toMatchObject({ status: 'authenticated', authority: US });
  });

  it('applies an answer from an adapter that dispatched a synthetic abort event on its live signal', async () => {
    const { store, stored } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const fetchSession: AuthFnRestorableSessionOptions['fetchSession'] = async ({ signal }) => {
      signal.dispatchEvent(new Event('abort'));
      return answer(null);
    };
    const { session } = tab({ fetchSession, store });
    expect(await session.start()).toMatchObject({ status: 'signed-out', cause: 'authority' });
    expect(await stored()).toMatchObject({ revision: 2, hint: null });
  });

  it('writes with distinct writer ids without global Web Crypto, as on Node 18', async () => {
    vi.stubGlobal('crypto', undefined);
    try {
      const shared = recordingStore();
      const online = answeringAuthority(() => answer(userSession('user-a', 'session-a')));
      await tab({ fetchSession: online.fetchSession, store: shared.store }).session.start();
      await tab({ fetchSession: online.fetchSession, store: shared.store }).session.signedOut();
      expect(shared.writes).toHaveLength(2);
      const [first, second] = shared.writes;
      expect(first!.writer).toBeTruthy();
      expect(second!.writer).not.toBe(first!.writer);
      expect(second!.writeId).not.toBe(first!.writeId);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
