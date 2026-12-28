import { expect } from 'vitest';
import { authfn, authFnPlugins, type AuthFnHooks, type AuthFnRuntimeConfig } from 'authfn';
import { createTwoFactorEnrollment } from 'authfn/core/two-factor';
import { workspaceInstalled as hasWorkspaceInstall } from '../../../core/test-support/workspace-core.js';
import { authFnPasswordPlugin } from '../index.js';

export type TestDatabase = AuthFnRuntimeConfig['database'];
export type DatabaseCall = { method: 'create' | 'update' | 'updateMany' | 'deleteMany' | 'transaction' | 'commit'; model?: string };

export interface DatabaseHooks {
  /** `commit` is reported here only, once everything in the transaction is written. */
  before?: (call: DatabaseCall) => unknown;
  after?: (call: DatabaseCall) => unknown;
}

/** Runs the hooks around writes, also around those inside a transaction. */
export function hookDatabase<T extends object>(target: T, hooks: DatabaseHooks, transactions = true): T {
  return new Proxy(target, {
    get(_, property) {
      const value = Reflect.get(target, property);
      if (property === 'capabilities' && !transactions) {
        return { ...value, transactions: { supported: false, nested: false } };
      }
      if (typeof property !== 'string' || !['create', 'update', 'updateMany', 'deleteMany', 'transaction'].includes(property)) return value;
      return async (input: any, options?: unknown) => {
        const call = { method: property, model: input.model } as DatabaseCall;
        await hooks.before?.(call);
        const result = await value.call(target, property === 'transaction'
          ? async (trx: object) => {
            const written = await input(hookDatabase(trx, hooks, transactions));
            await hooks.before?.({ method: 'commit' });
            return written;
          }
          : input, options);
        await hooks.after?.(call);
        return result;
      };
    }
  });
}

/** Makes a hook that runs `action` on the first matching call only. */
export function once(matches: (call: DatabaseCall) => boolean, action: () => unknown) {
  let done = false;
  return async (call: DatabaseCall) => {
    if (done || !matches(call)) return;
    done = true;
    await action();
  };
}

/**
 * The two-factor plugin is another package, whose source resolves `authfn`
 * from the workspace. The release build installs this package alone, so tests
 * that sign in with a second factor run only where the workspace is installed.
 */
export const workspaceInstalled = hasWorkspaceInstall();
export const loadTwoFactorPlugin = async () =>
  (await import('../../../two-factor/src/index.js')).authFnTwoFactorPlugin();

export const EMAIL = 'account-holder@example.test';
export const OLD_PASSWORD = 'test-old-password-01';
export const NEW_PASSWORD = 'test-new-password-02';

/** A server with one signed-up account, whose session a password change keeps. */
export async function createAccount(
  database: TestDatabase,
  { secondFactor = false, hooks }: { secondFactor?: boolean; hooks?: Partial<AuthFnHooks> } = {}
) {
  const passwordPlugin = authFnPasswordPlugin();
  const twoFactor = { encryptionKeyResolver: () => Buffer.alloc(32, 7) };
  let resetCode = '';
  const server = authfn({
    namespace: 'authfn',
    plugins: secondFactor ? authFnPlugins(passwordPlugin, await loadTwoFactorPlugin()) : authFnPlugins(passwordPlugin)
  }).createServer({
    database,
    hooks,
    pluginRuntime: {
      password: {
        otp: {
          delivery: {
            async send(input: { code: string }) {
              resetCode = input.code;
              return { sent: true };
            }
          }
        }
      },
      twoFactor
    } as never
  });
  const post = async (path: string, body: unknown, token?: string) => {
    const response = await server.router.handle(new Request(`https://account.example.test/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body)
    }));
    return { status: response.status, cookies: response.headers.getSetCookie(), body: await response.json() };
  };

  const signUp = await post('/sign-up/password', { email: EMAIL, password: OLD_PASSWORD, sessionMode: 'bearer' });
  expect(signUp.status).toBe(200);
  const { token, session } = signUp.body.data as { token: string; session: { id: string; actorId: string } };
  let recoveryCodes: string[] = [];
  if (secondFactor) {
    const created = await createTwoFactorEnrollment(
      { database, namespace: 'authfn' },
      { id: session.actorId, primaryEmail: EMAIL } as never,
      twoFactor
    );
    recoveryCodes = created.recoveryCodes;
    await database.update({
      model: 'two_factor_enrollments',
      namespace: 'authfn',
      where: [{ field: 'id', operator: 'eq', value: created.enrollment.id }],
      data: { confirmedAt: new Date() }
    });
  }

  return {
    signIn: (password = OLD_PASSWORD) => post('/sign-in/password', { email: EMAIL, password, sessionMode: 'bearer' }),
    complete: (challengeId: string, code = 0) => post('/2fa/challenge', { challengeId, code: recoveryCodes[code] }),
    change: () => post('/password/change', { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD }, token),
    reset: async () => {
      await post('/password/reset/start', { email: EMAIL });
      return post('/password/reset/complete', { email: EMAIL, code: resetCode, newPassword: NEW_PASSWORD });
    },
    credential: () => database.findOne<Record<string, unknown>>({
      model: 'password_credentials',
      namespace: 'authfn',
      where: [{ field: 'userId', operator: 'eq', value: session.actorId }]
    }),
    /** Usable sessions other than the one the account holder signed up with. */
    otherActiveSessions: async () => (await database.findMany<{ id: string; revokedAt: Date | null }>({
      model: 'sessions',
      namespace: 'authfn',
      where: []
    })).filter((stored) => !stored.revokedAt && stored.id !== session.id),
    waitingChallenges: async () => secondFactor
      ? database.count({ model: 'two_factor_challenges', namespace: 'authfn', where: [] })
      : 0
  };
}
