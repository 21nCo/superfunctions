import { createAuthFnClient, type AuthFnSession } from '@authfn/client';
import { get } from 'svelte/store';
import { describe, expect, it } from 'vitest';
import { createAuthFnSessionsStore, type AuthFnSessionsStore } from '../index.js';

type Reply = { status?: number; body: unknown };

const session = (id: string, extra: Partial<AuthFnSession> = {}): AuthFnSession => ({
  id,
  type: 'session',
  subject: { actorId: 'user_1', actorType: 'user' },
  actorType: 'user',
  actorId: 'user_1',
  resourceIds: [],
  methods: ['password'],
  ...extra
});
const ok = (data: unknown): Reply => ({ body: { ok: true, data, requestId: 'req_test' } });
const list = (ids: string[], currentSessionId?: string): Reply =>
  ok({ sessions: ids.map((id) => session(id)), currentSessionId });
const revoked = (sessionId: string, value = true): Reply => ok({ revoked: value, sessionId });
const failure = (code: string, status: number, retryable = false): Reply => ({
  status,
  body: { ok: false, error: { code, message: 'Test failure', retryable }, requestId: 'req_test' }
});

/** The real client over a fake server whose replies each test settles by hand. */
function createHarness(options?: Parameters<typeof createAuthFnSessionsStore>[1]) {
  const requests: Array<{ call: string; reply(reply: Reply): void; drop(): void }> = [];
  const client = createAuthFnClient({
    baseUrl: 'https://auth.example.test/auth',
    fetch: (input, init) =>
      new Promise<Response>((resolve, reject) => {
        requests.push({
          call: `${init?.method} ${new URL(String(input)).pathname}`,
          reply: ({ status = 200, body }) => resolve(Response.json(body, { status })),
          drop: () => reject(new TypeError('connection lost'))
        });
      })
  });
  const store = createAuthFnSessionsStore(client, options);
  const nextRequest = async (call: string) => {
    await expect.poll(() => requests[0]?.call).toBe(call);
    return requests.shift()!;
  };
  return {
    store,
    requests,
    listRequest: () => nextRequest('GET /auth/sessions'),
    revokeRequest: (id: string) => nextRequest(`POST /auth/sessions/${id}/revoke`)
  };
}

async function loadedHarness(ids: string[], currentSessionId?: string) {
  const harness = createHarness();
  (await harness.listRequest()).reply(list(ids, currentSessionId));
  await settled(harness.store);
  return harness;
}

const settled = (store: AuthFnSessionsStore) => expect.poll(() => get(store).loading).toBe(false);
const ids = (store: AuthFnSessionsStore) => get(store).sessions.map((view) => view.id);

function confirm(store: AuthFnSessionsStore, id: string): Promise<boolean> {
  store.requestRevoke(id);
  return store.confirmRevoke();
}

