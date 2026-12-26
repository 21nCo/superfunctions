import { describe, expect, it, vi } from 'vitest';
import {
  authfn,
  authFnPlugins,
  type AuthFnEvent,
  type AuthFnPasswordCompromiseCheckInput,
  type AuthFnRateLimitConfig,
  type AuthFnRuntimeConfig
} from 'authfn';
import { getPasswordCredentialByUserId, updatePasswordCredential } from 'authfn/core/passwords';
import { AuthFnValidationError } from 'authfn/core/errors';
import { createUser } from 'authfn/core/users';
import { issueSession } from 'authfn/core/sessions';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { authFnPasswordPlugin, type PasswordPluginConfig } from '../index.js';
import { hookDatabase, once, type DatabaseCall, type DatabaseHooks } from './helpers.js';

const BASE_URL = 'https://account.example.test/auth';
const TEST_EMAIL = 'account-holder@example.test';
const INITIAL_PASSWORD = 'test-initial-password-01';
const UPDATED_PASSWORD = 'test-updated-password-02';
const RETRY_PASSWORD = 'test-retry-password-03';
const WRONG_PASSWORD = 'test-wrong-password-01';
const COMPROMISED_PASSWORD = 'test-compromised-password-01';

const isCredentialWrite = (call: DatabaseCall) => call.model === 'password_credentials';
const isSessionSweep = (call: DatabaseCall) => call.model === 'sessions' && call.method === 'updateMany';
const failDatabase = () => { throw new Error('test database failure'); };

function createHarness(
  pluginConfig: PasswordPluginConfig = {},
  serverConfig: { rateLimit?: AuthFnRateLimitConfig; stores?: AuthFnRuntimeConfig['stores']; transactions?: boolean } = {}
) {
  const { rateLimit, stores, transactions = true } = serverConfig;
  const hooks: DatabaseHooks = {};
  const database = hookDatabase(memoryAdapter({ debug: false }), hooks, transactions);
  const events: AuthFnEvent[] = [];
  const resetCodes = new Map<string, string>();
  const delivery = {
    async send(input: { email: string; code: string }) {
      resetCodes.set(input.email, input.code);
      return { sent: true };
    }
  };
  const app = authfn({
    namespace: 'authfn',
    openApi: { title: 'AuthFn Password Test', version: '1.0.0' },
    plugins: authFnPlugins(authFnPasswordPlugin(pluginConfig))
  });
  const server = app.createServer({
    database,
    rateLimit,
    stores,
    observability: {
      events: {
        emit(event) {
          events.push(event);
        }
      }
    },
    pluginRuntime: {
      password: {
        otp: {
          delivery,
          codeGenerator: () => '123456'
        }
      }
    }
  });

  const handle = (
    path: string,
    init?: {
      method?: string;
      body?: unknown;
      rawBody?: string;
      headers?: Record<string, string>;
    }
  ) => {
    const headers = new Headers(init?.headers);
    let body: string | undefined;
    if (init?.rawBody !== undefined) {
      headers.set('content-type', 'application/json');
      body = init.rawBody;
    } else if (init?.body !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(init.body);
    }
    return server.router.handle(
      new Request(`${BASE_URL}${path}`, {
        method: init?.method ?? 'POST',
        headers,
        body
      })
    );
  };

  const signUp = async (
    email = TEST_EMAIL,
    password = INITIAL_PASSWORD,
    sessionMode: 'cookie' | 'bearer' | 'hybrid' = 'cookie'
  ) => {
    const response = await handle('/sign-up/password', {
      body: { email, password, sessionMode }
    });
    expect(response.status).toBe(200);
    const json = await response.json();
    const setCookies = response.headers.getSetCookie();
    const cookie = setCookies.map((item) => item.split(';')[0]).join('; ');
    const csrfCookie = setCookies.find((item) => item.startsWith('authfn.csrf='));
    const csrf = csrfCookie
      ? decodeURIComponent(csrfCookie.split(';')[0]!.slice('authfn.csrf='.length))
      : undefined;
    return {
      userId: json.data.session.actorId as string,
      sessionId: json.data.session.id as string,
      token: json.data.token as string | undefined,
      cookie,
      csrf
    };
  };

  const change = (
    account: { cookie: string; csrf?: string },
    currentPassword: string,
    newPassword: string
  ) => handle('/password/change', {
    headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
    body: { currentPassword, newPassword }
  });

  const signInStatus = async (password: string) =>
    (await handle('/sign-in/password', { body: { email: TEST_EMAIL, password } })).status;

  const revokeSession = (sessionId: string) => database.update({
    model: 'sessions',
    namespace: 'authfn',
    where: [{ field: 'id', operator: 'eq', value: sessionId }],
    data: { revokedAt: new Date() }
  });

  const activeSessionIds = async () => (await database.findMany<{ id: string; revokedAt: Date | null }>({
    model: 'sessions',
    namespace: 'authfn',
    where: []
  })).filter((session) => !session.revokedAt).map((session) => session.id);

  return { database, events, resetCodes, server, handle, signUp, change, signInStatus, hooks, revokeSession, activeSessionIds };
}

