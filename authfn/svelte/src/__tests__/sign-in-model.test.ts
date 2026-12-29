import { createAuthFnClient, createAuthFnRegionalClient, createAuthFnSignInModel, type AuthFnSession, type AuthFnSignInOptions, type AuthFnSignInState } from '@authfn/client';
import { get } from 'svelte/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthFnSignInStore } from '../index.js';

const email = 'test-user@example.test';
const credentials = { email, password: 'test-password' };
const code = '001234';
const challengeId = 'test-challenge';
const session: AuthFnSession = {
  id: 'test-session',
  type: 'session',
  subject: { actorId: 'test-user', actorType: 'user' },
  actorId: 'test-user',
  actorType: 'user',
  resourceIds: [],
  methods: ['password']
};

const success = (data: unknown) => Response.json({ ok: true, data, requestId: 'test-request' });
const failure = (code: string, status: number, details?: Record<string, unknown> | null) =>
  Response.json({
    ok: false,
    error: { code, retryable: false, message: 'Test failure', details },
    requestId: 'test-request'
  }, { status });

function createTransport() {
  const replies: Response[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const response = replies.shift();
    if (!response) throw new Error('Missing test response');
    return response;
  });
  return { fetch, replies };
}

function createHarness(redirect?: AuthFnSignInOptions['onRedirect']) {
  const { fetch, replies } = createTransport();
  const onRedirect = vi.fn(redirect);
  const client = createAuthFnClient({ baseUrl: 'https://auth.example.test/auth', fetch });
  return {
    client,
    store: createAuthFnSignInStore(client, { onRedirect }),
    onRedirect,
    replies,
    requests: () => fetch.mock.calls.map(([input, init]) => ({
      path: new URL(String(input)).pathname,
      body: JSON.parse(String(init?.body))
    }))
  };
}

async function openEmailCode({ store, replies }: Pick<ReturnType<typeof createHarness>, 'store' | 'replies'>) {
  store.selectMethod('email-otp');
  replies.push(success({ sent: true }));
  await store.requestEmailCode(email);
}

