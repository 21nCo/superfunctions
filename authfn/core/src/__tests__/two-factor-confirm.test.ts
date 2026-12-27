import { describe, expect, it } from 'vitest';
import type { Adapter } from '@superfunctions/db';
import { authFnPasswordPlugin } from '@authfn/password';
import { authFnTwoFactorPlugin } from '@authfn/two-factor';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import type { AuthFnRuntimeConfig, AuthFnSessionRecord, AuthFnTwoFactorEnrollmentRecord } from '../index.js';
import { generateTotp } from './helpers.js';
import { createTestServer } from './test-server.js';

const CREDENTIALS = { email: 'ada@example.com', password: 'test-password-for-confirm' };
const MAX_FAILED_ATTEMPTS = 3;
const LOCKOUT_SECONDS = 600;

/**
 * A user with an enrollment that is not confirmed yet and two sessions. Both
 * were issued before the enrollment, so neither lists "two-factor".
 */
async function enrollingUser(
  options: { window?: number; wrapDatabase?: (base: Adapter) => Adapter } = {}
) {
  const { wrapDatabase, ...twoFactor } = options;
  let now = new Date('2026-03-22T00:00:00.000Z');
  const baseDatabase = memoryAdapter({ debug: false });
  const database = wrapDatabase ? wrapDatabase(baseDatabase) : baseDatabase;
  const config: AuthFnRuntimeConfig = {
    database,
    namespace: 'authfn',
    plugins: [authFnPasswordPlugin(), authFnTwoFactorPlugin()],
    pluginRuntime: {
      twoFactor: {
        now: () => new Date(now),
        encryptionKeyResolver: () => Buffer.alloc(32, 7),
        maxFailedAttempts: MAX_FAILED_ATTEMPTS,
        lockoutSeconds: LOCKOUT_SECONDS,
        ...twoFactor
      }
    }
  };
  const { router } = createTestServer(config);
  const send = (path: string, body: unknown, headers?: Record<string, string>) => router.handle(
    new Request(`https://account.example.com/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body)
    })
  );
  const openSession = async (path: string) => {
    const response = await send(path, CREDENTIALS);
    expect(response.status).toBe(200);
    const cookies = new Map(response.headers.getSetCookie().map((value) => {
      const pair = value.split(';', 1)[0]!;
      return [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)] as const;
    }));
    const headers = {
      cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      'x-authfn-csrf': cookies.get('authfn.csrf')!
    };
    return async (route: string, body: unknown) => {
      const result = await send(route, body, headers);
      return { status: result.status, body: await result.json() };
    };
  };
  const first = await openSession('/sign-up/password');
  const second = await openSession('/sign-in/password');
  const enrolled = await first('/2fa/enroll', {});
  expect(enrolled.status).toBe(200);
  const secret: string = enrolled.body.data.secret;

  return {
    confirm: (code: string) => first('/2fa/confirm', { code }),
    confirmFromSecondSession: (code: string) => second('/2fa/confirm', { code }),
    rightCode: (offsetSeconds = 0) => generateTotp(secret, new Date(now.getTime() + offsetSeconds * 1000)),
    /** Differs from every code the current window accepts. */
    wrongCode: () => {
      const accepted = [-30, 0, 30].map((seconds) => generateTotp(secret, new Date(now.getTime() + seconds * 1000)));
      return ['000000', '111111', '222222', '333333'].find((code) => !accepted.includes(code))!;
    },
    advanceSeconds: (seconds: number) => {
      now = new Date(now.getTime() + seconds * 1000);
    },
    enrollment: async () => {
      const [row] = await database.findMany<AuthFnTwoFactorEnrollmentRecord>({
        model: 'two_factor_enrollments', namespace: 'authfn', where: []
      });
      return structuredClone(row!);
    },
    /** Without the activity times, which every signed-in request moves on. */
    sessions: async () => {
      const rows = await database.findMany<AuthFnSessionRecord>({
        model: 'sessions', namespace: 'authfn', where: []
      });
      return structuredClone(rows).map(({ lastAuthenticatedAt: _seen, updatedAt: _touched, ...session }) => session);
    }
  };
}

function errorOf(result: { status: number; body: { error: Record<string, unknown> } }) {
  const { code, message, details, retryable } = result.body.error;
  return { status: result.status, code, message, details, retryable };
}

describe('two-factor confirm on a confirmed enrollment', () => {
  it('refuses a wrong code like the first confirm does and leaves the session as it was', async () => {
    const user = await enrollingUser();
    const firstRefusal = await user.confirm(user.wrongCode());
    expect(firstRefusal.status).toBeGreaterThanOrEqual(400);
    expect(firstRefusal.body.error.code).toBe('AUTHFN_2FA_INVALID_CODE');
    expect((await user.confirm(user.rightCode())).status).toBe(200);

    user.advanceSeconds(30);
    const enrollment = await user.enrollment();
    const sessions = await user.sessions();
    expect(sessions.filter((session) => session.methods.includes('two-factor'))).toHaveLength(1);

    const refused = await user.confirmFromSecondSession(user.wrongCode());

    expect(errorOf(refused)).toEqual(errorOf(firstRefusal));
    expect(await user.sessions()).toEqual(sessions);
    const after = await user.enrollment();
    expect(after.confirmedAt).toEqual(enrollment.confirmedAt);
    expect(after.failedAttemptCount).toBe(enrollment.failedAttemptCount! + 1);
  });

  it('locks after the limit of wrong codes, also for a right code', async () => {
    const user = await enrollingUser();
    expect((await user.confirm(user.rightCode())).status).toBe(200);
    user.advanceSeconds(30);
    const sessions = await user.sessions();

    for (let attempt = 0; attempt < MAX_FAILED_ATTEMPTS; attempt += 1) {
      expect((await user.confirmFromSecondSession(user.wrongCode())).body.error?.code).toBe('AUTHFN_2FA_INVALID_CODE');
    }
    const locked = await user.confirmFromSecondSession(user.rightCode());
    expect(locked.status).toBe(429);
    expect(locked.body.error).toMatchObject({
      code: 'AUTHFN_RATE_LIMITED',
      details: { reason: 'enrollment-locked' }
    });
    expect(await user.sessions()).toEqual(sessions);

    user.advanceSeconds(LOCKOUT_SECONDS);
    expect((await user.confirmFromSecondSession(user.rightCode())).status).toBe(200);
  });

  it('answers a right code as before, keeps confirmedAt and accepts the code once', async () => {
    // Only the current step is accepted, so the repeated code cannot match a
    // neighbouring step that happens to have the same digits.
    const user = await enrollingUser({ window: 0 });
    const confirmed = await user.confirm(user.rightCode());
    expect(confirmed.status).toBe(200);
    const { confirmedAt } = await user.enrollment();
    expect(confirmedAt).toBeTruthy();

    user.advanceSeconds(30);
    const code = user.rightCode();
    const repeated = await user.confirm(code);
    expect(repeated.status).toBe(200);
    expect(repeated.body.data).toEqual(confirmed.body.data);
    expect((await user.enrollment()).confirmedAt).toEqual(confirmedAt);

    const sessions = await user.sessions();
    const replayed = await user.confirmFromSecondSession(code);
    expect(replayed.body.error?.code).toBe('AUTHFN_2FA_INVALID_CODE');
    expect(await user.sessions()).toEqual(sessions);
    expect((await user.enrollment()).confirmedAt).toEqual(confirmedAt);
  });

  it.each([true, false])(
    'keeps the first confirmedAt when two confirmations start before confirmation (returning=%s)',
    async (returning) => {
      let seenInitialReads = 0;
      let firstReadArrived!: () => void;
      const firstReadDone = new Promise<void>((resolve) => {
        firstReadArrived = resolve;
      });
      let releaseSecond!: () => void;
      const secondCanContinue = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      let bothReadInitial!: () => void;
      const initialReadsDone = new Promise<void>((resolve) => {
        bothReadInitial = resolve;
      });

      const user = await enrollingUser({
        wrapDatabase: (base) => ({
          ...base,
          capabilities: {
            ...base.capabilities,
            operations: { ...base.capabilities.operations, returning }
          },
          async findOne(params) {
            const row = await base.findOne(params);
            if (
              params.model === 'two_factor_enrollments'
              && params.where.some((clause) => clause.field === 'userId')
              && row
              && (row as AuthFnTwoFactorEnrollmentRecord).confirmedAt === null
            ) {
              seenInitialReads += 1;
              if (seenInitialReads === 1) {
                firstReadArrived();
                await initialReadsDone;
              } else if (seenInitialReads === 2) {
                bothReadInitial();
                await secondCanContinue;
              }
            }
            return row;
          }
        })
      });

      const firstRequest = user.confirm(user.rightCode(-30));
      await firstReadDone;
      const secondRequest = user.confirmFromSecondSession(user.rightCode(0));

      const firstResult = await firstRequest;
      expect(firstResult.status).toBe(200);
      const firstConfirmedAt = (await user.enrollment()).confirmedAt;
      expect(firstConfirmedAt).toBeTruthy();

      user.advanceSeconds(5);
      releaseSecond();

      const secondResult = await secondRequest;
      expect(secondResult.status).toBe(200);
      expect((await user.enrollment()).confirmedAt).toEqual(firstConfirmedAt);
      const sessions = await user.sessions();
      expect(sessions.every((session) => session.methods.includes('two-factor'))).toBe(true);
    }
  );
});
