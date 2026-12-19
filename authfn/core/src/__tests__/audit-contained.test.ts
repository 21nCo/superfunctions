import { scryptSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';

const scryptProbe = vi.hoisted(() => ({
  calls: 0,
  parallelism: [] as number[],
  options: [] as import('node:crypto').ScryptOptions[],
  inFlight: 0,
  maxInFlight: 0,
  delayMs: 0,
  pause: undefined as Promise<void> | undefined
}));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const scrypt = ((
    password: string,
    salt: string,
    length: number,
    options: import('node:crypto').ScryptOptions,
    callback: (error: Error | null, key: Buffer) => void
  ) => {
    scryptProbe.calls += 1;
    scryptProbe.parallelism.push(options.p ?? 1);
    scryptProbe.options.push(options);
    scryptProbe.inFlight += 1;
    scryptProbe.maxInFlight = Math.max(scryptProbe.maxInFlight, scryptProbe.inFlight);
    const run = () => actual.scrypt(password, salt, length, options, (error, key) => {
      scryptProbe.inFlight -= 1;
      callback(error, key);
    });
    if (scryptProbe.pause) {
      void scryptProbe.pause.then(run);
      return undefined;
    }
    if (scryptProbe.delayMs > 0) {
      setTimeout(run, scryptProbe.delayMs);
      return undefined;
    }
    return run();
  }) as typeof actual.scrypt;
  return { ...actual, scrypt };
});
import { authFnEmailOtpPlugin } from '@authfn/email-otp';
import { authFnPasswordPlugin } from '@authfn/password';
import type { AuthFnDeliveryRequest, AuthFnRuntimeConfig } from '../index.js';
import { AuthFnInternalError } from '../core/errors.js';
import {
  AUTHFN_LEGACY_PASSWORD_MAX_BYTES,
  AUTHFN_PASSWORD_KDF_CONCURRENCY,
  AUTHFN_PASSWORD_MAX_BYTES,
  createPasswordCredential,
  getPasswordCredentialByUserId,
  hashPassword,
  signInWithPassword,
  signUpWithPassword,
  updatePasswordCredential,
  verifyPassword
} from '../core/passwords.js';
import { createUser } from '../core/users.js';
import { AUTHFN_MAX_BODY_BYTES } from '../http/body-limit.js';
import { jsonSuccess, resolveRequestId } from '../http/envelopes.js';
import { createTestServer } from './test-server.js';

const PASSWORD = 'Sup3rSecurePassphrase!';
const OTHER_PASSWORD = 'An0therSecurePassphrase!';
const WRONG_PASSWORD = 'not-the-password';
const LEGACY_EMAIL = 'legacy@example.com';

function createDatabaseCounter(database: AuthFnRuntimeConfig['database']) {
  let calls = 0;
  const tracked = new Proxy(database, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        calls += 1;
        return value.apply(target, args);
      };
    }
  });
  return {
    database: tracked,
    reset() {
      calls = 0;
    },
    count() {
      return calls;
    }
  };
}

function streamedBody(byteLength: number): ReadableStream<Uint8Array> {
  const payload = new Uint8Array(byteLength);
  payload.fill(0x61);
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (sent) {
        controller.close();
        return;
      }
      sent = true;
      controller.enqueue(payload);
    }
  });
}

function oversizedStreamRequest(url: string): Request {
  const request = new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: streamedBody(AUTHFN_MAX_BODY_BYTES + 1),
    duplex: 'half'
  } as RequestInit);
  expect(request.headers.get('content-length')).toBeNull();
  return request;
}

function authFnTestConfig(
  database: AuthFnRuntimeConfig['database'],
  options?: { requireEmailVerifiedForSignIn?: boolean; rateLimit?: boolean }
): AuthFnRuntimeConfig {
  return {
    database,
    namespace: 'authfn',
    plugins: [
      authFnPasswordPlugin({
        requireEmailVerifiedForSignIn: options?.requireEmailVerifiedForSignIn
      })
    ],
    ...(options?.rateLimit
      ? { rateLimit: { enabled: true, mode: 'local' as const } }
      : {})
  };
}

function exposedError(error: unknown) {
  const authError = error as {
    code?: string;
    message?: string;
    status?: number;
    retryable?: boolean;
    details?: unknown;
  };
  return {
    code: authError.code,
    message: authError.message,
    status: authError.status,
    retryable: authError.retryable,
    details: authError.details
  };
}

async function errorBody(response: Response) {
  const body = await response.json() as {
    ok: boolean;
    requestId: string;
    error: { code: string; message: string; details?: { userId?: string; primaryEmail?: string; maxBytes?: number } };
  };
  const { requestId, ...rest } = body;
  return { requestId, rest };
}