describe('@authfn/svelte sessions and devices store', () => {
  it('tells an empty result from one that has not loaded', async () => {
    const { store, listRequest } = createHarness();
    expect(get(store)).toMatchObject({ loading: true, loaded: false, sessions: [] });

    (await listRequest()).reply(list([]));
    await settled(store);
    expect(get(store)).toMatchObject({ loaded: true, sessions: [], signedOut: false, refreshError: null });
  });

  it('shows the current device first and device details only when supplied', async () => {
    const { store, listRequest } = createHarness({
      describeDevice: ({ id }) => (id === 'sess_phone' ? { name: 'Phone' } : undefined)
    });
    (await listRequest()).reply(ok({
      sessions: [
        session('sess_phone', { expiresAt: 'not a date' }),
        session('sess_here', { expiresAt: '2030-01-01T00:00:00.000Z' })
      ],
      currentSessionId: 'sess_here'
    }));
    await settled(store);

    expect(get(store).sessions).toEqual([
      { id: 'sess_here', current: true, methods: ['password'], expiresAt: new Date('2030-01-01T00:00:00.000Z'), revoking: false },
      { id: 'sess_phone', current: false, methods: ['password'], expiresAt: null, device: { name: 'Phone' }, revoking: false }
    ]);
  });

  it('sends a revocation only once it is confirmed, then reloads the list', async () => {
    const { store, requests, listRequest, revokeRequest } = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');

    store.requestRevoke('sess_other');
    expect(get(store).confirming?.id).toBe('sess_other');
    store.cancelRevoke();
    expect(get(store).confirming).toBeNull();
    expect(await store.confirmRevoke()).toBe(false);
    store.requestRevoke('sess_unknown');
    expect(get(store).confirming).toBeNull();
    expect(requests).toEqual([]);

    const result = confirm(store, 'sess_other');
    expect(get(store).sessions[1]).toMatchObject({ id: 'sess_other', revoking: true });
    store.requestRevoke('sess_other');
    expect(await store.confirmRevoke()).toBe(false);

    (await revokeRequest('sess_other')).reply(revoked('sess_other'));
    const reload = await listRequest();
    expect(ids(store)).toEqual(['sess_here']);
    reload.reply(list(['sess_here', 'sess_new'], 'sess_here'));

    expect(await result).toBe(true);
    expect(ids(store)).toEqual(['sess_here', 'sess_new']);
    expect(requests).toEqual([]);
  });

  it('keeps a session the server says it did not revoke', async () => {
    const { store, listRequest, revokeRequest } = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');
    const result = confirm(store, 'sess_here');
    (await revokeRequest('sess_here')).reply(revoked('sess_here', false));
    (await listRequest()).reply(list(['sess_here', 'sess_other'], 'sess_here'));

    expect(await result).toBe(false);
    expect(get(store).signedOut).toBe(false);
    expect(ids(store)).toEqual(['sess_here', 'sess_other']);
  });

  it('signs this device out only once the server no longer accepts its session', async () => {
    const { store, requests, listRequest, revokeRequest } = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');
    const other = confirm(store, 'sess_other');
    const otherRequest = await revokeRequest('sess_other');
    const current = confirm(store, 'sess_here');
    expect(get(store).signedOut).toBe(false);

    (await revokeRequest('sess_here')).reply(revoked('sess_here'));
    const recheck = await listRequest();
    expect(get(store).signedOut).toBe(false);
    recheck.reply(failure('AUTHFN_UNAUTHENTICATED', 401));
    expect(await current).toBe(true);
    const signedOut = { signedOut: true, sessions: [], loading: false, refreshError: null, revokeError: null };
    expect(get(store)).toMatchObject(signedOut);

    otherRequest.reply(failure('AUTHFN_INTERNAL_ERROR', 500));
    expect(await other).toBe(false);
    expect(get(store)).toMatchObject(signedOut);
    expect(requests).toEqual([]);

    const again = store.refresh();
    (await listRequest()).reply(list(['sess_next'], 'sess_next'));
    await again;
    expect(get(store)).toMatchObject({ signedOut: false, sessions: [{ id: 'sess_next', current: true }] });
  });

  it.each(['AUTHFN_UNAUTHENTICATED', 'AUTHFN_SESSION_EXPIRED', 'AUTHFN_SESSION_REVOKED'])(
    'treats %s from either call as signed out',
    async (code) => {
      const refreshed = await loadedHarness(['sess_here'], 'sess_here');
      const refresh = refreshed.store.refresh();
      (await refreshed.listRequest()).reply(failure(code, 401));
      await refresh;
      expect(get(refreshed.store)).toMatchObject({ signedOut: true, sessions: [], refreshError: null });

      const revoking = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');
      const revoke = confirm(revoking.store, 'sess_other');
      (await revoking.revokeRequest('sess_other')).reply(failure(code, 401));
      (await revoking.listRequest()).reply(failure(code, 401));
      expect(await revoke).toBe(false);
      expect(get(revoking.store)).toMatchObject({ signedOut: true, sessions: [], revokeError: null });
    }
  );

  it('ignores an older refresh that answers after a newer one', async () => {
    const { store, listRequest } = await loadedHarness(['sess_here'], 'sess_here');
    const older = store.refresh();
    const olderRequest = await listRequest();
    const newer = store.refresh();
    (await listRequest()).reply(list(['sess_here', 'sess_new'], 'sess_here'));
    await newer;

    olderRequest.reply(list(['sess_stale'], 'sess_stale'));
    await older;
    expect(ids(store)).toEqual(['sess_here', 'sess_new']);
  });

  it('does not bring a revoked session back from a refresh sent before the revocation', async () => {
    const { store, listRequest, revokeRequest } = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');
    const stale = store.refresh();
    const staleRequest = await listRequest();
    const result = confirm(store, 'sess_other');
    (await revokeRequest('sess_other')).reply(revoked('sess_other'));
    const reload = await listRequest();

    staleRequest.reply(list(['sess_here', 'sess_other'], 'sess_here'));
    await stale;
    expect(ids(store)).toEqual(['sess_here']);

    reload.drop();
    expect(await result).toBe(true);
    expect(ids(store)).toEqual(['sess_here']);
    expect(get(store).refreshError).toMatchObject({ code: 'AUTHFN_NETWORK_ERROR', retryable: true });
  });

  it('drops a confirmation when a refresh no longer lists its session', async () => {
    const { store, listRequest } = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');
    store.requestRevoke('sess_other');
    const refresh = store.refresh();
    (await listRequest()).reply(list(['sess_here'], 'sess_here'));
    await refresh;

    expect(get(store).confirming).toBeNull();
    expect(await store.confirmRevoke()).toBe(false);
  });

  it('keeps the list after a failed refresh and recovers on the next one', async () => {
    const { store, listRequest } = await loadedHarness(['sess_here'], 'sess_here');
    const failed = store.refresh();
    (await listRequest()).drop();
    await failed;
    expect(get(store).refreshError).toMatchObject({ code: 'AUTHFN_NETWORK_ERROR', retryable: true });
    expect(ids(store)).toEqual(['sess_here']);

    const retried = store.refresh();
    (await listRequest()).reply(list(['sess_here', 'sess_new'], 'sess_here'));
    await retried;
    expect(get(store)).toMatchObject({ loading: false, refreshError: null });
    expect(ids(store)).toEqual(['sess_here', 'sess_new']);
  });

  it('keeps the session after a failed revocation so it can be tried again', async () => {
    const { store, listRequest, revokeRequest } = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');
    const failed = confirm(store, 'sess_other');
    (await revokeRequest('sess_other')).reply(failure('AUTHFN_INTERNAL_ERROR', 500, true));
    expect(await failed).toBe(false);
    expect(get(store).revokeError).toMatchObject({ sessionId: 'sess_other', error: { code: 'AUTHFN_INTERNAL_ERROR' } });
    expect(get(store).sessions[1]).toMatchObject({ id: 'sess_other', revoking: false });

    const retried = confirm(store, 'sess_other');
    expect(get(store).revokeError).toBeNull();
    (await revokeRequest('sess_other')).reply(revoked('sess_other'));
    (await listRequest()).reply(list(['sess_here'], 'sess_here'));
    expect(await retried).toBe(true);
  });

  it('reloads the list when the session to revoke is already gone', async () => {
    const { store, listRequest, revokeRequest } = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');
    const result = confirm(store, 'sess_other');
    (await revokeRequest('sess_other')).reply(failure('AUTHFN_NOT_FOUND', 404));
    (await listRequest()).reply(list(['sess_here'], 'sess_here'));

    expect(await result).toBe(false);
    expect(ids(store)).toEqual(['sess_here']);
    expect(get(store).revokeError).toBeNull();
  });

  it('stays signed in when another tab signed in again before the shown session was revoked', async () => {
    const { store, listRequest, revokeRequest } = await loadedHarness(['sess_old'], 'sess_old');
    const result = confirm(store, 'sess_old');
    (await revokeRequest('sess_old')).reply(revoked('sess_old'));
    (await listRequest()).reply(list(['sess_new'], 'sess_new'));

    expect(await result).toBe(true);
    expect(get(store)).toMatchObject({ signedOut: false, sessions: [{ id: 'sess_new', current: true }] });
  });

  it('keeps a newer sign-in when an older revocation fails with a sign-out error', async () => {
    const { store, listRequest, revokeRequest } = await loadedHarness(['sess_old', 'sess_other'], 'sess_old');
    const result = confirm(store, 'sess_other');
    const late = await revokeRequest('sess_other');
    const refresh = store.refresh();
    (await listRequest()).reply(list(['sess_new', 'sess_other'], 'sess_new'));
    await refresh;

    late.reply(failure('AUTHFN_SESSION_REVOKED', 401));
    (await listRequest()).reply(list(['sess_new', 'sess_other'], 'sess_new'));
    expect(await result).toBe(false);
    expect(get(store)).toMatchObject({
      signedOut: false,
      sessions: [{ id: 'sess_new', current: true }, { id: 'sess_other', revoking: false }],
      revokeError: { sessionId: 'sess_other', error: { code: 'AUTHFN_SESSION_REVOKED' } }
    });
  });

  it('reports no revocation error for a session that is no longer listed', async () => {
    const { store, listRequest, revokeRequest } = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');
    const result = confirm(store, 'sess_other');
    const late = await revokeRequest('sess_other');
    const refresh = store.refresh();
    (await listRequest()).reply(list(['sess_here'], 'sess_here'));
    await refresh;

    late.reply(failure('AUTHFN_INTERNAL_ERROR', 500, true));
    expect(await result).toBe(false);
    expect(get(store).revokeError).toBeNull();
  });

  it('can retry when the check after revoking the current session fails', async () => {
    const { store, listRequest, revokeRequest } = await loadedHarness(['sess_here'], 'sess_here');
    const result = confirm(store, 'sess_here');
    (await revokeRequest('sess_here')).reply(revoked('sess_here'));
    (await listRequest()).drop();
    expect(await result).toBe(true);
    expect(get(store)).toMatchObject({ signedOut: false, sessions: [], refreshError: { retryable: true } });

    const retried = store.refresh();
    (await listRequest()).reply(failure('AUTHFN_UNAUTHENTICATED', 401));
    await retried;
    expect(get(store)).toMatchObject({ signedOut: true, refreshError: null });
  });

  it('does not count a success for another session as this revocation', async () => {
    const { store, listRequest, revokeRequest } = await loadedHarness(['sess_here', 'sess_other'], 'sess_here');
    const result = confirm(store, 'sess_other');
    (await revokeRequest('sess_other')).reply(revoked('sess_unrelated'));
    const reload = await listRequest();
    expect(ids(store)).toEqual(['sess_here', 'sess_other']);
    reload.reply(list(['sess_here', 'sess_other'], 'sess_here'));
    expect(await result).toBe(false);
  });

  it.each([
    ['no list', {}],
    ['a list of something else', { sessions: [{}] }],
    ['a current session that is a number', { sessions: [session('sess_other')], currentSessionId: 42 }],
    ['a current session that is null', { sessions: [session('sess_other')], currentSessionId: null }]
  ])('keeps the last sessions and recovers after a success with %s', async (_name, data) => {
    const { store, listRequest } = await loadedHarness(['sess_here'], 'sess_here');
    const invalid = store.refresh();
    (await listRequest()).reply(ok(data));
    await invalid;
    expect(get(store)).toMatchObject({ loading: false, refreshError: { code: 'AUTHFN_INTERNAL_ERROR', retryable: true } });
    expect(ids(store)).toEqual(['sess_here']);

    const retried = store.refresh();
    (await listRequest()).reply(list(['sess_here', 'sess_new'], 'sess_here'));
    await retried;
    expect(get(store).refreshError).toBeNull();
    expect(ids(store)).toEqual(['sess_here', 'sess_new']);
  });

  describe('when a revocation succeeds after this device was signed out', () => {
    /** Leaves the revocation of `sess_other` unanswered while the screen turns to signed out. */
    async function signedOutHarness() {
      const harness = await loadedHarness(['sess_old', 'sess_other'], 'sess_old');
      const result = confirm(harness.store, 'sess_other');
      const late = await harness.revokeRequest('sess_other');
      const refresh = harness.store.refresh();
      (await harness.listRequest()).reply(failure('AUTHFN_SESSION_EXPIRED', 401));
      await refresh;
      expect(get(harness.store).signedOut).toBe(true);
      return { ...harness, result, late };
    }

    it('stays signed out without another request', async () => {
      const { store, requests, result, late } = await signedOutHarness();
      late.reply(revoked('sess_other'));
      expect(await result).toBe(true);
      expect(get(store)).toMatchObject({ signedOut: true, loading: false, sessions: [] });
      expect(requests).toEqual([]);
    });

    it('drops the session from the list of a newer sign-in', async () => {
      const { store, listRequest, result, late } = await signedOutHarness();
      const again = store.refresh();
      (await listRequest()).reply(list(['sess_new', 'sess_other'], 'sess_new'));
      await again;
      store.requestRevoke('sess_other');

      late.reply(revoked('sess_other'));
      const reload = await listRequest();
      expect(ids(store)).toEqual(['sess_new']);
      reload.drop();
      expect(await result).toBe(true);
      expect(ids(store)).toEqual(['sess_new']);
      expect(await store.confirmRevoke()).toBe(false);
    });

    it('replaces a list request of a newer sign-in that may still contain the session', async () => {
      const { store, listRequest, result, late } = await signedOutHarness();
      const again = store.refresh();
      const stale = await listRequest();
      late.reply(revoked('sess_other'));
      const reload = await listRequest();

      stale.reply(list(['sess_new', 'sess_other'], 'sess_new'));
      await again;
      reload.reply(list(['sess_new'], 'sess_new'));
      expect(await result).toBe(true);
      expect(get(store)).toMatchObject({ signedOut: false, loading: false });
      expect(ids(store)).toEqual(['sess_new']);
    });
  });

  it.each([
    ['an object that cannot become a date', { toString: null, valueOf: null }],
    ['null', null]
  ])('shows no expiry when the server sends %s', async (_name, expiresAt) => {
    const { store, listRequest } = createHarness();
    (await listRequest()).reply(ok({ sessions: [{ ...session('sess_here'), expiresAt }], currentSessionId: 'sess_here' }));
    await settled(store);
    expect(get(store)).toMatchObject({ loaded: true, refreshError: null, sessions: [{ id: 'sess_here', expiresAt: null }] });
  });
});
