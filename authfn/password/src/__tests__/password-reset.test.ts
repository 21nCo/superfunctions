import { describe, expect, it } from 'vitest';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { hookDatabase, workspaceInstalled, type DatabaseCall, type TestDatabase } from './helpers.js';
import {
  createVerifiedAccount, expectFailedResetChangesNothing, expectResetDone, refuseTransactions, RESET_STEPS
} from './password-reset-cases.js';

// Password hashing takes longer than the default 5 seconds on a busy machine.
describe.runIf(workspaceInstalled)('password reset of a verified email', { timeout: 60_000 }, () => {
  const memory = () => memoryAdapter({ debug: false }) as TestDatabase;

  it.each(RESET_STEPS)('changes nothing when the reset fails as it $step', async ({ matches }) => {
    await expectFailedResetChangesNothing(memory(), matches);
  });

  it.each(RESET_STEPS)('changes nothing for an account without a password when the reset fails as it $step', async ({ matches }) => {
    await expectFailedResetChangesNothing(memory(), matches, { storedPassword: false });
  });

  it('writes everything in one transaction', async () => {
    const calls: DatabaseCall[] = [];
    const hooks = { before: (call: DatabaseCall) => { calls.push(call); } };
    const account = await createVerifiedAccount(hookDatabase(memory(), hooks), { secondFactor: true });
    calls.length = 0;
    expect((await account.reset()).status).toBe(200);
    const start = calls.findIndex(({ method }) => method === 'transaction');
    const steps = calls.slice(start + 1);
    expect(steps).toHaveLength(RESET_STEPS.length);
    for (const [position, { matches }] of RESET_STEPS.entries()) expect(matches(steps[position]!)).toBe(true);
  });

  it('still resets the password when the database refuses to start a transaction', async () => {
    const account = await createVerifiedAccount(hookDatabase(memory(), { before: refuseTransactions }), { secondFactor: true });
    await account.signIn();
    expect((await account.reset()).status).toBe(200);
    await expectResetDone(account);
  });

  it('starts no transaction when the database reports none', async () => {
    const calls: DatabaseCall[] = [];
    const hooks = { before: (call: DatabaseCall) => { calls.push(call); } };
    const account = await createVerifiedAccount(hookDatabase(memory(), hooks, false), { secondFactor: true });
    await account.signIn();
    expect((await account.reset()).status).toBe(200);
    expect(calls.filter(({ method }) => method === 'transaction')).toEqual([]);
    await expectResetDone(account);
  });
});