describe('authfn contained audit fixes', () => {
  beforeEach(() => {
    scryptProbe.calls = 0;
    scryptProbe.parallelism = [];
    scryptProbe.options = [];
    scryptProbe.inFlight = 0;
    scryptProbe.maxInFlight = 0;
    scryptProbe.delayMs = 0;
    scryptProbe.pause = undefined;
  });

  it('rejects an oversized stream with no Content-Length before the database or scrypt', async () => {
    const tracked = createDatabaseCounter(memoryAdapter({ debug: false }));
    const auth = createTestServer(authFnTestConfig(tracked.database));
    tracked.reset();
    scryptProbe.calls = 0;

    const response = await auth.router.handle(
      oversizedStreamRequest('https://account.example.com/auth/sign-in/password')
    );
    expect(response.status).toBe(413);
    const body = await errorBody(response);
    expect(body.rest).toMatchObject({
      ok: false,
      error: {
        code: 'AUTHFN_VALIDATION_ERROR',
        details: { maxBytes: AUTHFN_MAX_BODY_BYTES }
      }
    });
    expect(scryptProbe.calls).toBe(0);
    expect(tracked.count()).toBe(0);
  });

  it('rejects an oversized stream from the rate limiter before counting or hashing', async () => {
    const tracked = createDatabaseCounter(memoryAdapter({ debug: false }));
    const auth = createTestServer(authFnTestConfig(tracked.database, { rateLimit: true }));
    tracked.reset();
    scryptProbe.calls = 0;

    const response = await auth.router.handle(
      oversizedStreamRequest('https://account.example.com/auth/sign-in/password')
    );
    expect(response.status).toBe(413);
    expect((await response.json()).error.code).toBe('AUTHFN_VALIDATION_ERROR');
    expect(scryptProbe.calls).toBe(0);
    expect(tracked.count()).toBe(0);
  });

  it('bounds raw body readers and preserves the original request on accepted requests', async () => {
    const auth = createTestServer(authFnTestConfig(memoryAdapter({ debug: false })));
    const request = jsonRequest('/auth/test-body', { value: 'test-value' });
    const requestId = resolveRequestId(request);
    let calls = 0;
    auth.router.addRoute({
      method: 'POST',
      path: '/test-body',
      async handler(routed) {
        calls += 1;
        expect(routed).toBe(request);
        expect(routed.bodyUsed).toBe(false);
        const data = await new Response(routed.body).json();
        return jsonSuccess(routed, data);
      }
    });

    const tooLarge = await auth.router.handler(oversizedStreamRequest(request.url));
    expect(tooLarge.status).toBe(413);
    expect(calls).toBe(0);
    const accepted = await auth.router.handler(request);
    await expect(accepted.json()).resolves.toMatchObject({ requestId, data: { value: 'test-value' } });
    expect(calls).toBe(1);
  });

  it('finishes the body check when a stream stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const auth = createTestServer(authFnTestConfig(memoryAdapter({ debug: false })));
      const response = auth.router.handle(new Request('https://account.example.com/auth/sign-in/password', {
        method: 'POST',
        body: new ReadableStream({
          start(controller) { controller.enqueue(new Uint8Array([0x7b])); }
        }),
        duplex: 'half'
      } as RequestInit));
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await response).status).toBe(408);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the body source for a request that was aborted before handling', async () => {
    const auth = createTestServer(authFnTestConfig(memoryAdapter({ debug: false })));
    const cancellation = vi.fn();
    const controller = new AbortController();
    const request = new Request('https://account.example.com/auth/sign-in/password', {
      method: 'POST',
      body: new ReadableStream({ cancel: cancellation }),
      signal: controller.signal,
      duplex: 'half'
    } as RequestInit);
    controller.abort();
    expect((await auth.router.handle(request)).status).toBe(408);
    expect(cancellation).toHaveBeenCalledOnce();
  });

  it('rejects an over-long password on signup, sign-in, and reset before the database or scrypt', async () => {
    const tracked = createDatabaseCounter(memoryAdapter({ debug: false }));
    const delivery = createDeliveryRecorder();
    const auth = createTestServer({
      ...authFnTestConfig(tracked.database),
      plugins: [authFnPasswordPlugin(), authFnEmailOtpPlugin()],
      pluginRuntime: {
        password: { otp: { delivery: delivery.provider, codeGenerator: () => '731942' } },
        emailOtp: { delivery: delivery.provider, codeGenerator: () => '731942' } }
    });
    const password = 'a'.repeat(AUTHFN_PASSWORD_MAX_BYTES + 1);
    const cases = [
      {
        url: 'https://account.example.com/auth/sign-up/password',
        body: { email: 'ada@example.com', password }
      },
      {
        url: 'https://account.example.com/auth/sign-in/password',
        body: { email: 'ada@example.com', password }
      },
      {
        url: 'https://account.example.com/auth/password/reset/complete',
        body: { email: 'ada@example.com', code: '731942', newPassword: password }
      }
    ];

    for (const input of cases) {
      tracked.reset();
      scryptProbe.calls = 0;
      const response = await auth.router.handle(new Request(input.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input.body)
      }));
      expect(response.status, input.url).toBe(400);
      const body = await errorBody(response);
      expect(body.rest.error).toMatchObject({
        code: 'AUTHFN_VALIDATION_ERROR',
        details: { field: 'password', maxBytes: AUTHFN_PASSWORD_MAX_BYTES }
      });
      expect(scryptProbe.calls, input.url).toBe(0);
      expect(tracked.count(), input.url).toBe(0);
    }
  });

  it.each([undefined, 'legacy'] as const)('signs up, signs in, and resets within the limits with password hash cost %s', async (passwordHashCost) => {
    const delivery = createDeliveryRecorder();
    const config = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      plugins: [authFnPasswordPlugin({ passwordHashCost }), authFnEmailOtpPlugin()],
      pluginRuntime: {
        password: { otp: { delivery: delivery.provider, codeGenerator: () => '731942' } },
        emailOtp: { delivery: delivery.provider, codeGenerator: () => '731942' } }
    } as AuthFnRuntimeConfig;
    const auth = createTestServer(config);

    const expectedHashPrefix = passwordHashCost === 'legacy' ? 'scrypt$16384$8$1$' : 'scrypt$16384$8$5$';
    const signUp = await auth.router.handle(jsonRequest('/auth/sign-up/password', {
      email: 'ada@example.com',
      password: PASSWORD
    }));
    expect(signUp.status).toBe(200);
    const { data } = await signUp.json() as { data: { session: { actorId: string } } };
    const credential = await getPasswordCredentialByUserId(config, data.session.actorId);
    expect(credential?.passwordHash.startsWith(expectedHashPrefix)).toBe(true);

    const signIn = await auth.router.handle(jsonRequest('/auth/sign-in/password', {
      email: 'ada@example.com',
      password: PASSWORD
    }));
    expect(signIn.status).toBe(200);
    await expect(getPasswordCredentialByUserId(config, data.session.actorId)).resolves.toEqual(credential);

    const start = await auth.router.handle(jsonRequest('/auth/password/reset/start', {
      email: 'ada@example.com'
    }));
    expect(start.status).toBe(200);

    const reset = await auth.router.handle(jsonRequest('/auth/password/reset/complete', {
      email: 'ada@example.com',
      code: delivery.codeFor('reset-password', 'ada@example.com'),
      newPassword: OTHER_PASSWORD
    }));
    expect(reset.status).toBe(200);
    const updated = await getPasswordCredentialByUserId(config, data.session.actorId);
    expect(updated?.passwordHash.startsWith(expectedHashPrefix)).toBe(true);
    const afterReset = await auth.router.handle(jsonRequest('/auth/sign-in/password', {
      email: 'ada@example.com',
      password: OTHER_PASSWORD
    }));
    expect(afterReset.status).toBe(200);
  });

  it.each(['beforeSessionIssue', 'afterSessionIssue'] as const)('discards a sign-in session if a reset finishes during %s', async (hook) => {
    const email = 'ada@example.com';
    const delivery = createDeliveryRecorder();
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    const signedUp = await signUpWithPassword(config, {}, { email, password: PASSWORD });
    let sessionReady!: () => void;
    let allowSession!: () => void;
    const ready = new Promise<void>((resolve) => { sessionReady = resolve; });
    const waitForReset = new Promise<void>((resolve) => { allowSession = resolve; });
    const afterSessionIssue = vi.fn();
    const events: string[] = [];
    const pauseForReset = async () => {
      sessionReady();
      await waitForReset;
    };
    const auth = createTestServer({
      ...config,
      hooks: {
        beforeSessionIssue: hook === 'beforeSessionIssue' ? pauseForReset : undefined,
        async afterSessionIssue() {
          afterSessionIssue();
          if (hook === 'afterSessionIssue') await pauseForReset();
        }
      },
      observability: {
        events: { async emit(event) { events.push(event.type); } }
      } as AuthFnRuntimeConfig['observability'],
      pluginRuntime: { password: { otp: { delivery: delivery.provider } } }
    });

    const signIn = auth.router.handle(jsonRequest('/auth/sign-in/password', { email, password: PASSWORD }));
    await ready;
    try {
      const start = await auth.router.handle(jsonRequest('/auth/password/reset/start', { email }));
      expect(start.status).toBe(200);
      const reset = await auth.router.handle(jsonRequest('/auth/password/reset/complete', {
        email,
        code: delivery.codeFor('reset-password', email),
        newPassword: OTHER_PASSWORD
      }));
      expect(reset.status).toBe(200);
    } finally {
      allowSession();
    }
    const rejected = await signIn;
    expect(rejected.status).toBe(401);
    expect(rejected.headers.has('set-cookie')).toBe(false);
    expect(afterSessionIssue).toHaveBeenCalledTimes(hook === 'afterSessionIssue' ? 1 : 0);
    expect(events).not.toContain('authfn.session.issued');
    const sessions = await config.database.findMany<{ revokedAt: Date | null }>({
      model: 'sessions',
      where: [{ field: 'userId', operator: 'eq', value: signedUp.user.id }],
      namespace: config.namespace
    });
    expect(sessions).toEqual([expect.objectContaining({ revokedAt: expect.any(Date) })]);
  });

  it('returns invalid credentials when account cleanup already removed the stale session', async () => {
    const email = 'ada@example.com';
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    const { user, credential } = await signUpWithPassword(config, {}, { email, password: PASSWORD });
    const auth = createTestServer({
      ...config,
      hooks: {
        async afterSessionIssue(_context, session) {
          for (const [model, id] of [
            ['password_credentials', credential.id],
            ['sessions', session.id],
            ['users', user.id]
          ]) {
            await config.database.delete({
              model,
              where: [{ field: 'id', operator: 'eq', value: id }],
              namespace: config.namespace
            });
          }
        }
      }
    });
    const response = await auth.router.handle(jsonRequest('/auth/sign-in/password', { email, password: PASSWORD }));
    expect(response.status).toBe(401);
    expect(response.headers.has('set-cookie')).toBe(false);
    expect((await errorBody(response)).rest.error).toEqual({
      code: 'AUTHFN_INVALID_CREDENTIALS',
      message: 'Invalid email or password',
      retryable: false
    });
  });

  it('leaves the reset code unspent when it expires during password preparation', async () => {
    const email = 'ada@example.com';
    const delivery = createDeliveryRecorder();
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    await signUpWithPassword(config, {}, { email, password: PASSWORD });
    let now = new Date('2026-01-01T00:00:00Z');
    const auth = createTestServer({
      ...config,
      plugins: [authFnPasswordPlugin({
        compromisedPasswordChecker: async () => {
          now = new Date(now.getTime() + 1_000);
          return false;
        }
      })],
      pluginRuntime: {
        password: { otp: { delivery: delivery.provider, challengeTtlSeconds: 1, now: () => now } }
      }
    });
    const start = await auth.router.handle(jsonRequest('/auth/password/reset/start', { email }));
    expect(start.status).toBe(200);
    const reset = await auth.router.handle(jsonRequest('/auth/password/reset/complete', {
      email,
      code: delivery.codeFor('reset-password', email),
      newPassword: OTHER_PASSWORD
    }));
    expect((await errorBody(reset)).rest.error.code).toBe('AUTHFN_OTP_EXPIRED');
    const rows = await config.database.findMany<{ consumedAt: Date | null }>({
      model: 'otp_challenges',
      where: [{ field: 'email', operator: 'eq', value: email }],
      namespace: config.namespace
    });
    expect(rows).toEqual([expect.objectContaining({ consumedAt: null })]);
  });

  it('runs both costs in the same order before rejecting a sign-in', async () => {
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    const legacy = await signUpLegacyUser(config);
    const currentEmail = 'current@example.com';
    const noPasswordEmail = 'no-password@example.com';
    const unusableEmail = 'unusable@example.com';
    await signUpWithPassword(config, {}, { email: currentEmail, password: PASSWORD });
    await createUser(config, { primaryEmail: noPasswordEmail });
    const unusable = await createUser(config, { primaryEmail: unusableEmail });
    await createPasswordCredential(config, { userId: unusable.id, passwordHash: 'invalid-format' });

    const invalid = {
      code: 'AUTHFN_INVALID_CREDENTIALS',
      message: 'Invalid email or password',
      status: 401,
      retryable: false,
      details: undefined
    };
    const emails = [LEGACY_EMAIL, currentEmail, noPasswordEmail, unusableEmail, 'missing@example.com'];
    for (const email of emails) {
      const start = scryptProbe.parallelism.length;
      const error = await signInWithPassword(config, { email, password: WRONG_PASSWORD }, {
        requireEmailVerifiedForSignIn: true
      }).catch(exposedError);
      expect(error).toEqual(invalid);
      expect(scryptProbe.parallelism.slice(start)).toEqual([5, 1]);
    }

    const start = scryptProbe.parallelism.length;
    await expect(signInWithPassword(config, { email: LEGACY_EMAIL, password: PASSWORD }, {
      requireEmailVerifiedForSignIn: true
    })).rejects.toMatchObject({
      code: 'AUTHFN_EMAIL_NOT_VERIFIED',
      status: 403,
      details: { primaryEmail: LEGACY_EMAIL, userId: legacy.user.id }
    });
    expect(scryptProbe.parallelism.slice(start)).toEqual([5, 1]);
    await expect(getPasswordCredentialByUserId(config, legacy.user.id)).resolves.toEqual(legacy.credential);
  });

  it('lets concurrent valid legacy sign-ins use the same upgraded credential', async () => {
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    const { user, credential } = await signUpLegacyUser(config);
    const input = { email: LEGACY_EMAIL, password: PASSWORD };
    const [first, second] = await Promise.all([
      signInWithPassword(config, input),
      signInWithPassword(config, input)
    ]);

    expect(first.credential.id).toBe(credential.id);
    expect(first.credential.passwordHash).toMatch(/^scrypt\$16384\$8\$5\$/);
    expect(second.credential).toEqual(first.credential);
    await expect(verifyPassword(PASSWORD, first.credential.passwordHash)).resolves.toBe(true);
    await expect(getPasswordCredentialByUserId(config, user.id)).resolves.toEqual(first.credential);
    await expect(signInWithPassword(config, input, { passwordHashCost: 'legacy' })).resolves.toEqual(first);
  });

  it.each([
    ['a different password', OTHER_PASSWORD],
    ['the same password', PASSWORD]
  ])('keeps a concurrent reset to %s and rejects the stale legacy sign-in', async (_description, replacement) => {
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    const { user } = await signUpLegacyUser(config);
    const read = config.database.findOne.bind(config.database);
    const spy = vi.spyOn(config.database, 'findOne');
    spy.mockImplementation(async (query) => {
      const found = await read(query);
      if (query.model === 'password_credentials') {
        spy.mockRestore();
        await updatePasswordCredential(config, { userId: user.id, password: replacement });
      }
      return found;
    });

    await expect(signInWithPassword(config, { email: LEGACY_EMAIL, password: PASSWORD }))
      .rejects.toMatchObject({ code: 'AUTHFN_INVALID_CREDENTIALS' });
    await expect(signInWithPassword(config, { email: LEGACY_EMAIL, password: replacement }))
      .resolves.toMatchObject({ user: { id: user.id } });
  });

  it('does not upgrade the hash of a sign-in cancelled after its password matched', async () => {
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    const { user, credential } = await signUpLegacyUser(config);
    // Aborts once the queue slot and both derivations have passed their checks, before the upgrade write.
    let checks = 0;
    const signal = {
      get aborted() { return checks > 3; },
      reason: new DOMException('The operation was aborted.', 'AbortError'),
      throwIfAborted() {
        checks += 1;
        if (checks > 3) throw this.reason;
      },
      addEventListener() {},
      removeEventListener() {}
    } as unknown as AbortSignal;

    await expect(signInWithPassword(config, { email: LEGACY_EMAIL, password: PASSWORD }, {
      request: { signal } as Request
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(checks).toBe(4);
    await expect(getPasswordCredentialByUserId(config, user.id)).resolves.toEqual(credential);
  });

  it.each([
    ['an unreadable stored hash', 'authfn.password.hash_invalid'],
    ['a failed upgrade write', 'authfn.password.hash_upgrade_failed'],
    ['an upgrade write that changes nothing', 'authfn.password.hash_upgrade_failed'],
    ['an upgrade write the column truncates', 'authfn.password.hash_upgrade_failed'],
    ['a truncated upgrade whose confirmation read fails', 'authfn.password.hash_upgrade_failed'],
    ['a complete upgrade whose confirmation read fails', 'authfn.password.hash_upgrade_failed']
  ] as const)('reports %s to observability', async (label, type) => {
    const events: Array<{ type: string; userId?: string; outcome?: string }> = [];
    const config: AuthFnRuntimeConfig = {
      ...authFnTestConfig(memoryAdapter({ debug: false })),
      observability: { events: { emit: async (event: { type: string }) => { events.push(event); } } } as never
    };
    const { user, credential } = await signUpLegacyUser(config);
    if (label === 'an unreadable stored hash') {
      await config.database.updateMany({
        model: 'password_credentials',
        where: [{ field: 'id', operator: 'eq', value: credential.id }],
        data: { passwordHash: credential.passwordHash.slice(0, 100) },
        namespace: 'authfn'
      });
      await expect(signInWithPassword(config, { email: LEGACY_EMAIL, password: PASSWORD }))
        .rejects.toMatchObject({ code: 'AUTHFN_INVALID_CREDENTIALS' });
    } else if (label === 'a failed upgrade write') {
      vi.spyOn(config.database, 'updateMany').mockRejectedValueOnce(new RangeError('value too long'));
      vi.spyOn(config.database, 'update').mockRejectedValueOnce(new RangeError('value too long'));
      await expect(signInWithPassword(config, { email: LEGACY_EMAIL, password: PASSWORD }))
        .resolves.toMatchObject({ credential: { passwordHash: credential.passwordHash } });
    } else if (label !== 'an upgrade write that changes nothing') {
      // A non-strict column that cuts the 149-character upgrade to 128 (or,
      // for a complete upgrade, a column wide enough to keep it).
      let wrote = false;
      const width = label.includes('complete') ? Infinity : 128;
      const truncate = <T extends { data: Record<string, unknown> }>(query: T): T => {
        wrote = true;
        return typeof query.data.passwordHash === 'string' && query.data.passwordHash.length > width
          ? { ...query, data: { ...query.data, passwordHash: query.data.passwordHash.slice(0, width) } }
          : query;
      };
      const updateMany = config.database.updateMany.bind(config.database);
      const update = config.database.update.bind(config.database);
      const findOne = config.database.findOne.bind(config.database);
      vi.spyOn(config.database, 'updateMany').mockImplementation(((query: never) => updateMany(truncate(query))) as never);
      vi.spyOn(config.database, 'update').mockImplementation(((query: never) => update(truncate(query))) as never);
      const readFails = label.endsWith('confirmation read fails');
      const findOneSpy = vi.spyOn(config.database, 'findOne').mockImplementation(((query: never) => {
        if (readFails && wrote) {
          wrote = false;
          return Promise.reject(new Error('connection lost'));
        }
        return findOne(query);
      }) as never);
      const signIn = signInWithPassword(config, { email: LEGACY_EMAIL, password: PASSWORD });
      await (readFails
        ? expect(signIn).rejects.toThrow('connection lost')
        : expect(signIn).resolves.toMatchObject({ credential: { passwordHash: credential.passwordHash } }));
      findOneSpy.mockRestore();
      const stored = await getPasswordCredentialByUserId(config, user.id);
      // A complete upgrade stays: another sign-in may already have read it.
      if (label.includes('complete')) expect(stored?.passwordHash).toMatch(/^scrypt\$16384\$8\$5\$/);
      else expect(stored?.passwordHash).toBe(credential.passwordHash);
    } else {
      // A trigger or adapter that ignores the write: no error, no change.
      vi.spyOn(config.database, 'updateMany').mockResolvedValueOnce(0);
      vi.spyOn(config.database, 'update').mockResolvedValueOnce(null as never);
      await expect(signInWithPassword(config, { email: LEGACY_EMAIL, password: PASSWORD }))
        .resolves.toMatchObject({ credential: { passwordHash: credential.passwordHash } });
    }
    expect(events).toContainEqual(expect.objectContaining({ type, userId: user.id, outcome: 'error' }));
  });

  it('keeps a legacy-mode session when another server upgrades the hash during session issue', async () => {
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    const { user } = await signUpLegacyUser(config);
    const input = { email: LEGACY_EMAIL, password: PASSWORD };
    const upgrade = vi.fn(async () => { await signInWithPassword(config, input); });
    const auth = createTestServer({
      ...config,
      plugins: [authFnPasswordPlugin({ passwordHashCost: 'legacy' })],
      hooks: { afterSessionIssue: upgrade }
    });

    const response = await auth.router.handle(jsonRequest('/auth/sign-in/password', input));
    expect(response.status).toBe(200);
    expect(upgrade).toHaveBeenCalledTimes(1);
    const credential = await getPasswordCredentialByUserId(config, user.id);
    expect(credential?.passwordHash).toMatch(/^scrypt\$16384\$8\$5\$/);
  });

  it.each([
    ['a missing hash', false, { code: 'AUTHFN_INVALID_CREDENTIALS' }],
    ['an aborted request', true, { name: 'AbortError' }]
  ] as const)('rejects %s at the credential recheck', async (_description, abort, error) => {
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    await signUpLegacyUser(config);
    const controller = new AbortController();
    const read = config.database.findOne.bind(config.database);
    const spy = vi.spyOn(config.database, 'findOne');
    let credentialReads = 0;
    spy.mockImplementation(async (query) => {
      const found = await read(query);
      if (query.model !== 'password_credentials' || ++credentialReads < 2) return found;
      spy.mockRestore();
      if (abort) {
        controller.abort();
        return found;
      }
      return { ...found, passwordHash: undefined };
    });

    const request = new Request('https://account.example.com/auth/sign-in/password', { signal: controller.signal });
    await expect(signInWithPassword(config, { email: LEGACY_EMAIL, password: PASSWORD }, {
      passwordHashCost: 'legacy',
      request
    })).rejects.toMatchObject(error);
  });

  it('returns the same public sign-in error for a missing account and a wrong password', async () => {
    const auth = createTestServer(authFnTestConfig(memoryAdapter({ debug: false }), {
      requireEmailVerifiedForSignIn: true
    }));
    await auth.router.handle(jsonRequest('/auth/sign-up/password', {
      email: 'ada@example.com',
      password: PASSWORD
    }));

    const missing = await auth.router.handle(jsonRequest('/auth/sign-in/password', {
      email: 'missing@example.com',
      password: WRONG_PASSWORD
    }));
    const wrong = await auth.router.handle(jsonRequest('/auth/sign-in/password', {
      email: 'ada@example.com',
      password: 'too-short'
    }));
    const unverifiedWrong = await auth.router.handle(jsonRequest('/auth/sign-in/password', {
      email: 'ada@example.com',
      password: 'still-not-the-password'
    }));
    const unverified = await auth.router.handle(jsonRequest('/auth/sign-in/password', {
      email: 'ada@example.com',
      password: PASSWORD
    }));

    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unverifiedWrong.status).toBe(401);
    const missingBody = await errorBody(missing);
    const wrongBody = await errorBody(wrong);
    const unverifiedWrongBody = await errorBody(unverifiedWrong);
    expect(missingBody.rest).toEqual(wrongBody.rest);
    expect(unverifiedWrongBody.rest).toEqual(missingBody.rest);
    expect(JSON.stringify(missingBody.rest)).not.toContain('userId');

    expect(unverified.status).toBe(403);
    const unverifiedBody = await errorBody(unverified);
    expect(unverifiedBody.rest.error).toMatchObject({
      code: 'AUTHFN_EMAIL_NOT_VERIFIED',
      details: { primaryEmail: 'ada@example.com' }
    });
    expect(unverifiedBody.rest.error.details?.userId).toEqual(expect.any(String));
  });

  it('verifies hashes written by the previous scrypt implementation', async () => {
    const salt = Buffer.from('test-password!!!').toString('base64url');
    const digest = scryptSync(PASSWORD, salt, 64).toString('base64url');
    const legacy = `scrypt$16384$8$1$${salt}$${digest}`;
    await expect(verifyPassword(PASSWORD, legacy)).resolves.toBe(true);

    const written = await hashPassword(PASSWORD, undefined, 'legacy');
    const parts = written.split('$');
    expect(parts.slice(0, 4)).toEqual(['scrypt', '16384', '8', '1']);
    expect(parts[5]).toBe(scryptSync(PASSWORD, parts[4]!, 64).toString('base64url'));
  });

  it('rejects a stored hash whose parameters or digest size differ before scrypt', async () => {
    const salt = Buffer.from('test-password!!!').toString('base64url');
    const digest = Buffer.alloc(64, 0x2e).toString('base64url');
    await expect(verifyPassword(PASSWORD, `scrypt$1073741824$8$1$${salt}$${digest}`))
      .rejects.toBeInstanceOf(AuthFnInternalError);
    await expect(verifyPassword(PASSWORD, `scrypt$16384$8$7$${salt}$${digest}`))
      .rejects.toBeInstanceOf(AuthFnInternalError);
    await expect(verifyPassword(PASSWORD, `scrypt$16384$8$1$${salt}$aa`))
      .rejects.toBeInstanceOf(AuthFnInternalError);
    expect(scryptProbe.calls).toBe(0);
  });

  it('bounds over-limit sign-in before lookup and uses identical scrypt costs at the ceiling', async () => {
    const tracked = createDatabaseCounter(memoryAdapter({ debug: false }));
    const config = authFnTestConfig(tracked.database);
    const user = await createUser(config, { primaryEmail: LEGACY_EMAIL });
    await createPasswordCredential(config, { userId: user.id, passwordHash: 'invalid-format' });
    const options = { allowLegacyLongPasswords: true };
    const password = 'é'.repeat(AUTHFN_LEGACY_PASSWORD_MAX_BYTES / 2);
    tracked.reset();
    await expect(signInWithPassword(config, { email: LEGACY_EMAIL, password: password + 'x' }, options))
      .rejects.toMatchObject({ status: 400, details: { maxBytes: 65_536 } });
    expect(tracked.count()).toBe(0);
    expect(scryptProbe.calls).toBe(0);

    for (const email of [LEGACY_EMAIL, 'missing@example.com']) {
      const start = scryptProbe.calls;
      await expect(signInWithPassword(config, { email, password }, options))
        .rejects.toMatchObject({ status: 401, code: 'AUTHFN_INVALID_CREDENTIALS' });
      expect(scryptProbe.options.slice(start)).toEqual([
        { N: 16384, r: 8, p: 5, maxmem: 32 * 1024 * 1024 },
        { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }
      ]);
    }
  });

  it('shares the scrypt queue and honors queued and active cancellation for over-limit sign-in', async () => {
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    const input = { email: 'missing@example.com', password: 'a'.repeat(AUTHFN_LEGACY_PASSWORD_MAX_BYTES) };
    const attempt = (request: Request) => signInWithPassword(config, input, {
      allowLegacyLongPasswords: true,
      request
    });
    let resume!: () => void;
    scryptProbe.pause = new Promise<void>((resolve) => { resume = resolve; });
    const activeAbort = new AbortController();
    const queuedAbort = new AbortController();
    const active = Array.from({ length: AUTHFN_PASSWORD_KDF_CONCURRENCY - 1 }, () => hashPassword(PASSWORD));
    const url = 'https://account.example.com/auth/sign-in/password';
    const activeRequest = new Request(url, { signal: activeAbort.signal });
    const canceledActive = expect(attempt(activeRequest)).rejects.toMatchObject({ name: 'AbortError' });
    const queuedRequest = new Request(url, { signal: queuedAbort.signal });
    const listen = vi.spyOn(queuedRequest.signal, 'addEventListener');
    const canceledQueued = expect(attempt(queuedRequest)).rejects.toMatchObject({ name: 'AbortError' });
    try {
      await vi.waitFor(() => {
        expect(scryptProbe.calls).toBe(AUTHFN_PASSWORD_KDF_CONCURRENCY);
        expect(listen).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
      });
      queuedAbort.abort();
      await canceledQueued;
    } finally {
      queuedAbort.abort();
      activeAbort.abort();
      resume();
      await Promise.all([...active, canceledActive, canceledQueued]);
    }
    expect(scryptProbe.calls).toBe(AUTHFN_PASSWORD_KDF_CONCURRENCY);
    expect(scryptProbe.maxInFlight).toBe(AUTHFN_PASSWORD_KDF_CONCURRENCY);
  });

  it('keeps the normal byte limit and current hash format for password writes with compatibility enabled', async () => {
    const delivery = createDeliveryRecorder();
    const checker = vi.fn(() => false);
    const config = authFnTestConfig(memoryAdapter({ debug: false }));
    const auth = createTestServer({
      ...config,
      plugins: [authFnPasswordPlugin({ allowLegacyLongPasswords: true, compromisedPasswordChecker: checker })],
      pluginRuntime: { password: { otp: { delivery: delivery.provider } } }
    });
    const email = 'existing@example.com';
    const password = 'é'.repeat(AUTHFN_PASSWORD_MAX_BYTES / 2);
    const signUp = await auth.router.handle(jsonRequest('/auth/sign-up/password', { email, password }));
    expect(signUp.status).toBe(200);
    const { data } = await signUp.json() as { data: { session: { actorId: string } } };
    const userId = data.session.actorId;
    const credential = await getPasswordCredentialByUserId(config, userId);
    const [scheme, n, r, p, salt, digest, ...rest] = credential!.passwordHash.split('$');
    expect([scheme, n, r, p, rest]).toEqual(['scrypt', '16384', '8', '5', []]);
    expect(Buffer.from(salt!, 'base64url')).toHaveLength(16);
    expect(digest).toBe(scryptSync(password, salt!, 64, { N: 16384, r: 8, p: 5 }).toString('base64url'));
    const signIn = await auth.router.handle(jsonRequest('/auth/sign-in/password', { email, password }));
    expect(signIn.status).toBe(200);

    const tooLong = password + 'x';
    const start = scryptProbe.calls;
    checker.mockClear();
    const rejectedSignUp = await auth.router.handle(jsonRequest('/auth/sign-up/password', {
      email: 'new@example.com', password: tooLong
    }));
    const rejectedReset = await auth.router.handle(jsonRequest('/auth/password/reset/complete', {
      email, code: '000000', newPassword: tooLong
    }));
    for (const response of [rejectedSignUp, rejectedReset]) {
      expect(response.status).toBe(400);
      expect((await errorBody(response)).rest.error.details?.maxBytes).toBe(1024);
    }
    await expect(updatePasswordCredential(config, { userId, password: tooLong }))
      .rejects.toMatchObject({ status: 400, details: { maxBytes: 1024 } });
    expect(checker).not.toHaveBeenCalled();
    expect(scryptProbe.calls).toBe(start);
    await expect(getPasswordCredentialByUserId(config, userId)).resolves.toEqual(credential);
  });

  it('keeps the invalid-credentials result for the Python scrypt format', async () => {
    const salt = Buffer.alloc(16, 0x2e).toString('hex');
    const digest = Buffer.alloc(64, 0x2e).toString('hex');
    await expect(verifyPassword(PASSWORD, `scrypt$16384$8$1$${salt}$${digest}`)).resolves.toBe(false);
    expect(scryptProbe.calls).toBe(1);
  });

  it('runs at most the configured number of scrypt operations at once', async () => {
    scryptProbe.delayMs = 30;
    scryptProbe.calls = 0;
    scryptProbe.maxInFlight = 0;
    await Promise.all(Array.from({ length: 8 }, () => hashPassword(PASSWORD)));
    expect(scryptProbe.calls).toBe(8);
    expect(scryptProbe.maxInFlight).toBeGreaterThan(0);
    expect(scryptProbe.maxInFlight).toBeLessThanOrEqual(AUTHFN_PASSWORD_KDF_CONCURRENCY);
  });

  it('rejects password work that exceeds the pending limit and frees a canceled place', async () => {
    scryptProbe.delayMs = 15;
    const controller = new AbortController();
    const active = Array.from({ length: AUTHFN_PASSWORD_KDF_CONCURRENCY }, () => hashPassword(PASSWORD));
    const canceled = expect(hashPassword(PASSWORD, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const pending = Array.from({ length: 15 }, () => hashPassword(PASSWORD));
    await expect(hashPassword(PASSWORD)).rejects.toMatchObject({ status: 429, retryable: true });
    controller.abort();
    const replacement = hashPassword(PASSWORD);
    await Promise.all([canceled, ...active, ...pending, replacement]);
    expect(scryptProbe.calls).toBe(active.length + pending.length + 1);
  });
});

function signUpLegacyUser(config: AuthFnRuntimeConfig) {
  return signUpWithPassword(config, {}, { email: LEGACY_EMAIL, password: PASSWORD }, {
    policy: { passwordHashCost: 'legacy' }
  });
}

function jsonRequest(path: string, body: unknown): Request {
  return new Request(`https://account.example.com${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function createDeliveryRecorder() {
  const codes = new Map<string, string>();
  return {
    provider: {
      async send(input: AuthFnDeliveryRequest) {
        codes.set(`${input.purpose}:${input.email}`, input.code);
        return { sent: true };
      }
    },
    codeFor(purpose: string, email: string) {
      const code = codes.get(`${purpose}:${email}`);
      if (!code) {
        throw new Error(`no code for ${purpose}`);
      }
      return code;
    }
  };
}