function expectNoSecretLeak(
  payloads: unknown[],
  secrets: string[]
): void {
  const serialized = JSON.stringify(payloads);
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
  expect(serialized).not.toContain('scrypt$');
}

// Password hashing takes longer than the default 5 seconds on a busy machine.
describe('authfn password plugin: POST /password/change', { timeout: 60_000 }, () => {
  it('changes the password for a cookie session with CSRF, keeps the current session, revokes other sessions, and replaces sign-in credentials', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    const siblingSignIn = await harness.handle('/sign-in/password', {
      body: { email: TEST_EMAIL, password: INITIAL_PASSWORD, sessionMode: 'bearer' }
    });
    expect(siblingSignIn.status).toBe(200);
    const siblingToken = (await siblingSignIn.json()).data.token as string;

    const beforeCredential = await getPasswordCredentialByUserId(
      { database: harness.database, namespace: 'authfn' },
      account.userId
    );
    expect(beforeCredential?.passwordHash).toContain('scrypt$');

    const changed = await harness.handle('/password/change', {
      headers: {
        cookie: account.cookie,
        'x-authfn-csrf': account.csrf!
      },
      body: {
        currentPassword: INITIAL_PASSWORD,
        newPassword: UPDATED_PASSWORD
      }
    });
    expect(changed.status).toBe(200);
    const changedBody = await changed.json();
    expect(changedBody).toEqual({
      ok: true,
      data: { passwordUpdated: true },
      requestId: expect.any(String)
    });

    const afterCredential = await getPasswordCredentialByUserId(
      { database: harness.database, namespace: 'authfn' },
      account.userId
    );
    expect(afterCredential?.passwordHash).toContain('scrypt$');
    expect(afterCredential?.passwordHash).not.toBe(beforeCredential?.passwordHash);

    expectNoSecretLeak(
      [changedBody, harness.events],
      [INITIAL_PASSWORD, UPDATED_PASSWORD, beforeCredential!.passwordHash, afterCredential!.passwordHash]
    );

    const oldSignIn = await harness.handle('/sign-in/password', {
      body: { email: TEST_EMAIL, password: INITIAL_PASSWORD }
    });
    expect(oldSignIn.status).toBe(401);
    expect((await oldSignIn.json()).error.code).toBe('AUTHFN_INVALID_CREDENTIALS');

    const newSignIn = await harness.handle('/sign-in/password', {
      body: { email: TEST_EMAIL, password: UPDATED_PASSWORD }
    });
    expect(newSignIn.status).toBe(200);

    const currentSession = await harness.handle('/session', {
      method: 'GET',
      headers: { cookie: account.cookie }
    });
    expect(currentSession.status).toBe(200);
    expect((await currentSession.json()).data.session?.id).toBe(account.sessionId);

    const siblingSession = await harness.handle('/account', {
      method: 'GET',
      headers: { authorization: `Bearer ${siblingToken}` }
    });
    expect(siblingSession.status).toBe(401);
  });

  it('supports bearer user sessions and rejects unauthenticated or non-session credentials', async () => {
    const harness = createHarness();
    const account = await harness.signUp(TEST_EMAIL, INITIAL_PASSWORD, 'bearer');

    const unauthenticated = await harness.handle('/password/change', {
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(unauthenticated.status).toBe(401);
    expect((await unauthenticated.json()).error.code).toBe('AUTHFN_UNAUTHENTICATED');

    const apiKeyHeader = await harness.handle('/password/change', {
      headers: { authorization: 'Api-Key test-api-key-value' },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(apiKeyHeader.status).toBe(401);
    expect((await apiKeyHeader.json()).error.code).toBe('AUTHFN_UNAUTHENTICATED');

    const changed = await harness.handle('/password/change', {
      headers: { authorization: `Bearer ${account.token}` },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(changed.status).toBe(200);
    expect((await changed.json()).data).toEqual({ passwordUpdated: true });

    const oldSignIn = await harness.handle('/sign-in/password', {
      body: { email: TEST_EMAIL, password: INITIAL_PASSWORD }
    });
    expect(oldSignIn.status).toBe(401);

    const newSignIn = await harness.handle('/sign-in/password', {
      body: { email: TEST_EMAIL, password: UPDATED_PASSWORD }
    });
    expect(newSignIn.status).toBe(200);
  });

  it('enforces CSRF for cookie sessions and never downgrades a cookie request to Bearer auth', async () => {
    const harness = createHarness();
    const account = await harness.signUp(TEST_EMAIL, INITIAL_PASSWORD, 'hybrid');

    const missingCsrf = await harness.handle('/password/change', {
      headers: {
        cookie: account.cookie,
        authorization: `Bearer ${account.token}`
      },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(missingCsrf.status).toBe(403);
    expect((await missingCsrf.json()).error.code).toBe('AUTHFN_CSRF_INVALID');

    const wrongCsrf = await harness.handle('/password/change', {
      headers: {
        cookie: account.cookie,
        'x-authfn-csrf': 'wrong-csrf-token'
      },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(wrongCsrf.status).toBe(403);
    expect((await wrongCsrf.json()).error.code).toBe('AUTHFN_CSRF_INVALID');

    const staleCookieWithBearer = await harness.handle('/password/change', {
      headers: {
        cookie: '__Secure-authfn.session=stale-session-token',
        authorization: `Bearer ${account.token}`
      },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(staleCookieWithBearer.status).toBe(401);
    expect((await staleCookieWithBearer.json()).error.code).toBe('AUTHFN_UNAUTHENTICATED');

    const stillWorks = await harness.handle('/sign-in/password', {
      body: { email: TEST_EMAIL, password: INITIAL_PASSWORD }
    });
    expect(stillWorks.status).toBe(200);
  });

  it('returns typed errors without leaking passwords or hashes on invalid current credentials, expired or revoked sessions, and policy rejections', async () => {
    const checkerCalls: AuthFnPasswordCompromiseCheckInput[] = [];
    const harness = createHarness({
      compromisedPasswordChecker: async (input) => {
        checkerCalls.push(input);
        return input.password === COMPROMISED_PASSWORD
          ? { compromised: true, count: 42 }
          : false;
      }
    });
    const account = await harness.signUp(TEST_EMAIL, INITIAL_PASSWORD, 'hybrid');
    checkerCalls.length = 0;
    const credential = await getPasswordCredentialByUserId(
      { database: harness.database, namespace: 'authfn' },
      account.userId
    );

    const prevDebug = process.env.AUTHFN_DEBUG_ERRORS;
    process.env.AUTHFN_DEBUG_ERRORS = 'true';
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const invalidCurrent = await harness.handle('/password/change', {
        headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
        body: { currentPassword: WRONG_PASSWORD, newPassword: UPDATED_PASSWORD }
      });
      expect(invalidCurrent.status).toBe(401);
      const invalidCurrentBody = await invalidCurrent.json();
      expect(invalidCurrentBody.error.code).toBe('AUTHFN_INVALID_CREDENTIALS');
      expect(checkerCalls).toHaveLength(0);

      const shortPassword = await harness.handle('/password/change', {
        headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
        body: { currentPassword: INITIAL_PASSWORD, newPassword: 'short-pw' }
      });
      expect(shortPassword.status).toBe(400);
      const shortPasswordBody = await shortPassword.json();
      expect(shortPasswordBody.error.code).toBe('AUTHFN_VALIDATION_ERROR');

      const oversizedPassword = 'p'.repeat(1025);
      const tooLong = await harness.handle('/password/change', {
        headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
        body: { currentPassword: INITIAL_PASSWORD, newPassword: oversizedPassword }
      });
      expect(tooLong.status).toBe(400);
      const tooLongBody = await tooLong.json();
      expect(tooLongBody.error.code).toBe('AUTHFN_VALIDATION_ERROR');

      const compromised = await harness.handle('/password/change', {
        headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
        body: { currentPassword: INITIAL_PASSWORD, newPassword: COMPROMISED_PASSWORD }
      });
      expect(compromised.status).toBe(400);
      const compromisedBody = await compromised.json();
      expect(compromisedBody.error.code).toBe('AUTHFN_VALIDATION_ERROR');
      expect(checkerCalls).toHaveLength(1);
      expect(checkerCalls[0]).toMatchObject({
        email: TEST_EMAIL,
        purpose: 'update-password'
      });

      const malformed = await harness.handle('/password/change', {
        headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
        rawBody: `{"currentPassword":"${INITIAL_PASSWORD}","newPassword":"${UPDATED_PASSWORD}`
      });
      expect(malformed.status).toBe(400);
      const malformedBody = await malformed.json();
      expect(malformedBody.error.code).toBe('AUTHFN_VALIDATION_ERROR');

      // Expire the session and verify both cookie and bearer report AUTHFN_SESSION_EXPIRED.
      await harness.database.update({
        model: 'sessions',
        namespace: 'authfn',
        where: [{ field: 'id', operator: 'eq', value: account.sessionId }],
        data: { expiresAt: new Date(Date.now() - 60_000) }
      });
      const expiredCookie = await harness.handle('/password/change', {
        headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
        body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
      });
      expect(expiredCookie.status).toBe(401);
      const expiredCookieBody = await expiredCookie.json();
      expect(expiredCookieBody.error.code).toBe('AUTHFN_SESSION_EXPIRED');

      const expiredBearer = await harness.handle('/password/change', {
        headers: { authorization: `Bearer ${account.token}` },
        body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
      });
      expect(expiredBearer.status).toBe(401);
      const expiredBearerBody = await expiredBearer.json();
      expect(expiredBearerBody.error.code).toBe('AUTHFN_SESSION_EXPIRED');

      // Revoke the session and verify AUTHFN_SESSION_REVOKED.
      await harness.database.update({
        model: 'sessions',
        namespace: 'authfn',
        where: [{ field: 'id', operator: 'eq', value: account.sessionId }],
        data: { expiresAt: new Date(Date.now() + 60_000), revokedAt: new Date() }
      });
      const revokedBearer = await harness.handle('/password/change', {
        headers: { authorization: `Bearer ${account.token}` },
        body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
      });
      expect(revokedBearer.status).toBe(401);
      expect((await revokedBearer.json()).error.code).toBe('AUTHFN_SESSION_REVOKED');

      // Disabled user reports AUTHFN_SESSION_REVOKED for both cookie and bearer.
      await harness.database.update({
        model: 'sessions',
        namespace: 'authfn',
        where: [{ field: 'id', operator: 'eq', value: account.sessionId }],
        data: { revokedAt: null }
      });
      await harness.database.update({
        model: 'users',
        namespace: 'authfn',
        where: [{ field: 'id', operator: 'eq', value: account.userId }],
        data: { metadata: { disabled: true } }
      });
      const disabledCookie = await harness.handle('/password/change', {
        headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
        body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
      });
      expect(disabledCookie.status).toBe(401);
      expect((await disabledCookie.json()).error.code).toBe('AUTHFN_SESSION_REVOKED');

      const disabledBearer = await harness.handle('/password/change', {
        headers: { authorization: `Bearer ${account.token}` },
        body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
      });
      expect(disabledBearer.status).toBe(401);
      expect((await disabledBearer.json()).error.code).toBe('AUTHFN_SESSION_REVOKED');

      expectNoSecretLeak(
        [
          invalidCurrentBody,
          shortPasswordBody,
          tooLongBody,
          compromisedBody,
          malformedBody,
          expiredCookieBody,
          expiredBearerBody,
          harness.events,
          consoleErrorSpy.mock.calls
        ],
        [
          INITIAL_PASSWORD,
          UPDATED_PASSWORD,
          WRONG_PASSWORD,
          COMPROMISED_PASSWORD,
          'short-pw',
          oversizedPassword,
          credential!.passwordHash
        ]
      );
    } finally {
      consoleErrorSpy.mockRestore();
      if (prevDebug === undefined) {
        delete process.env.AUTHFN_DEBUG_ERRORS;
      } else {
        process.env.AUTHFN_DEBUG_ERRORS = prevDebug;
      }
    }
  });

  it('rejects password change for an account that has no password credential without creating one', async () => {
    const harness = createHarness();
    const user = await createUser(
      { database: harness.database, namespace: 'authfn', plugins: [] },
      { primaryEmail: 'no-password@example.test' }
    );
    const issued = await issueSession(
      { database: harness.database, namespace: 'authfn', plugins: [] },
      {},
      { userId: user.id, primaryEmail: user.primaryEmail, methods: ['email-otp'] }
    );

    const response = await harness.handle('/password/change', {
      headers: { authorization: `Bearer ${issued.sessionToken}` },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe('AUTHFN_INVALID_CREDENTIALS');
    await expect(
      getPasswordCredentialByUserId({ database: harness.database, namespace: 'authfn' }, user.id)
    ).resolves.toBeNull();
  });

  it('allows a clean retry after rejected attempts without leftover state', async () => {
    const harness = createHarness({
      compromisedPasswordChecker: async ({ password }) => password === COMPROMISED_PASSWORD
    });
    const account = await harness.signUp();

    const wrongAttempt = await harness.handle('/password/change', {
      headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
      body: { currentPassword: WRONG_PASSWORD, newPassword: RETRY_PASSWORD }
    });
    expect(wrongAttempt.status).toBe(401);

    const policyAttempt = await harness.handle('/password/change', {
      headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: COMPROMISED_PASSWORD }
    });
    expect(policyAttempt.status).toBe(400);

    const retry = await harness.handle('/password/change', {
      headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: RETRY_PASSWORD }
    });
    expect(retry.status).toBe(200);
    expect((await retry.json()).data).toEqual({ passwordUpdated: true });

    await expect(
      harness.database.count({ model: 'password_credentials', namespace: 'authfn' })
    ).resolves.toBe(1);
    expect(
      (await harness.handle('/sign-in/password', { body: { email: TEST_EMAIL, password: INITIAL_PASSWORD } })).status
    ).toBe(401);
    expect(
      (await harness.handle('/sign-in/password', { body: { email: TEST_EMAIL, password: RETRY_PASSWORD } })).status
    ).toBe(200);
  });

  it('refuses to commit if the session is revoked while policy screening is in flight', async () => {
    let revokeDuringCheck: (() => Promise<void>) | undefined;
    const harness = createHarness({
      compromisedPasswordChecker: async () => {
        await revokeDuringCheck?.();
        return false;
      }
    });
    const account = await harness.signUp();
    revokeDuringCheck = async () => {
      await harness.database.update({
        model: 'sessions',
        namespace: 'authfn',
        where: [{ field: 'id', operator: 'eq', value: account.sessionId }],
        data: { revokedAt: new Date() }
      });
    };

    const response = await harness.handle('/password/change', {
      headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe('AUTHFN_SESSION_REVOKED');

    expect(
      (await harness.handle('/sign-in/password', { body: { email: TEST_EMAIL, password: INITIAL_PASSWORD } })).status
    ).toBe(200);
    expect(
      (await harness.handle('/sign-in/password', { body: { email: TEST_EMAIL, password: UPDATED_PASSWORD } })).status
    ).toBe(401);
  });

  it('keeps a password that was reset while the change was in flight', async () => {
    let resetDuringCheck: (() => Promise<unknown>) | undefined;
    const harness = createHarness({
      compromisedPasswordChecker: async () => {
        await resetDuringCheck?.();
        return false;
      }
    });
    const account = await harness.signUp();
    resetDuringCheck = () => updatePasswordCredential(
      { database: harness.database, namespace: 'authfn' },
      { userId: account.userId, password: RETRY_PASSWORD }
    );

    const response = await harness.handle('/password/change', {
      headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe('AUTHFN_INVALID_CREDENTIALS');

    const [updated, reset] = await Promise.all([UPDATED_PASSWORD, RETRY_PASSWORD].map((password) =>
      harness.handle('/sign-in/password', { body: { email: TEST_EMAIL, password } })
    ));
    expect(updated!.status).toBe(401);
    expect(reset!.status).toBe(200);
  });

  it('keeps a password that was reset right before the transaction, and the access gained with it', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    harness.hooks.before = once(({ method }) => method === 'transaction', async () => {
      await updatePasswordCredential(
        { database: harness.database, namespace: 'authfn' },
        { userId: account.userId, password: RETRY_PASSWORD }
      );
      expect(await harness.signInStatus(RETRY_PASSWORD)).toBe(200);
    });

    const response = await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD);
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe('AUTHFN_INVALID_CREDENTIALS');
    // The session of the sign-in with the reset password is still there.
    expect(await harness.activeSessionIds()).toHaveLength(2);
    // An account has one password, so this also proves the change was not written.
    expect(await harness.signInStatus(RETRY_PASSWORD)).toBe(200);
  });

  it('never makes the new password available when the session is revoked right before the transaction', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    const committed = vi.fn();
    harness.hooks.before = once(({ method }) => method === 'transaction', () => harness.revokeSession(account.sessionId));
    harness.hooks.after = (call) => { if (call.method === 'transaction') committed(); };

    const response = await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD);
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe('AUTHFN_SESSION_REVOKED');
    expect(committed).not.toHaveBeenCalled();
    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
  });

  it('never makes the new password available when the session expires during the transaction', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    const committed = vi.fn();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // The other sessions are ended first; the caller's session runs out right after that.
      const expireSession = once(isSessionSweep, () => vi.setSystemTime(Date.now() + 10 * 365 * 86_400_000));
      harness.hooks.after = async (call) => {
        await expireSession(call);
        if (call.method === 'transaction') committed();
      };

      const response = await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD);
      expect(response.status).toBe(401);
      expect((await response.json()).error.code).toBe('AUTHFN_SESSION_EXPIRED');
    } finally {
      vi.useRealTimers();
    }
    expect(committed).not.toHaveBeenCalled();
    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
  });

  it('keeps the old password usable for a retry when ending the other sessions fails', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
    harness.hooks.before = once(isSessionSweep, failDatabase);

    expect((await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD)).status).toBe(500);
    expect(await harness.activeSessionIds()).toHaveLength(2);
    // Only the old password lets this retry through.
    expect((await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD)).status).toBe(200);
    expect(await harness.activeSessionIds()).toEqual([account.sessionId]);
  });

  it('writes nothing after the commit', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    let committed = false;
    harness.hooks.after = ({ method }) => { committed ||= method === 'transaction'; };
    harness.hooks.before = () => { if (committed) failDatabase(); };

    expect((await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD)).status).toBe(200);
    expect(committed).toBe(true);
  });

  it.each([
    { refusal: 'reports no transactions', transactions: false },
    { refusal: 'refuses to start one', transactions: true }
  ])('is not available when the adapter $refusal, and changes nothing', async ({ transactions }) => {
    const harness = createHarness({}, { transactions });
    const account = await harness.signUp();
    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
    const stored = async () => Promise.all(['password_credentials', 'sessions'].map((model) =>
      harness.database.findMany({ model, namespace: 'authfn', where: [] })));
    const before = await stored();
    const writes: DatabaseCall[] = [];
    harness.hooks.before = (call) => {
      writes.push(call);
      if (call.method === 'transaction') failDatabase();
    };

    const response = await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD);
    expect(response.status).toBe(501);
    expect((await response.json()).error).toMatchObject({
      code: 'AUTHFN_NOT_IMPLEMENTED',
      message: 'Changing the password is not available on this database',
      retryable: false
    });
    expect(writes).toEqual(transactions ? [{ method: 'transaction', model: undefined }] : []);
    expect(await stored()).toEqual(before);
    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
  });

  it('locks the stored password in a sign-in only where the password can change', async () => {
    for (const transactions of [true, false]) {
      const harness = createHarness({}, { transactions });
      await harness.signUp();
      const locks: DatabaseCall[] = [];
      harness.hooks.before = (call) => { if (isCredentialWrite(call)) locks.push(call); };
      expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
      expect(locks).toHaveLength(transactions ? 1 : 0);
    }
  });

  it('discards the session and asks for a retry when a sign-in cannot lock the stored password', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    harness.hooks.before = once(isCredentialWrite, failDatabase);

    const response = await harness.handle('/sign-in/password', { body: { email: TEST_EMAIL, password: INITIAL_PASSWORD } });
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', retryable: true });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await harness.activeSessionIds()).toEqual([account.sessionId]);
    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
  });

  it('reports success when only the confirmation of the commit is lost', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    harness.hooks.after = ({ method }) => { if (method === 'transaction') failDatabase(); };

    expect((await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD)).status).toBe(200);
    expect(await harness.signInStatus(UPDATED_PASSWORD)).toBe(200);
  });

  it('says that the new password may be active when the commit cannot be confirmed', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    let lost = false;
    harness.hooks.after = ({ method }) => {
      if (method !== 'transaction') return;
      lost = true;
      failDatabase();
    };
    harness.hooks.before = () => { if (lost) failDatabase(); };

    const response = await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD);
    expect(response.status).toBe(500);
    expect((await response.json()).error).toMatchObject({
      code: 'AUTHFN_INTERNAL_ERROR',
      details: { passwordMayHaveChanged: true }
    });
  });

  it('says that the password was not updated when the commit fails', async () => {
    const harness = createHarness();
    const account = await harness.signUp();
    harness.hooks.before = once(({ method }) => method === 'commit', failDatabase);

    const response = await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD);
    expect(response.status).toBe(500);
    expect((await response.json()).error).toMatchObject({ message: 'Password could not be updated' });
    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
  });

  it.each([
    {
      source: 'an untyped checker error',
      status: 500,
      code: 'AUTHFN_INTERNAL_ERROR',
      fail: (secret: string) => new Error(`rejected ${secret}`, { cause: new Error(secret) })
    },
    {
      source: 'a typed checker error',
      status: 400,
      code: 'AUTHFN_VALIDATION_ERROR',
      fail: (secret: string) => new AuthFnValidationError(`rejected ${secret}`, { input: secret })
    },
    { source: 'a database error', status: 500, code: 'AUTHFN_INTERNAL_ERROR', fail: undefined }
  ])('keeps passwords and hashes out of logs and responses for $source', async ({ status, code, fail }) => {
    const harness = createHarness({
      compromisedPasswordChecker: async ({ password }) => {
        if (fail && password === UPDATED_PASSWORD) throw fail(password);
        return false;
      }
    });
    const account = await harness.signUp();
    if (!fail) {
      const { passwordHash } = (await getPasswordCredentialByUserId(
        { database: harness.database, namespace: 'authfn' },
        account.userId
      ))!;
      harness.hooks.before = (call) => {
        if (isCredentialWrite(call)) throw new Error(`failed query, params: ${passwordHash} ${UPDATED_PASSWORD}`);
      };
    }
    vi.stubEnv('AUTHFN_DEBUG_ERRORS', 'true');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD);
      const body = await response.json();
      expect(response.status).toBe(status);
      expect(body.error.code).toBe(code);
      expect(consoleErrorSpy).toHaveBeenCalled();
      expectNoSecretLeak(
        [body, harness.events, consoleErrorSpy.mock.calls],
        [INITIAL_PASSWORD, UPDATED_PASSWORD]
      );
    } finally {
      consoleErrorSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  const passwordLimit: AuthFnRateLimitConfig = {
    enabled: true,
    resolveClientIp: (request) => request.headers.get('cookie') ? '192.0.2.1' : '192.0.2.2',
    policies: { password: { ipLimit: 30, identifierLimit: 2, windowSeconds: 86_400 } }
  };

  it('limits current-password attempts per account like password sign-in', async () => {
    const harness = createHarness({}, { rateLimit: { ...passwordLimit, mode: 'local' } });
    const account = await harness.signUp();

    expect((await harness.change(account, WRONG_PASSWORD, UPDATED_PASSWORD)).status).toBe(401);
    expect((await harness.change(account, WRONG_PASSWORD, UPDATED_PASSWORD)).status).toBe(401);
    const limited = await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error).toMatchObject({
      code: 'AUTHFN_RATE_LIMITED',
      details: { path: '/auth/password/change', scope: 'password', dimension: 'identifier' }
    });
  });

  it('gives sign-in and password change one allowance with local counters', async () => {
    const harness = createHarness({}, { rateLimit: passwordLimit });
    const account = await harness.signUp();

    expect(await harness.signInStatus(WRONG_PASSWORD)).toBe(401);
    expect((await harness.change(account, WRONG_PASSWORD, UPDATED_PASSWORD)).status).toBe(401);
    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(429);
    expect((await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD)).status).toBe(429);
  });

  it('gives the client-IP resolver a request it can still read', async () => {
    const seen: string[] = [];
    const harness = createHarness({}, {
      rateLimit: {
        ...passwordLimit,
        resolveClientIp: async (request) => {
          seen.push(await request.clone().text());
          return '192.0.2.1';
        }
      }
    });
    const account = await harness.signUp();
    seen.length = 0;

    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
    expect((await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD)).status).toBe(200);
    // The router and the shared password allowance each ask once per request.
    expect(seen).toHaveLength(4);
    expect(seen.every((body) => body.includes(INITIAL_PASSWORD))).toBe(true);
  });

  it('calls the client-IP resolver as a method of its own config', async () => {
    const rateLimit = {
      ...passwordLimit,
      clientIp: '192.0.2.1',
      resolveClientIp() { return this.clientIp; }
    };
    const harness = createHarness({}, { rateLimit });
    const account = await harness.signUp();

    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(200);
    expect((await harness.change(account, INITIAL_PASSWORD, UPDATED_PASSWORD)).status).toBe(200);
  });

  it('gives sign-in and password change one allowance in a shared store, counting each attempt once', async () => {
    const counters = new Map<string, string>();
    const kv = {
      get: async (key: string) => counters.get(key) ?? null,
      set: async ({ key, value }: { key: string; value: string }) => { counters.set(key, value); }
    };
    const harness = createHarness({}, {
      // Sign-up counts as an attempt of the same address here.
      rateLimit: { ...passwordLimit, policies: { password: { ipLimit: 30, identifierLimit: 3, windowSeconds: 86_400 } } },
      stores: { kv } as unknown as AuthFnRuntimeConfig['stores']
    });
    const account = await harness.signUp();

    expect(await harness.signInStatus(WRONG_PASSWORD)).toBe(401);
    expect((await harness.change(account, WRONG_PASSWORD, UPDATED_PASSWORD)).status).toBe(401);
    expect(await harness.signInStatus(INITIAL_PASSWORD)).toBe(429);
  });

  it('keeps the password reset flow independent and registers changePassword in OpenAPI', async () => {
    const harness = createHarness();
    const account = await harness.signUp();

    const changed = await harness.handle('/password/change', {
      headers: { cookie: account.cookie, 'x-authfn-csrf': account.csrf! },
      body: { currentPassword: INITIAL_PASSWORD, newPassword: UPDATED_PASSWORD }
    });
    expect(changed.status).toBe(200);

    const resetStart = await harness.handle('/password/reset/start', {
      body: { email: TEST_EMAIL }
    });
    expect(resetStart.status).toBe(200);

    const resetComplete = await harness.handle('/password/reset/complete', {
      body: {
        email: TEST_EMAIL,
        code: harness.resetCodes.get(TEST_EMAIL),
        newPassword: RETRY_PASSWORD
      }
    });
    expect(resetComplete.status).toBe(200);
    expect((await resetComplete.json()).data).toEqual({ passwordUpdated: true });

    expect(
      (await harness.handle('/sign-in/password', { body: { email: TEST_EMAIL, password: UPDATED_PASSWORD } })).status
    ).toBe(401);
    expect(
      (await harness.handle('/sign-in/password', { body: { email: TEST_EMAIL, password: RETRY_PASSWORD } })).status
    ).toBe(200);

    const openApi = harness.server.openApi?.() as {
      paths?: Record<string, { post?: { operationId?: string } }>;
    };
    expect(openApi?.paths?.['/auth/password/change']?.post?.operationId).toBe('changePassword');
  });
});
