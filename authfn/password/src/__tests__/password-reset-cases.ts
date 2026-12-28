import { expect } from 'vitest';
import {
  createAccount, hookDatabase, NEW_PASSWORD, once,
  type DatabaseCall, type DatabaseHooks, type TestDatabase
} from './helpers.js';

const TABLES = ['users', 'password_credentials', 'sessions', 'two_factor_enrollments', 'two_factor_challenges'];

const isCall = (method: DatabaseCall['method'], model?: string) => (call: DatabaseCall) =>
  call.method === method && call.model === model;

/** From its source, like the two-factor plugin in `helpers.ts`. */
export const loadEmailOtpPlugin = async () => (await import('../../../email-otp/src/index.js')).authFnEmailOtpPlugin();

/** What a password reset of a verified email does in its transaction, in this order. */
export const RESET_STEPS = [
  { step: 'saves the password', matches: isCall('update', 'password_credentials'), always: true },
  // Only with the two-factor plugin.
  { step: 'removes the unfinished sign-ins', matches: isCall('deleteMany', 'two_factor_challenges'), always: false },
  { step: 'ends the sessions', matches: isCall('updateMany', 'sessions'), always: true },
  { step: 'commits', matches: isCall('commit'), always: true }
];

/** An account whose email is verified. */
export async function createVerifiedAccount(database: TestDatabase, options: { secondFactor: boolean }) {
  const account = await createAccount(database, options);
  await database.updateMany({ model: 'users', namespace: 'authfn', where: [], data: { emailVerifiedAt: new Date() } });
  const read = async (model: string) => (await database.findMany<Record<string, unknown>>({ model, namespace: 'authfn', where: [] }))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));
  return {
    ...account,
    tables: async () => Object.fromEntries(await Promise.all(TABLES.map(async (model) => [model, await read(model)] as const))),
    activeSessions: async () => (await read('sessions')).filter((session) => !session.revokedAt)
  };
}

/** Resets the password while this step fails once, and expects every row to stay as it was. */
export async function expectFailedResetChangesNothing(database: TestDatabase, matches: (call: DatabaseCall) => boolean) {
  const hooks: DatabaseHooks = {};
  const account = await createVerifiedAccount(hookDatabase(database, hooks), { secondFactor: true });
  // A second session is stored by a completed sign-in, and one more sign-in waits for its code.
  await account.complete((await account.signIn()).body.error.details.challengeId);
  await account.signIn();
  const before = await account.tables();
  expect(before.sessions).toHaveLength(2);
  expect(await account.activeSessions()).toHaveLength(2);

  let failed = false;
  hooks.before = once(matches, () => {
    failed = true;
    throw new Error('test-step-failed');
  });
  expect((await account.reset()).status).toBe(500);
  expect(failed).toBe(true);
  expect(await account.tables()).toEqual(before);

  // A new code works once the database does.
  expect((await account.reset()).status).toBe(200);
  await expectResetDone(account);
}

/** Nothing from before the reset works, and the new password does. */
export async function expectResetDone(account: Awaited<ReturnType<typeof createVerifiedAccount>>) {
  expect(await account.activeSessions()).toEqual([]);
  expect(await account.waitingChallenges()).toBe(0);
  expect((await account.signIn()).status).toBe(401);
  expect((await account.signIn(NEW_PASSWORD)).body.error.code).toBe('AUTHFN_2FA_REQUIRED');
}

/** A `before` hook that fails every transaction before anything runs in it. */
export const refuseTransactions = ({ method }: DatabaseCall) => {
  if (method === 'transaction') throw new Error('test-transaction-refused');
};
