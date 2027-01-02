import {
  createAuthFnClient,
  type AuthFnClientRequestMetric,
  type AuthFnSession,
  type AuthFnTwoFactorEnrollmentState
} from '@authfn/client';
import { inspect } from 'node:util';
import { get } from 'svelte/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthFnTwoFactorEnrollmentStore } from '../index.js';

const requestId = 'test-request';
const code = 'test-one-time-code';
const secret = 'TEST-TOTP-SECRET';
const material = {
  enrollmentId: 'test-enrollment',
  secret,
  otpauthUri: `otpauth://totp/test-app:test-user?secret=${secret}`,
  recoveryCodes: ['test-recovery-code-one', 'test-recovery-code-two']
};
const setupMaterial = { secret, otpauthUri: material.otpauthUri };
const success = (data: unknown) => Response.json({ ok: true, requestId, data });
const enrolled = (data: object = {}) => success({ ...material, ...data });
const confirmed = (data: object = {}) => success({ enabled: true, enrollmentId: material.enrollmentId, ...data });
/** The message repeats the one-time values, as a careless server or proxy could. */
const failure = (errorCode: string, details?: Record<string, string>) => Response.json({
  ok: false, requestId, error: { code: errorCode, message: `${code} ${JSON.stringify(material)}`, retryable: false, details }
}, { status: 400 });
/** As the Python server answers: no enrollment is named. */
const confirmedUnnamed = () => success({ enabled: true, sessionMethods: ['password', 'two-factor'] });
const signedInAs = (actorId: string | null) => success({ session: actorId && { id: 'test-session', type: 'session', actorId } });

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const metrics: AuthFnClientRequestMetric[] = [];
  /** Answers the session requests, so `fetch` only sees the two-factor ones. */
  const readSession = vi.fn<() => Promise<Response>>(async () => signedInAs('test-user'));
  const client = createAuthFnClient({
    baseUrl: 'https://app.example.test/auth',
    fetch: (input, init) => String(input).endsWith('/session') ? readSession() : fetch(input, init),
    onRequestMetric: (metric) => metrics.push(metric)
  });
  const store = createAuthFnTwoFactorEnrollmentStore(client);
  const snapshots: AuthFnTwoFactorEnrollmentState[] = [];
  store.subscribe((state) => snapshots.push(state));

  async function start(response = enrolled()) {
    fetch.mockResolvedValueOnce(response);
    await store.start();
  }
  async function confirm(response = confirmed()) {
    fetch.mockResolvedValueOnce(response);
    await store.confirm(` ${code} `);
  }
  /** Holds the next request open until the returned function answers it. */
  function holdRequest() {
    let answer!: (response: Response) => void;
    fetch.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    return answer;
  }
  return { store, fetch, readSession, metrics, snapshots, start, confirm, holdRequest };
}

afterEach(() => vi.unstubAllGlobals());

