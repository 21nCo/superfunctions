import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import type { AuthFnRuntimeConfig } from 'authfn';
import { authFnPasswordPlugin } from '@authfn/password';
import { createTestServer } from './test-server.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import {
  createAuthFnClient,
  createIndexedDbSessionHintStore,
  createMemorySessionHintStore,
  createRestorableSession,
  type AuthFnErrorEnvelope,
  type AuthFnRestorableSessionOptions,
  type AuthFnRestorableSessionState,
  type AuthFnSession,
  type AuthFnSessionEnvelope,
  type AuthFnSessionHintRecord,
  type AuthFnSessionHintStore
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

/** Records every successful write, so a test can see what was ever persisted. */
function recordingStore(inner: AuthFnSessionHintStore = createMemorySessionHintStore(), follow = true) {
  const writes: AuthFnSessionHintRecord[] = [];
  const store: AuthFnSessionHintStore = {
    read: () => inner.read(),
    async compareAndSet(expected, next) {
      const replaced = await inner.compareAndSet(expected, next);
      if (replaced) {
        writes.push(next);
      }
      return replaced;
    },
    ...(follow && inner.subscribe ? { subscribe: inner.subscribe.bind(inner) } : {})
  };
  return { store, writes, stored: async () => (await inner.read()) as AuthFnSessionHintRecord | null };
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

async function seed(store: AuthFnSessionHintStore, actorId: string, sessionId: string, authority = EU) {
  const ok = await store.compareAndSet(0, {
    revision: 1,
    hint: { v: 1, authority, actorId, sessionId, validatedAt: NOW - 60_000, expiresAt: NOW + 60_000 }
  });
  expect(ok).toBe(true);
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
      }
    });
    expect(JSON.stringify(await stored())).not.toMatch(/@example\.com|bearer|scope|methods|Email/);
  });

  it('restores only hints the host policy approves: by default of the current authority and unexpired', async () => {
    const cases: Array<[string, (store: AuthFnSessionHintStore) => Promise<void>, Partial<AuthFnRestorableSessionOptions>, string]> = [
      ['another authority', (store) => seed(store, 'user-a', 'session-a', US), {}, 'restoring'],
      ['an expired hint', (store) => store.compareAndSet(0, {
        revision: 1,
        hint: { v: 1, authority: EU, actorId: 'user-a', sessionId: 'session-a', validatedAt: 0, expiresAt: NOW - 1 }
      }).then(() => undefined), {}, 'restoring'],
      ['restore: false', (store) => seed(store, 'user-a', 'session-a'), { restore: false }, 'restoring'],
      ['a policy that accepts another authority', (store) => seed(store, 'user-a', 'session-a', US), {
        restore: (hint, context) => hint.authority === US && context.authority === EU
      }, 'tentative'],
      ['a malformed record', (store) => store.compareAndSet(0, {
        revision: 1,
        hint: { v: 1, authority: EU, actorId: 'user-a', sessionId: 'session-a', validatedAt: 'yesterday' }
      } as unknown as AuthFnSessionHintRecord).then(() => undefined), {}, 'restoring']
    ];
    for (const [label, prepare, options, expected] of cases) {
      const { store } = recordingStore();
      await prepare(store);
      const authority = fakeAuthority();
      const { session } = tab({ fetchSession: authority.fetchSession, store, ...options });
      void session.start();
      await settle();
      expect(session.getState().status, label).toBe(expected);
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
    expect(await stored()).toEqual({ revision: 2, hint: null });
    expect(statuses).not.toContain('authenticated:user-a');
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
    expect(await stored()).toEqual({ revision: 2, hint: null });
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
    expect((await stored())?.hint?.authority).toBe(EU);

    authority.last().resolve(answer(userSession('user-a', 'session-a-us')));
    await settle();
    expect(session.getState()).toMatchObject({ status: 'authenticated', authority: US });
    expect(await stored()).toMatchObject({ revision: 2, hint: { authority: US, sessionId: 'session-a-us' } });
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
    expect(await shared.read()).toMatchObject({ hint: { actorId: 'user-b', sessionId: 'session-b' } });
  });

  it('keeps the authority answer in memory when the store fails, and reports the failure', async () => {
    const onError = vi.fn();
    const failing: AuthFnSessionHintStore = {
      read: () => Promise.reject(new Error('test read failure')),
      compareAndSet: () => Promise.reject(new Error('test write failure'))
    };
    const authority = fakeAuthority();
    const { session } = tab({ fetchSession: authority.fetchSession, store: failing, onError });

    void session.start();
    await settle();
    expect(session.getState().status).toBe('restoring');
    authority.last().resolve(answer(userSession('user-a', 'session-a')));
    await settle();
    expect(session.getState().status).toBe('authenticated');
    expect(onError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      'test read failure',
      'test write failure'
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
    await shared.compareAndSet(1, { revision: 2, hint: null });
    await settle();

    expect(statuses.at(-1)).toBe('disposed');
    expect(session.getState().status).toBe('disposed');
    expect(writes).toEqual([]);
    expect(await session.refresh()).toMatchObject({ status: 'disposed' });
    expect(authority.calls).toHaveLength(1);
  });

  it('does not downgrade a session the host signed in before start', async () => {
    const { store } = recordingStore();
    await seed(store, 'user-a', 'session-a');
    const authority = fakeAuthority();
    const { session, statuses } = tab({ fetchSession: authority.fetchSession, store });
    await session.signedIn(userSession('user-b', 'session-b'));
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

describe('createIndexedDbSessionHintStore', () => {
  it('compares revisions in one transaction and announces writes to the other tabs', async () => {
    const indexedDB = new IDBFactory();
    const storeA = createIndexedDbSessionHintStore({ indexedDB });
    const storeB = createIndexedDbSessionHintStore({ indexedDB });
    const authorityA = fakeAuthority();
    const tabA = tab({ fetchSession: authorityA.fetchSession, store: storeA });
    const tabB = tab({ fetchSession: fakeAuthority().fetchSession, store: storeB });

    expect(await storeA.compareAndSet(1, { revision: 2, hint: null })).toBe(false);
    await tabA.session.signedIn(userSession('user-a', 'session-a'));
    expect(await storeB.read()).toMatchObject({ revision: 1, hint: { actorId: 'user-a' } });
    expect(await storeB.compareAndSet(0, { revision: 1, hint: null })).toBe(false);

    await tabB.session.signedIn(userSession('user-a', 'session-a'));
    await tabB.session.signedOut();
    await vi.waitFor(() => expect(tabA.session.getState()).toMatchObject({ status: 'signed-out', cause: 'storage' }));
    expect(authorityA.calls).toHaveLength(0);
    tabA.session.dispose();
    tabB.session.dispose();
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
    if (!signUp.ok) {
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
});
