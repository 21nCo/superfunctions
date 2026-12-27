import { createAuthFnClient, type AuthFnSession, type AuthFnSignInOptions, type AuthFnSignInState } from '@authfn/client';
import { get } from 'svelte/store';
import { describe, expect, it, vi } from 'vitest';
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
const failure = (code: string, status: number, details?: Record<string, unknown>) =>
  Response.json({
    ok: false,
    error: { code, retryable: false, message: 'Test failure', details },
    requestId: 'test-request'
  }, { status });

function createHarness(redirect?: AuthFnSignInOptions['onRedirect']) {
  const replies: Response[] = [];
  const onRedirect = vi.fn(redirect);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const response = replies.shift();
    if (!response) throw new Error('Missing test response');
    return response;
  });
  const client = createAuthFnClient({ baseUrl: 'https://auth.example.test/auth', fetch });
  return {
    store: createAuthFnSignInStore(client, { onRedirect }),
    onRedirect,
    replies,
    requests: () => fetch.mock.calls.map(([input, init]) => ({
      path: new URL(String(input)).pathname,
      body: JSON.parse(String(init?.body))
    }))
  };
}

async function openEmailCode({ store, replies }: ReturnType<typeof createHarness>) {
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
      failure('AUTHFN_2FA_INVALID_CODE', 400),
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

  it('starts over when switching methods and discards the pending second factor', async () => {
    const { store, replies, requests } = createHarness();
    replies.push(failure('AUTHFN_2FA_REQUIRED', 401, { challengeId }));
    await store.submitPassword(credentials);

    store.selectMethod('email-otp');
    await store.submitTwoFactorCode(code);
    expect(requests()).toHaveLength(1);
    expect(get(store)).toEqual({ step: 'email', pending: false, error: null });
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
