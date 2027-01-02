import { describe, expect, it, vi } from 'vitest';
import {
  createAuthFnClient,
  createAuthFnPasswordChangeModel,
  createAuthFnPasswordResetModel,
  createAuthFnRegionalClient,
  type AuthFnClientOptions,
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

function fixture(
  complete?: AuthFnPasswordOptions['onComplete'],
  bearerToken?: AuthFnClientOptions['bearerToken'],
  sessionReuse?: AuthFnClientOptions['sessionReuse']
) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createAuthFnClient({
    baseUrl: 'https://auth.example.test/auth',
    cookieAccessor: () => 'authfn.csrf=test-csrf',
    bearerToken,
    sessionReuse,
    fetch
  });
  const onComplete = vi.fn(complete);
  return { fetch, client, onComplete, options: { onComplete } };
}

function requests(fetch: ReturnType<typeof fixture>['fetch']) {
  return fetch.mock.calls.map(([url, init]) => new Request(url, init));
}

function regionalFixture(cached: 'first' | 'second', bearerToken?: AuthFnClientOptions['bearerToken']) {
  const first = 'test-first-region';
  const second = 'test-second-region';
  const regionId = cached === 'first' ? first : second;
  const resolveBaseUrl = (region: string) => `https://${region}.example.test/auth`;
  const { fetch, options, onComplete } = fixture();
  const client = createAuthFnRegionalClient({
    defaultRegionId: first,
    resolveBaseUrl,
    storage: {
      get: () => ({
        identifier: email, regionId, authority: resolveBaseUrl(regionId),
        cachedAt: Date.now(), expiresAt: Date.now() + 60_000
      }),
      set: vi.fn(),
      delete: vi.fn()
    },
    clientOptions: { fetch, bearerToken }
  });
  return { client, fetch, options, onComplete, first, second, resolveBaseUrl };
}