describe('AuthFn two-factor enrollment store', () => {
  it('enrolls, confirms and ends enabled, sending each request once', async () => {
    const { store, fetch, holdRequest } = setup();
    expect(get(store)).toEqual({ step: 'start', pending: false, error: null, mayBeEnabled: false });

    const answerStart = holdRequest();
    const starting = store.start();
    expect(get(store)).toEqual({ step: 'start', pending: true, error: null, mayBeEnabled: false });
    await store.start();
    answerStart(enrolled());
    await starting;
    expect(get(store)).toEqual({ step: 'confirm', pending: false, error: null, mayBeEnabled: false });
    expect(store.getSetup()).toEqual(setupMaterial);

    await store.confirm('  ');
    expect(get(store)).toEqual({ step: 'confirm', pending: false, error: 'missing-code', mayBeEnabled: false });
    const answerConfirm = holdRequest();
    const confirming = store.confirm(` ${code} `);
    expect(get(store)).toEqual({ step: 'confirm', pending: true, error: null, mayBeEnabled: false });
    await store.confirm(code);
    answerConfirm(confirmed());
    await confirming;
    expect(get(store)).toEqual({ step: 'recovery-codes', pending: false, error: null, mayBeEnabled: false });

    store.acknowledgeRecoveryCodes();
    await store.start();
    expect(get(store)).toEqual({ step: 'enabled', pending: false, error: null, mayBeEnabled: false });
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/auth/2fa/enroll', '/auth/2fa/confirm']);
    expect(JSON.parse(String(fetch.mock.lastCall![1]?.body))).toEqual({ code });
  });

  describe('abandoned enrollment', () => {
    it('drops the secret and allows a new start with a new secret', async () => {
      const { store, fetch, start, confirm } = setup();
      await start();
      store.abandon();
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled: false });
      expect(store.getSetup()).toBeNull();
      expect(store.getRecoveryCodes()).toBeNull();
      await store.confirm(code);
      expect(fetch).toHaveBeenCalledTimes(1);

      await start(enrolled({ secret: 'TEST-TOTP-SECRET-TWO', recoveryCodes: ['test-recovery-code-three'] }));
      expect(store.getSetup()?.secret).toBe('TEST-TOTP-SECRET-TWO');
      await confirm();
      expect(store.getRecoveryCodes()).toEqual(['test-recovery-code-three']);
    });

    it.each([
      ['secret', enrolled],
      ['error', () => failure('AUTHFN_RATE_LIMITED')]
    ])('drops a late %s and keeps a new start locked until it arrives', async (_answer, response) => {
      const { store, fetch, start, holdRequest } = setup();
      const answer = holdRequest();
      const starting = store.start();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      store.abandon();
      expect(get(store)).toEqual({ step: 'abandoned', pending: true, error: null, mayBeEnabled: false });
      await store.start();
      expect(fetch).toHaveBeenCalledTimes(1);

      answer(response());
      await starting;
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled: false });
      expect(store.getSetup()).toBeNull();
      await start();
      expect(get(store).step).toBe('confirm');
    });

    it('requests no secret when abandoned before the account is known', async () => {
      const { store, fetch } = setup();
      const starting = store.start();
      store.abandon();
      await starting;
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled: false });
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
      ['that two-factor is already on', () => failure('AUTHFN_CONFLICT'), 'already-enabled'],
      ['with a new secret, which shows that two-factor was off', enrolled, null]
    ])('clears the warning after a late answer %s', async (_case, response, error) => {
      const { store, fetch, start, confirm, holdRequest } = setup();
      await start();
      await confirm(failure('TEST_UNKNOWN_ERROR'));
      store.abandon();
      const answer = holdRequest();
      const starting = store.start();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
      store.abandon();
      expect(get(store)).toEqual({ step: 'abandoned', pending: true, error: null, mayBeEnabled: true });
      answer(response());
      await starting;
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error, mayBeEnabled: false });
      expect(store.getSetup()).toBeNull();
    });

    it.each([
      ['a success', confirmed, true],
      ['a success that names no enrollment', confirmedUnnamed, true],
      ['a session that ended', () => failure('AUTHFN_NOT_FOUND', { sessionId: 'test-session' }), true],
      ['an unknown error', () => failure('TEST_UNKNOWN_ERROR'), true],
      ['a refused code', () => failure('AUTHFN_2FA_INVALID_CODE'), false],
      ['a signed-out answer', () => failure('AUTHFN_SESSION_EXPIRED'), false]
    ])('drops everything at once while a code is checked, and %s brings nothing back', async (_answer, response, mayBeEnabled) => {
      const { store, fetch, snapshots, start, holdRequest } = setup();
      await start();
      const answer = holdRequest();
      const confirming = store.confirm(code);
      store.abandon();
      expect(get(store)).toEqual({ step: 'abandoned', pending: true, error: null, mayBeEnabled: true });
      expect(store.getSetup()).toBeNull();
      await store.start();
      expect(fetch).toHaveBeenCalledTimes(2);

      answer(response());
      await confirming;
      store.acknowledgeRecoveryCodes();
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled });
      expect(store.getSetup()).toBeNull();
      expect(store.getRecoveryCodes()).toBeNull();
      expect(snapshots.map(({ step }) => step)).not.toContain('recovery-codes');
    });

    it('drops recovery codes that are on screen', async () => {
      const { store, start, confirm } = setup();
      await start();
      await confirm();
      store.abandon();
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled: true });
      expect(store.getRecoveryCodes()).toBeNull();
    });

    it('has no effect before a start and after the codes are saved', async () => {
      const { store, start, confirm } = setup();
      store.abandon();
      expect(get(store)).toEqual({ step: 'start', pending: false, error: null, mayBeEnabled: false });
      await start();
      await confirm();
      store.acknowledgeRecoveryCodes();
      store.abandon();
      expect(get(store)).toEqual({ step: 'enabled', pending: false, error: null, mayBeEnabled: false });
    });
  });

  describe('confirmation failures', () => {
    it.each([
      ['an incorrect or expired code', () => failure('AUTHFN_2FA_INVALID_CODE'), 'invalid-or-expired-code', false],
      ['too many codes', () => failure('AUTHFN_RATE_LIMITED'), 'rate-limited', false],
      ['a refused CSRF token', () => failure('AUTHFN_CSRF_INVALID'), 'request-failed', false],
      ['an unknown error', () => failure('TEST_UNKNOWN_ERROR'), 'request-failed', true],
      // The server can confirm first and then find the session gone.
      ['a missing session', () => failure('AUTHFN_NOT_FOUND', { sessionId: 'test-session' }), 'enrollment-not-found', true],
      ['a "not found" that names nothing', () => failure('AUTHFN_NOT_FOUND'), 'enrollment-not-found', true],
      ['an empty success', () => new Response(null, { status: 200 }), 'request-failed', true]
    ])('keeps the secret after %s so the next code can confirm', async (_case, response, error, mayBeEnabled) => {
      const { store, start, confirm } = setup();
      await start();
      await confirm(response());
      expect(get(store)).toEqual({ step: 'confirm', pending: false, error, mayBeEnabled });
      expect(store.getSetup()).toEqual(setupMaterial);
      expect(store.getRecoveryCodes()).toBeNull();

      await confirm();
      expect(get(store)).toEqual({ step: 'recovery-codes', pending: false, error: null, mayBeEnabled: false });
    });

    it.each([
      ['a user who may not enroll', () => failure('AUTHFN_2FA_ENROLLMENT_FORBIDDEN'), 'not-allowed', false],
      ['a session that had expired', () => failure('AUTHFN_SESSION_EXPIRED'), 'signed-out', false],
      ['an account without an enrollment', () => failure('AUTHFN_NOT_FOUND', { userId: 'test-user' }), 'enrollment-not-found', false],
      ['a deleted enrollment', () => failure('AUTHFN_NOT_FOUND', { enrollmentId: 'test-enrollment' }), 'enrollment-not-found', false],
      ['a success for another enrollment', () => confirmed({ enrollmentId: 'test-other-enrollment' }), 'enrollment-not-found', true]
    ])('ends the enrollment and drops the secret after %s', async (_case, response, error, mayBeEnabled) => {
      const { store, start, confirm } = setup();
      await start();
      await confirm(response());
      expect(get(store)).toEqual({ step: 'start', pending: false, error, mayBeEnabled });
      expect(store.getRecoveryCodes()).toBeNull();
      expect(store.getSetup()).toBeNull();
      await start();
      expect(get(store)).toEqual({ step: 'confirm', pending: false, error: null, mayBeEnabled: false });
    });
  });

  describe('after a confirmation whose answer was lost', () => {
    async function loseConfirmation() {
      const context = setup();
      await context.start();
      context.fetch.mockRejectedValueOnce(new TypeError('test-network-error'));
      await context.store.confirm(code);
      return context;
    }

    it('keeps saying that two-factor may be on when the user retries a used code and abandons', async () => {
      const { store, start, confirm } = await loseConfirmation();
      await confirm(failure('AUTHFN_2FA_INVALID_CODE'));
      expect(get(store)).toEqual({ step: 'confirm', pending: false, error: 'invalid-or-expired-code', mayBeEnabled: true });
      await store.confirm('');
      store.abandon();
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled: true });

      await start(failure('AUTHFN_RATE_LIMITED'));
      expect(get(store)).toEqual({ step: 'start', pending: false, error: 'rate-limited', mayBeEnabled: true });
      await start(failure('AUTHFN_CONFLICT'));
      expect(get(store)).toEqual({ step: 'start', pending: false, error: 'already-enabled', mayBeEnabled: false });
    });

    it('keeps the recovery codes while the user leaves without abandoning and confirms later', async () => {
      const { store, confirm } = await loseConfirmation();
      const returned = vi.fn();
      store.subscribe(returned)();
      expect(returned).toHaveBeenCalledExactlyOnceWith({ step: 'confirm', pending: false, error: 'request-failed', mayBeEnabled: true });
      expect(store.getSetup()).toEqual(setupMaterial);
      await confirm();
      expect(get(store)).toEqual({ step: 'recovery-codes', pending: false, error: null, mayBeEnabled: false });
      expect(store.getRecoveryCodes()).toEqual(material.recoveryCodes);
    });

    it.each([
      ['AUTHFN_SESSION_EXPIRED', 'signed-out'],
      ['AUTHFN_2FA_ENROLLMENT_FORBIDDEN', 'not-allowed'],
      ['AUTHFN_CSRF_INVALID', 'request-failed']
    ])('keeps the recovery codes when the retry is refused with %s, and shows them after the next code', async (errorCode, error) => {
      const { store, confirm } = await loseConfirmation();
      await confirm(failure(errorCode));
      expect(get(store)).toEqual({ step: 'confirm', pending: false, error, mayBeEnabled: true });
      expect(store.getRecoveryCodes()).toBeNull();
      await confirm();
      expect(get(store)).toEqual({ step: 'recovery-codes', pending: false, error: null, mayBeEnabled: false });
      expect(store.getRecoveryCodes()).toEqual(material.recoveryCodes);
    });

    it('can still be abandoned after a refused retry, and a new enrollment shows that two-factor was off', async () => {
      const { store, start, confirm } = await loseConfirmation();
      await confirm(failure('AUTHFN_SESSION_EXPIRED'));
      store.abandon();
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled: true });
      expect(store.getSetup()).toBeNull();
      await start();
      expect(get(store)).toEqual({ step: 'confirm', pending: false, error: null, mayBeEnabled: false });
    });
  });

  it.each([
    ['nobody is signed in', () => signedInAs(null), 'signed-out'],
    ['the session cannot be read', () => failure('AUTHFN_RATE_LIMITED'), 'rate-limited']
  ])('requests no secret when %s', async (_case, response, error) => {
    const { store, fetch, readSession } = setup();
    readSession.mockResolvedValueOnce(response());
    await store.start();
    expect(get(store)).toEqual({ step: 'start', pending: false, error, mayBeEnabled: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['another account is signed in', () => signedInAs('test-other-user')],
    ['nobody is signed in', () => signedInAs(null)],
    ['the session cannot be read', () => failure('TEST_UNKNOWN_ERROR')],
    ['reading the session fails', () => Promise.reject(new TypeError('test-network-error'))]
  ])('drops a new secret when %s once it arrives', async (_case, response) => {
    const { store, readSession, start } = setup();
    readSession.mockResolvedValueOnce(signedInAs('test-user')).mockImplementationOnce(async () => response());
    await start();
    expect(get(store)).toEqual({ step: 'start', pending: false, error: 'request-failed', mayBeEnabled: false });
    expect(store.getSetup()).toBeNull();
    await start();
    expect(get(store)).toEqual({ step: 'confirm', pending: false, error: null, mayBeEnabled: false });
  });

  it('keeps nothing when abandoned while the account of a new secret is checked', async () => {
    const { store, readSession, start } = setup();
    readSession.mockResolvedValueOnce(signedInAs('test-user')).mockImplementationOnce(async () => {
      store.abandon();
      return signedInAs('test-user');
    });
    await start();
    expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled: false });
    expect(store.getSetup()).toBeNull();
  });

  it.each([
    ['two-factor is already on', () => failure('AUTHFN_CONFLICT'), 'already-enabled'],
    ['the app does not allow it', () => failure('AUTHFN_2FA_ENROLLMENT_FORBIDDEN'), 'not-allowed'],
    ['the user is signed out', () => failure('AUTHFN_UNAUTHENTICATED'), 'signed-out'],
    ['the answer is empty', () => new Response(null, { status: 200 }), 'request-failed'],
    ['the secret is missing', () => enrolled({ secret: undefined }), 'request-failed'],
    ['the recovery codes are unusable', () => enrolled({ recoveryCodes: [1] }), 'request-failed']
  ])('stays at the start when %s', async (_case, response, error) => {
    const { store, start } = setup();
    await start(response());
    expect(get(store)).toEqual({ step: 'start', pending: false, error, mayBeEnabled: false });
    expect(store.getSetup()).toBeNull();
  });

  it('shows fixed errors when a custom client throws', async () => {
    const enableTwoFactor = vi.fn().mockRejectedValueOnce(new Error(secret)).mockResolvedValue({ ok: true, requestId, data: material });
    const getSession = async () => ({ ok: true, requestId, data: { session: { actorId: 'test-user' } as AuthFnSession } } as const);
    const store = createAuthFnTwoFactorEnrollmentStore({
      getSession, enableTwoFactor, confirmTwoFactor: () => Promise.reject(new Error(code))
    });
    await store.start();
    expect(get(store)).toEqual({ step: 'start', pending: false, error: 'request-failed', mayBeEnabled: false });
    await store.start();
    await store.confirm(code);
    expect(get(store)).toEqual({ step: 'confirm', pending: false, error: 'request-failed', mayBeEnabled: true });
  });

  it('shows the recovery codes once, only after confirmation and until the user has saved them', async () => {
    const { store, start, confirm } = setup();
    await start();
    expect(store.getRecoveryCodes()).toBeNull();
    store.acknowledgeRecoveryCodes();
    expect(get(store).step).toBe('confirm');

    await confirm();
    expect(store.getSetup()).toBeNull();
    // A screen can render more than once before the user has saved the codes.
    expect(store.getRecoveryCodes()).toEqual(material.recoveryCodes);
    expect(store.getRecoveryCodes()).toEqual(material.recoveryCodes);

    store.acknowledgeRecoveryCodes();
    expect(get(store)).toEqual({ step: 'enabled', pending: false, error: null, mayBeEnabled: false });
    store.acknowledgeRecoveryCodes();
    store.abandon();
    await store.start();
    expect(get(store).step).toBe('enabled');
    expect(store.getRecoveryCodes()).toBeNull();
  });

  describe('a confirmation that names no enrollment, as the Python server answers', () => {
    it('shows the recovery codes to the account that enrolled', async () => {
      const { store, start, confirm } = setup();
      await start();
      await confirm(confirmedUnnamed());
      expect(get(store)).toEqual({ step: 'recovery-codes', pending: false, error: null, mayBeEnabled: false });
      expect(store.getRecoveryCodes()).toEqual(material.recoveryCodes);
    });

    it('drops them when another account is signed in now', async () => {
      const { store, readSession, start, confirm } = setup();
      await start();
      readSession.mockResolvedValueOnce(signedInAs('test-other-user'));
      await confirm(confirmedUnnamed());
      expect(get(store)).toEqual({ step: 'start', pending: false, error: 'enrollment-not-found', mayBeEnabled: true });
      expect(store.getSetup()).toBeNull();
      expect(store.getRecoveryCodes()).toBeNull();
    });

    it.each([
      ['cannot be read', () => failure('TEST_UNKNOWN_ERROR')],
      ['has ended', () => signedInAs(null)]
    ])('keeps them hidden while the session %s, and shows them after the next code', async (_case, response) => {
      const { store, readSession, start, confirm } = setup();
      await start();
      readSession.mockResolvedValueOnce(response());
      await confirm(confirmedUnnamed());
      expect(get(store)).toEqual({ step: 'confirm', pending: false, error: 'request-failed', mayBeEnabled: true });
      expect(store.getRecoveryCodes()).toBeNull();
      await confirm(confirmedUnnamed());
      expect(store.getRecoveryCodes()).toEqual(material.recoveryCodes);
    });

    it('does not read the session after it was abandoned', async () => {
      const { store, readSession, start, holdRequest } = setup();
      await start();
      const answer = holdRequest();
      const confirming = store.confirm(code);
      store.abandon();
      readSession.mockClear();
      answer(confirmedUnnamed());
      await confirming;
      expect(readSession).not.toHaveBeenCalled();
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled: true });
    });

    it('shows nothing when abandoned while the account is checked', async () => {
      const { store, readSession, start, confirm } = setup();
      await start();
      readSession.mockImplementationOnce(async () => {
        store.abandon();
        return signedInAs('test-user');
      });
      await confirm(confirmedUnnamed());
      expect(get(store)).toEqual({ step: 'abandoned', pending: false, error: null, mayBeEnabled: true });
      expect(store.getRecoveryCodes()).toBeNull();
    });
  });

  it('skips the recovery-code step when the server issued none', async () => {
    const { store, start, confirm } = setup();
    await start(enrolled({ recoveryCodes: [] }));
    await confirm();
    expect(get(store)).toEqual({ step: 'enabled', pending: false, error: null, mayBeEnabled: false });
    expect(store.getRecoveryCodes()).toBeNull();
  });

  it('keeps the secret and every code out of request metrics, store values and browser storage', async () => {
    const write = vi.fn();
    const storage = { getItem: () => null, setItem: write };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('indexedDB', { open: write });
    vi.stubGlobal('document', { get cookie() { return ''; }, set cookie(value: string) { write(value); } });
    const { store, metrics, snapshots, start, confirm } = setup();

    await start(failure('AUTHFN_RATE_LIMITED'));
    await start();
    await confirm(failure('AUTHFN_2FA_INVALID_CODE'));
    await confirm();
    expect(store.getRecoveryCodes()).toEqual(material.recoveryCodes);
    store.acknowledgeRecoveryCodes();

    expect(metrics.map(({ path }) => path).filter((path) => path !== '/session')).toEqual(['/2fa/enroll', '/2fa/enroll', '/2fa/confirm', '/2fa/confirm']);
    expect(snapshots.map(({ step }) => step)).toEqual(
      ['start', 'start', 'start', 'start', 'confirm', 'confirm', 'confirm', 'confirm', 'recovery-codes', 'enabled']
    );
    const observed = inspect({ metrics, snapshots, store }, { depth: null, showHidden: true });
    for (const value of [secret, code, ...material.recoveryCodes]) expect(observed).not.toContain(value);
    for (const snapshot of snapshots) expect(Object.keys(snapshot)).toEqual(['step', 'pending', 'error', 'mayBeEnabled']);
    expect(write).not.toHaveBeenCalled();
  });
});