describe('@authfn/svelte sign-in store', () => {
  it('reports invalid credentials on the password step and permits a retry', async () => {
    const { store, replies, onRedirect } = createHarness();
    replies.push(failure('AUTHFN_INVALID_CREDENTIALS', 401), success({ session }));

    await store.submitPassword(credentials);
    expect(get(store)).toEqual({ step: 'password', pending: false, error: 'invalid-credentials' });
    expect(onRedirect).not.toHaveBeenCalled();
    await store.submitPassword(credentials);
    expect(get(store)).toEqual({ step: 'signed-in', pending: false, error: null });
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(session);
  });

  it('reports an expired email code and resends to the same address', async () => {
    const harness = createHarness();
    const { store, replies, requests, onRedirect } = harness;
    await openEmailCode(harness);
    replies.push(failure('AUTHFN_OTP_EXPIRED', 400), success({ sent: true }), success({ session }));

    await store.submitEmailCode(code);
    expect(get(store)).toEqual({ step: 'email-code', pending: false, error: 'expired-email-code' });
    expect(onRedirect).not.toHaveBeenCalled();
    await store.resendEmailCode();
    expect(get(store)).toEqual({ step: 'email-code', pending: false, error: null });
    await store.submitEmailCode(code);
    expect(requests()).toEqual([
      { path: '/auth/otp/send', body: { email, purpose: 'sign-in' } },
      { path: '/auth/otp/verify', body: { email, code, purpose: 'sign-in' } },
      { path: '/auth/otp/send', body: { email, purpose: 'sign-in' } },
      { path: '/auth/otp/verify', body: { email, code, purpose: 'sign-in' } }
    ]);
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(session);
  });

  it.each(['password', 'email-otp'] as const)('completes the second factor after %s', async (method) => {
    const harness = createHarness();
    const { store, replies, requests, onRedirect } = harness;
    if (method === 'email-otp') await openEmailCode(harness);
    const completedSession = { ...session, methods: [method, 'two-factor'] };
    replies.push(
      failure('AUTHFN_2FA_REQUIRED', 401, { challengeId, primaryMethod: method }),
      failure('AUTHFN_2FA_INVALID_CODE', 400, { userId: session.actorId }),
      success({ twoFactorSatisfied: true, session: completedSession })
    );

    if (method === 'password') await store.submitPassword(credentials);
    else await store.submitEmailCode(code);
    expect(get(store)).toEqual({ step: 'two-factor', pending: false, error: null });
    expect(onRedirect).not.toHaveBeenCalled();

    await store.submitTwoFactorCode(code);
    expect(get(store)).toEqual({ step: 'two-factor', pending: false, error: 'invalid-two-factor-code' });
    expect(onRedirect).not.toHaveBeenCalled();
    await store.submitTwoFactorCode('test-recovery-code');
    expect(requests().slice(-2)).toEqual([
      { path: '/auth/2fa/challenge', body: { challengeId, code } },
      { path: '/auth/2fa/challenge', body: { challengeId, code: 'test-recovery-code' } }
    ]);
    expect(get(store)).toEqual({ step: 'signed-in', pending: false, error: null });
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(completedSession);
  });

  it.each([
    { method: 'password', primaryStep: 'password', errorCode: 'AUTHFN_2FA_INVALID_CODE', status: 400 },
    { method: 'email-otp', primaryStep: 'email', errorCode: 'AUTHFN_NOT_FOUND', status: 404 }
  ])('restarts $method when the second-factor challenge can no longer be completed', async ({
    method, primaryStep, errorCode, status
  }) => {
    const harness = createHarness();
    const { store, replies, requests, onRedirect } = harness;
    if (method === 'email-otp') await openEmailCode(harness);
    replies.push(failure('AUTHFN_2FA_REQUIRED', 401, { challengeId }));
    if (method === 'password') await store.submitPassword(credentials);
    else await store.submitEmailCode(code);
    replies.push(failure(errorCode, status, { challengeId }));

    await store.submitTwoFactorCode(code);
    expect(get(store)).toEqual({ step: primaryStep, pending: false, error: 'two-factor-restart-required' });
    await store.submitTwoFactorCode(code);
    expect(requests().filter(({ path }) => path === '/auth/2fa/challenge')).toHaveLength(1);
    expect(onRedirect).not.toHaveBeenCalled();

    if (method === 'password') {
      replies.push(success({ session }));
      await store.submitPassword(credentials);
    } else {
      replies.push(success({ sent: true }));
      await store.requestEmailCode(email);
      expect(get(store)).toEqual({ step: 'email-code', pending: false, error: null });
      replies.push(success({ session }));
      await store.submitEmailCode(code);
    }
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(session);
  });

  describe.each([
    { server: 'TypeScript', expiresAt: '2026-03-22T00:05:00.000Z', wrongCode: { userId: session.actorId } },
    { server: 'Python', expiresAt: '2026-03-22T00:05:00+00:00', wrongCode: null }
  ])('with the $server server', ({ expiresAt, wrongCode }) => {
    const minutesFromExpiry = (minutes: number) => new Date(Date.parse(expiresAt) + minutes * 60_000);
    afterEach(() => { vi.useRealTimers(); });

    it.each([
      { clock: 'a correct', atWrongCode: -4, atRefusal: 1 },
      { clock: 'a fast', atWrongCode: 60, atRefusal: 65 },
      { clock: 'a slow', atWrongCode: -65, atRefusal: -60 }
    ].flatMap((device) => [
      { ...device, method: 'password', primaryStep: 'password' },
      { ...device, method: 'email-otp', primaryStep: 'email' }
    ]))('retries a wrong code and restarts $method for an expired or used challenge on $clock device clock', async ({
      atWrongCode, atRefusal, method, primaryStep
    }) => {
      vi.useFakeTimers({ toFake: ['Date'], now: minutesFromExpiry(atWrongCode) });
      const harness = createHarness();
      const { store, replies, requests, onRedirect } = harness;
      if (method === 'email-otp') await openEmailCode(harness);
      replies.push(failure('AUTHFN_2FA_REQUIRED', 401, { challengeId, expiresAt }));
      if (method === 'password') await store.submitPassword(credentials);
      else await store.submitEmailCode(code);

      replies.push(failure('AUTHFN_2FA_INVALID_CODE', 400, wrongCode));
      await store.submitTwoFactorCode(code);
      expect(get(store)).toEqual({ step: 'two-factor', pending: false, error: 'invalid-two-factor-code' });

      vi.setSystemTime(minutesFromExpiry(atRefusal));
      replies.push(failure('AUTHFN_2FA_INVALID_CODE', 400, { challengeId }));
      await store.submitTwoFactorCode(code);
      expect(get(store)).toEqual({ step: primaryStep, pending: false, error: 'two-factor-restart-required' });
      expect(requests().filter(({ path }) => path === '/auth/2fa/challenge')).toHaveLength(2);
      expect(onRedirect).not.toHaveBeenCalled();
    });
  });

  it.each([
    { method: 'password', clientType: 'regional client' },
    { method: 'email-otp', clientType: 'regional client' },
    { method: 'password', clientType: 'app adapter' },
    { method: 'email-otp', clientType: 'app adapter' }
  ])(
    'completes the $method challenge in the issuing region through the $clientType',
    async ({ method, clientType }) => {
      const { fetch, replies } = createTransport();
      const client = createAuthFnRegionalClient({
        defaultRegionId: 'default',
        resolveBaseUrl: (region) => `https://${region}.example.test/auth`,
        storage: { get: async () => null, set: async () => {}, delete: async () => {} },
        clientOptions: { fetch }
      });
      let appSession: AuthFnSession | undefined;
      const completeTwoFactorChallenge = vi.fn<typeof client.completeTwoFactorChallenge>(async (input) => {
        await Promise.resolve(); // An adapter may run async work and pass a fresh input object.
        const result = await client.completeTwoFactorChallenge({ ...input });
        if (result.ok) appSession = result.data.session;
        return result;
      });
      const adapted = clientType === 'app adapter';
      let regionAtRedirect: string | undefined;
      let appSessionAtRedirect: AuthFnSession | undefined;
      const onRedirect = vi.fn(() => {
        regionAtRedirect = client.getCurrentRegionId();
        appSessionAtRedirect = appSession;
      });
      const store = createAuthFnSignInStore(adapted ? { ...client, completeTwoFactorChallenge } : client, { onRedirect });
      const initialRegion = () => success({ regionId: 'default', authority: 'default.example.test' });
      if (method === 'email-otp') {
        replies.push(initialRegion());
        await openEmailCode({ store, replies });
      }
      replies.push(
        initialRegion(),
        failure('AUTHFN_REGION_MISMATCH', 409, { regionId: 'issuing', authority: 'issuing.example.test' }),
        failure('AUTHFN_2FA_REQUIRED', 401, { challengeId }),
        failure('AUTHFN_2FA_INVALID_CODE', 400, { userId: session.actorId }),
        success({ twoFactorSatisfied: true, session })
      );

      if (method === 'password') await store.submitPassword(credentials);
      else await store.submitEmailCode(code);
      expect(get(store).step).toBe('two-factor');
      client.setCurrentRegionId('other');
      await store.submitTwoFactorCode(code);
      expect(get(store).error).toBe('invalid-two-factor-code');
      expect(client.getCurrentRegionId()).toBe('other');
      await store.submitTwoFactorCode(code);

      const challengeUrl = 'https://issuing.example.test/auth/2fa/challenge';
      expect(fetch.mock.calls.slice(-2).map(([url]) => String(url))).toEqual([challengeUrl, challengeUrl]);
      expect(get(store)).toEqual({ step: 'signed-in', pending: false, error: null });
      expect(onRedirect).toHaveBeenCalledExactlyOnceWith(session);
      expect(regionAtRedirect).toBe('issuing');
      if (adapted) {
        expect(completeTwoFactorChallenge.mock.calls).toEqual([[{ challengeId, code }], [{ challengeId, code }]]);
        expect(appSessionAtRedirect).toEqual(session);
      }
    }
  );

  it.each([
    { errorCode: 'AUTHFN_EMAIL_NOT_VERIFIED', status: 403, error: 'email-not-verified', step: 'password' },
    { errorCode: 'AUTHFN_RATE_LIMITED', status: 429, error: 'rate-limited', step: 'password' },
    { errorCode: 'AUTHFN_OTP_REPLAYED', status: 409, error: 'replayed-email-code', step: 'email-code' }
  ])('reports $errorCode as $error', async ({ errorCode, status, error, step }) => {
    const harness = createHarness();
    const { store, replies } = harness;
    if (step === 'email-code') await openEmailCode(harness);
    replies.push(failure(errorCode, status));

    if (step === 'email-code') await store.submitEmailCode(code);
    else await store.submitPassword(credentials);
    expect(get(store)).toEqual({ step, pending: false, error });
  });

  it('blocks overlapping submissions and method changes through the redirect', async () => {
    let finishRedirect!: () => void;
    const redirect = new Promise<void>((resolve) => { finishRedirect = resolve; });
    const { store, replies, requests, onRedirect } = createHarness(() => redirect);
    replies.push(success({ session }));
    const snapshots: AuthFnSignInState[] = [];
    const unsubscribe = store.subscribe((snapshot) => snapshots.push(snapshot));

    const first = store.submitPassword(credentials);
    expect(get(store).pending).toBe(true);
    await store.submitPassword(credentials);
    store.selectMethod('email-otp');
    await store.requestEmailCode(email);
    await expect.poll(() => onRedirect.mock.calls.length).toBe(1);
    expect(get(store).pending).toBe(true);
    await store.submitPassword(credentials);
    finishRedirect();
    await first;
    unsubscribe();

    expect(snapshots.map(({ step, pending }) => [step, pending])).toEqual([
      ['password', false], ['password', true], ['signed-in', false]
    ]);
    expect(requests()).toEqual([{ path: '/auth/sign-in/password', body: credentials }]);
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(session);
  });

  it('ignores duplicate sends and verifies while an email-code request is pending', async () => {
    const { store, replies, requests, onRedirect } = createHarness();
    store.selectMethod('email-otp');
    replies.push(success({ sent: true }), success({ session }));

    await Promise.all([store.requestEmailCode(email), store.requestEmailCode(email)]);
    await Promise.all([store.submitEmailCode(code), store.submitEmailCode(code)]);
    expect(requests().map(({ path }) => path)).toEqual(['/auth/otp/send', '/auth/otp/verify']);
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(session);
  });

  it('delivers each model snapshot in order when a subscriber submits the email code', async () => {
    const { client, replies, requests, onRedirect } = createHarness();
    const model = createAuthFnSignInModel(client, { onRedirect });
    const snapshots: AuthFnSignInState[] = [];
    let submission: Promise<void> | undefined;
    model.selectMethod('email-otp');
    model.subscribe(({ step, pending }) => {
      if (step === 'email-code' && !pending) submission = model.submitEmailCode(code);
    });
    model.subscribe((snapshot) => snapshots.push(snapshot));
    replies.push(success({ sent: true }), success({ session }));

    await model.requestEmailCode(email);
    await submission;

    expect(snapshots.map(({ step, pending }) => [step, pending])).toEqual([
      ['email', true], ['email-code', false], ['email-code', true], ['signed-in', false]
    ]);
    expect(requests().map(({ path }) => path)).toEqual(['/auth/otp/send', '/auth/otp/verify']);
  });

  it('starts over when switching methods and discards the pending second factor', async () => {
    const { store, replies, requests } = createHarness();
    replies.push(failure('AUTHFN_2FA_REQUIRED', 401, { challengeId }));
    await store.submitPassword(credentials);

    store.selectMethod('email-otp');
    await store.submitTwoFactorCode(code);
    expect(requests()).toHaveLength(1);
    expect(get(store)).toEqual({ step: 'email', pending: false, error: null });
  });

  it('clears a primary-step error without republishing when a subscriber reselects that method', async () => {
    const { client, onRedirect } = createHarness();
    const model = createAuthFnSignInModel(client, { onRedirect });
    await model.submitPassword({ email, password: '' });
    const subscriber = vi.fn(() => {
      if (subscriber.mock.calls.length < 3) model.selectMethod('password');
    });
    model.subscribe(subscriber);

    model.selectMethod('password');

    expect(subscriber).toHaveBeenCalledExactlyOnceWith({ step: 'password', pending: false, error: null });
  });

  it('keeps incomplete input local', async () => {
    const harness = createHarness();
    const { store, requests } = harness;
    await store.submitPassword({ email: '', password: credentials.password });
    expect(get(store).error).toBe('invalid-email');
    await store.submitPassword({ email, password: '' });
    expect(get(store).error).toBe('missing-password');
    expect(requests()).toHaveLength(0);

    await openEmailCode(harness);
    await store.submitEmailCode(' ');
    expect(get(store).error).toBe('missing-code');
    expect(requests()).toHaveLength(1);
  });

  it('does not enter a challenge or redirect without the required response data', async () => {
    const harness = createHarness();
    const { store, replies, onRedirect } = harness;
    replies.push(failure('AUTHFN_2FA_REQUIRED', 401, { challengeId: 123 }));
    await store.submitPassword(credentials);
    expect(get(store)).toEqual({ step: 'password', pending: false, error: 'request-failed' });

    await openEmailCode(harness);
    replies.push(success({ verified: true }));
    await store.submitEmailCode(code);
    expect(get(store)).toEqual({ step: 'email-code', pending: false, error: 'request-failed' });
    expect(onRedirect).not.toHaveBeenCalled();
  });

  it('keeps sign-in completed when the redirect callback fails', async () => {
    const { store, replies, requests } = createHarness(async () => { throw new Error('test redirect failure'); });
    replies.push(success({ session }));
    await store.submitPassword(credentials);
    await store.submitPassword(credentials);
    expect(get(store)).toEqual({ step: 'signed-in', pending: false, error: 'redirect-failed' });
    expect(requests()).toHaveLength(1);
  });
});