describe('cancelling before a password request is sent', () => {
  it.each(['start', 'resend', 'complete', 'change'] as const)('skips %s during bearer-token resolution', async (action) => {
    const credential = Promise.withResolvers<string>();
    const resolving = Promise.withResolvers<void>();
    const bearerToken = vi.fn(() => {
      resolving.resolve();
      return credential.promise;
    });
    const { client, fetch, options, onComplete } = fixture(undefined, bearerToken);
    const reset = createAuthFnPasswordResetModel(client, options);
    const change = createAuthFnPasswordChangeModel(client, options);
    if (action === 'resend' || action === 'complete') {
      bearerToken.mockResolvedValueOnce('test-bearer-token');
      fetch.mockResolvedValueOnce(envelope({ sent: true }));
      await reset.requestCode(email);
      fetch.mockClear();
    }
    fetch.mockImplementation(async () => envelope({ sent: true, passwordUpdated: true }));

    const submit = {
      start: () => reset.requestCode(email),
      resend: reset.resendCode,
      complete: () => reset.submitReset(resetInput),
      change: () => change.submitChange(passwords)
    }[action];
    const model = action === 'change' ? change : reset;
    const pending = submit();
    await resolving.promise;
    model.cancel();
    credential.resolve('test-bearer-token');
    await pending;
    expect(fetch).not.toHaveBeenCalled();
    expect(model.getState()).toEqual({
      step: 'cancelled',
      pending: false,
      error: action === 'complete' || action === 'change' ? 'update-unconfirmed' : null
    });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('skips both region discovery and reset start when cancellation happens while reading the region cache', async () => {
    const cache = Promise.withResolvers<null>();
    const { fetch, options } = fixture();
    const client = createAuthFnRegionalClient({
      defaultRegionId: 'test-region',
      resolveBaseUrl: () => 'https://auth.example.test/auth',
      storage: { get: () => cache.promise, set: vi.fn(), delete: vi.fn() },
      clientOptions: { fetch }
    });
    const model = createAuthFnPasswordResetModel(client, options);
    const pending = model.requestCode(email);
    model.cancel();
    cache.resolve(null);
    await pending;
    expect(fetch).not.toHaveBeenCalled();
    expect(model.getState().step).toBe('cancelled');
  });

  it('skips the reset retry and region handoff when cancelled while caching a region mismatch', async () => {
    const saving = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const onRegionChanged = vi.fn();
    const { fetch, options } = fixture();
    const client = createAuthFnRegionalClient({
      defaultRegionId: 'test-first-region',
      resolveBaseUrl: (region) => `https://${region}.example.test/auth`,
      storage: {
        get: () => ({
          identifier: email,
          regionId: 'test-first-region',
          authority: 'https://test-first-region.example.test/auth',
          cachedAt: Date.now(),
          expiresAt: Date.now() + 60_000
        }),
        set: () => {
          saving.resolve();
          return saved.promise;
        },
        delete: vi.fn()
      },
      clientOptions: { fetch },
      onRegionChanged
    });
    fetch.mockResolvedValueOnce(refusal('AUTHFN_REGION_MISMATCH', 409, {
      regionId: 'test-second-region',
      authority: 'https://test-second-region.example.test/auth'
    }));

    const model = createAuthFnPasswordResetModel(client, options);
    const pending = model.requestCode(email);
    await saving.promise;
    model.cancel();
    saved.resolve();
    await pending;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onRegionChanged).not.toHaveBeenCalled();
    expect(client.getCurrentRegionId()).toBe('test-first-region');
  });
});

describe.each(['retry', 'completion'] as const)('regional reset %s', (step) => {
  it.each(['cancel', 'select another region', 'finish'] as const)('keeps the active region while waiting to %s', async (action) => {
    const selected = 'test-selected-region';
    const credential = Promise.withResolvers<string>();
    const resolving = Promise.withResolvers<void>();
    const bearerToken = vi.fn(() => {
      resolving.resolve();
      return credential.promise;
    }).mockResolvedValueOnce('test-bearer-token');
    const { client, fetch, options, onComplete, first, second, resolveBaseUrl } =
      regionalFixture(step === 'retry' ? 'first' : 'second', bearerToken);
    const model = createAuthFnPasswordResetModel(client, options);
    const path = step === 'retry' ? 'start' : 'complete';
    let pending: Promise<void>;
    if (step === 'retry') {
      fetch.mockResolvedValueOnce(refusal('AUTHFN_REGION_MISMATCH', 409, {
        regionId: second,
        authority: resolveBaseUrl(second)
      }));
      pending = model.requestCode(email);
    } else {
      fetch.mockResolvedValueOnce(envelope({ sent: true }));
      await model.requestCode(email);
      client.setCurrentRegionId(first);
      pending = model.submitReset(resetInput);
    }
    fetch.mockResolvedValueOnce(envelope({ sent: true, passwordUpdated: true }));

    await resolving.promise;
    const regionWhileWaiting = client.getCurrentRegionId();
    if (action === 'cancel') model.cancel();
    if (action === 'select another region') client.setCurrentRegionId(selected);
    credential.resolve('test-bearer-token');
    await pending;

    expect(regionWhileWaiting).toBe(first);
    expect(requests(fetch).slice(1).map(({ url }) => url)).toEqual(
      action === 'cancel' ? [] : [`${resolveBaseUrl(second)}/password/reset/${path}`]
    );
    const expectedRegion = action === 'select another region' ? selected : first;
    expect(client.getCurrentRegionId()).toBe(expectedRegion);
    expect(model.getState().step).toBe(action === 'cancel' ? 'cancelled' : step === 'retry' ? 'code' : 'complete');
    expect(onComplete).toHaveBeenCalledTimes(action !== 'cancel' && step === 'completion' ? 1 : 0);
  });
});

it('keeps session reads in the app region after requesting and resending a code in another region', async () => {
  const { client, fetch, options, first, second, resolveBaseUrl } = regionalFixture('second');
  const model = createAuthFnPasswordResetModel(client, options);
  fetch.mockResolvedValueOnce(envelope({ sent: true }))
    .mockResolvedValueOnce(envelope({ sent: true }))
    .mockResolvedValueOnce(refusal('AUTHFN_OTP_INVALID'))
    .mockResolvedValueOnce(envelope({ session: null }));
  await model.requestCode(email);
  await model.resendCode();
  await model.submitReset(resetInput);
  expect(model.getState()).toEqual({ step: 'code', pending: false, error: 'invalid-code' });
  model.cancel();
  await client.getSession();

  expect(requests(fetch).map(({ url }) => url)).toEqual([
    `${resolveBaseUrl(second)}/password/reset/start`,
    `${resolveBaseUrl(second)}/password/reset/start`,
    `${resolveBaseUrl(second)}/password/reset/complete`,
    `${resolveBaseUrl(first)}/session`
  ]);
});

it('refreshes the app session in its original region during a successful reset handoff', async () => {
  const { client, fetch, options, onComplete, first, second, resolveBaseUrl } = regionalFixture('second');
  onComplete.mockImplementation(async () => { await client.getSession(); });
  fetch.mockResolvedValueOnce(envelope({ sent: true }))
    .mockResolvedValueOnce(envelope({ passwordUpdated: true }))
    .mockResolvedValueOnce(envelope({ session: { id: 'test-app-session', type: 'session' } }));

  const model = createAuthFnPasswordResetModel(client, options);
  await model.requestCode(email);
  await model.submitReset(resetInput);

  expect(onComplete).toHaveBeenCalledExactlyOnceWith();
  expect(requests(fetch).map(({ url }) => url)).toEqual([
    `${resolveBaseUrl(second)}/password/reset/start`,
    `${resolveBaseUrl(second)}/password/reset/complete`,
    `${resolveBaseUrl(first)}/session`
  ]);
  expect(client.getCurrentRegionId()).toBe(first);
  expect(model.getState()).toEqual({ step: 'complete', pending: false, error: null });
});

it.each(['reset', 'change'] as const)('keeps session reads uncached while a cancelled %s settles', async (flow) => {
  const { client, fetch, options, onComplete } = fixture(undefined, undefined, { maxAgeMs: 60_000 });
  const reset = createAuthFnPasswordResetModel(client, options);
  const change = createAuthFnPasswordChangeModel(client, options);
  if (flow === 'reset') {
    fetch.mockResolvedValueOnce(envelope({ sent: true }));
    await reset.requestCode(email);
  }

  const dispatched = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  fetch.mockImplementationOnce(() => {
    dispatched.resolve();
    return response.promise;
  });
  const pending = flow === 'reset' ? reset.submitReset(resetInput) : change.submitChange(passwords);
  await dispatched.promise;
  const model = flow === 'reset' ? reset : change;
  model.cancel();

  const session = { id: 'test-session', type: 'session' };
  fetch.mockImplementation(async () => envelope({ session }));
  await client.getSession();
  await client.getSession();
  const checksWhileWriting = requests(fetch).filter(({ url }) => url.endsWith('/session')).length;

  response.resolve(envelope({ passwordUpdated: true }));
  await pending;
  fetch.mockImplementation(async () => envelope({ session: null }));
  expect(await client.getSession()).toMatchObject({ ok: true, data: { session: null } });
  expect(checksWhileWriting).toBe(2);
  expect(model.getState()).toEqual({ step: 'cancelled', pending: false, error: 'update-unconfirmed' });
  expect(onComplete).not.toHaveBeenCalled();
});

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
  it('reports unavailable when the client does not support password change', async () => {
    const { options, onComplete } = fixture();
    const model = createAuthFnPasswordChangeModel({}, options);
    await model.submitChange(passwords);
    expect(model.getState()).toEqual({ step: 'password', pending: false, error: 'unavailable' });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('settles a confirmed change and hands off when a subscriber throws during notifications', async () => {
    const { client, fetch, options, onComplete } = fixture();
    const model = createAuthFnPasswordChangeModel(client, options);
    const listener = vi.fn();
    model.subscribe(({ pending }) => { if (pending) throw new Error('test subscriber error'); });
    model.subscribe(listener);
    fetch.mockResolvedValueOnce(envelope({ passwordUpdated: true }));

    await model.submitChange(passwords);
    expect(listener.mock.calls.map(([state]) => state)).toEqual([
      { step: 'password', pending: true, error: null },
      { step: 'complete', pending: true, error: null },
      { step: 'complete', pending: false, error: null }
    ]);
    expect(model.getState()).toEqual({ step: 'complete', pending: false, error: null });
    expect(onComplete).toHaveBeenCalledExactlyOnceWith();
  });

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

  it('allows one request in flight and reports an unconfirmed update after cancellation', async () => {
    const { client, fetch, options, onComplete } = fixture();
    const model = createAuthFnPasswordChangeModel(client, options);
    const response = Promise.withResolvers<Response>();
    const dispatched = Promise.withResolvers<void>();
    fetch.mockImplementationOnce(() => {
      dispatched.resolve();
      return response.promise;
    });

    const pending = model.submitChange(passwords);
    await model.submitChange(passwords);
    await dispatched.promise;
    expect(fetch).toHaveBeenCalledTimes(1);
    model.cancel();
    response.resolve(envelope({ passwordUpdated: true }));
    await pending;
    expect(model.getState()).toEqual({ step: 'cancelled', pending: false, error: 'update-unconfirmed' });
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
