import { describe, expect, it, vi } from 'vitest';
import {
  createAuthFnClient,
  createAuthFnPasswordChangeModel,
  createAuthFnPasswordResetModel,
  type AuthFnPasswordOptions
} from '@authfn/client';

vi.mock('svelte', () => { throw new Error('Password models must run without Svelte'); });
vi.mock('svelte/store', () => { throw new Error('Password models must run without Svelte stores'); });
vi.mock('@uifn/components-svelte', () => { throw new Error('Password models must run without UIfn'); });

const email = 'test-user@example.test';
const code = '001234';
const passwords = { currentPassword: 'test-old-password', newPassword: ' test-new-password ' };
const resetInput = { code, newPassword: passwords.newPassword };

function envelope(data: unknown) {
  return Response.json({ ok: true, requestId: 'test-request', data });
}

function refusal(errorCode: string, status = 400, details?: Record<string, unknown>) {
  return Response.json({
    ok: false,
    requestId: 'test-request',
    error: { code: errorCode, message: `Refused ${email} ${code} ${passwords.newPassword}`, retryable: false, details }
  }, { status });
}

function fixture(complete?: AuthFnPasswordOptions['onComplete']) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createAuthFnClient({
    baseUrl: 'https://auth.example.test/auth',
    cookieAccessor: () => 'authfn.csrf=test-csrf',
    fetch
  });
  const onComplete = vi.fn(complete);
  return { fetch, client, onComplete, options: { onComplete } };
}

function requests(fetch: ReturnType<typeof fixture>['fetch']) {
  return fetch.mock.calls.map(([url, init]) => new Request(url, init));
}

describe('headless password reset', () => {
  it('requests a code, retries with a new code after expiry, and hands off after confirmation', async () => {
    const { client, fetch, options, onComplete } = fixture();
    const model = createAuthFnPasswordResetModel(client, options);
    const states = vi.fn();
    const unsubscribe = model.subscribe(states);
    const newCode = '002345';
    fetch.mockResolvedValueOnce(envelope({ sent: true, challengeId: 'test-challenge' }))
      .mockResolvedValueOnce(refusal('AUTHFN_OTP_EXPIRED'))
      .mockResolvedValueOnce(envelope({ sent: true }))
      .mockResolvedValueOnce(envelope({ passwordUpdated: true }));

    expect(model.getState()).toEqual({ step: 'email', pending: false, error: null });
    await model.requestCode(` ${email} `);
    expect(model.getState()).toEqual({ step: 'code', pending: false, error: null });
    await model.submitReset(resetInput);
    expect(model.getState()).toEqual({ step: 'code', pending: false, error: 'expired-code' });
    expect(onComplete).not.toHaveBeenCalled();

    await model.resendCode();
    expect(model.getState()).toEqual({ step: 'code', pending: false, error: null });
    await model.submitReset({ ...resetInput, code: ` ${newCode} ` });
    expect(model.getState()).toEqual({ step: 'complete', pending: false, error: null });
    expect(onComplete).toHaveBeenCalledExactlyOnceWith();
    expect(states).toHaveBeenCalledWith({ step: 'complete', pending: true, error: null });
    const snapshots = JSON.stringify(states.mock.calls);
    for (const secret of [email, code, newCode, passwords.newPassword, 'test-challenge']) {
      expect(snapshots).not.toContain(secret);
    }
    unsubscribe();

    await model.resendCode();
    await model.submitReset(resetInput);
    const sent = requests(fetch);
    expect(await Promise.all(sent.map(async (request) => [new URL(request.url).pathname, await request.json()]))).toEqual([
      ['/auth/password/reset/start', { email }],
      ['/auth/password/reset/complete', { email, ...resetInput }],
      ['/auth/password/reset/start', { email }],
      ['/auth/password/reset/complete', { email, ...resetInput, code: newCode }]
    ]);
  });

  it('validates form values and allows retry after a rejected code without sending another', async () => {
    const { client, fetch, options } = fixture();
    const model = createAuthFnPasswordResetModel(client, options);
    await model.requestCode(' ');
    expect(model.getState().error).toBe('invalid-email');
    await model.submitReset(resetInput);
    expect(fetch).not.toHaveBeenCalled();

    fetch.mockResolvedValueOnce(envelope({ sent: true }))
      .mockResolvedValueOnce(refusal('AUTHFN_OTP_INVALID'))
      .mockResolvedValueOnce(envelope({ passwordUpdated: true }));
    await model.requestCode(email);
    await model.submitReset({ ...resetInput, code: ' ' });
    expect(model.getState().error).toBe('missing-code');
    await model.submitReset({ ...resetInput, newPassword: '' });
    expect(model.getState().error).toBe('missing-new-password');
    expect(fetch).toHaveBeenCalledTimes(1);
    await model.submitReset(resetInput);
    expect(model.getState()).toEqual({ step: 'code', pending: false, error: 'invalid-code' });
    await model.submitReset({ ...resetInput, code: '002345' });
    expect(model.getState().step).toBe('complete');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('ignores a reset-start response that arrives after cancellation', async () => {
    const { client, fetch, options, onComplete } = fixture();
    const response = Promise.withResolvers<Response>();
    const dispatched = Promise.withResolvers<void>();
    fetch.mockImplementationOnce(() => {
      dispatched.resolve();
      return response.promise;
    });
    const model = createAuthFnPasswordResetModel(client, options);
    const pending = model.requestCode(email);
    await dispatched.promise;
    model.cancel();
    response.resolve(envelope({ sent: true }));
    await pending;
    await model.resendCode();
    expect(model.getState()).toEqual({ step: 'cancelled', pending: false, error: null });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
  });
});

describe('headless signed-in password change', () => {
  it('uses the signed-in change route with CSRF protection and retries incorrect credentials', async () => {
    const { client, fetch, options, onComplete } = fixture();
    const model = createAuthFnPasswordChangeModel(client, options);
    fetch.mockResolvedValueOnce(refusal('AUTHFN_INVALID_CREDENTIALS', 401))
      .mockResolvedValueOnce(envelope({ passwordUpdated: true }));

    await model.submitChange({ ...passwords, currentPassword: '' });
    expect(model.getState().error).toBe('missing-current-password');
    expect(fetch).not.toHaveBeenCalled();
    await model.submitChange({ ...passwords, currentPassword: 'test-wrong-password' });
    expect(model.getState()).toEqual({ step: 'password', pending: false, error: 'invalid-credentials' });
    expect(onComplete).not.toHaveBeenCalled();

    await model.submitChange(passwords);
    const [, request] = requests(fetch);
    expect(request.url).toBe('https://auth.example.test/auth/password/change');
    expect(request.method).toBe('POST');
    expect(request.credentials).toBe('include');
    expect(request.headers.get('x-authfn-csrf')).toBe('test-csrf');
    expect(await request.json()).toEqual(passwords);
    expect(model.getState()).toEqual({ step: 'complete', pending: false, error: null });
    expect(onComplete).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([
    { reply: () => refusal('AUTHFN_SESSION_EXPIRED', 401), error: 'session-required' },
    { reply: () => refusal('AUTHFN_VALIDATION_ERROR', 400), error: 'invalid-input' },
    { reply: () => refusal('AUTHFN_INTERNAL_ERROR', 500, { passwordMayHaveChanged: true }), error: 'update-unconfirmed' },
    { reply: () => envelope({}), error: 'update-unconfirmed' },
    { reply: () => Promise.reject(new Error(passwords.newPassword)), error: 'update-unconfirmed' }
  ])('reports $error without handing off', async ({ reply, error }) => {
    const { client, fetch, options, onComplete } = fixture();
    const model = createAuthFnPasswordChangeModel(client, options);
    fetch.mockImplementationOnce(async () => reply());
    await model.submitChange(passwords);
    expect(model.getState()).toEqual({ step: 'password', pending: false, error });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('allows one request in flight and suppresses a late success after cancellation', async () => {
    const { client, fetch, options, onComplete } = fixture();
    const model = createAuthFnPasswordChangeModel(client, options);
    const response = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(response.promise);

    const pending = model.submitChange(passwords);
    await model.submitChange(passwords);
    expect(fetch).toHaveBeenCalledTimes(1);
    model.cancel();
    response.resolve(envelope({ passwordUpdated: true }));
    await pending;
    expect(model.getState()).toEqual({ step: 'cancelled', pending: false, error: null });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('allows a subscriber to cancel before sending and delivers the cancelled state to later listeners', async () => {
    const { client, fetch, options } = fixture();
    const model = createAuthFnPasswordChangeModel(client, options);
    const listener = vi.fn();
    model.subscribe(({ pending }) => { if (pending) model.cancel(); });
    model.subscribe(listener);
    await model.submitChange(passwords);
    expect(fetch).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledExactlyOnceWith({ step: 'cancelled', pending: false, error: null });
  });

  it('keeps a confirmed change complete when app navigation fails', async () => {
    const { client, fetch, options, onComplete } = fixture(() => { throw new Error(passwords.newPassword); });
    const model = createAuthFnPasswordChangeModel(client, options);
    fetch.mockResolvedValueOnce(envelope({ passwordUpdated: true }));
    await model.submitChange(passwords);
    expect(model.getState()).toEqual({ step: 'complete', pending: false, error: 'handoff-failed' });
    model.cancel();
    await model.submitChange(passwords);
    expect(model.getState().step).toBe('complete');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith();
  });
});
