import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { createAccount, workspaceInstalled } from './helpers.js';

/** An account with two-factor sign-in on, one signed-in session and one open challenge. */
async function createPendingSignIn() {
  const database = memoryAdapter({ debug: false });
  const afterSessionIssue = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});
  const account = await createAccount(database, {
    secondFactor: true,
    hooks: { afterSessionIssue: (...args: unknown[]) => afterSessionIssue(...args) }
  });
  const challengeId = (await account.signIn()).body.error.details.challengeId as string;
  afterSessionIssue.mockClear();

  return {
    ...account,
    database,
    afterSessionIssue,
    complete: () => account.complete(challengeId),
    replacePassword: async (how: 'change' | 'reset') => {
      expect((await account[how]()).status).toBe(200);
    }
  };
}

// Password hashing takes longer than the default 5 seconds on a busy machine.
describe.runIf(workspaceInstalled)('two-factor sign-in finishing while the password changes', { timeout: 60_000 }, () => {
  it('issues a session while the challenge is still stored', async () => {
    const pending = await createPendingSignIn();

    expect((await pending.complete()).status).toBe(200);
    expect(await pending.otherActiveSessions()).toHaveLength(1);
    expect(pending.afterSessionIssue).toHaveBeenCalledTimes(1);
  });

  it.each(['change', 'reset'] as const)(
    'leaves no usable session when a password %s ends right before the session is stored',
    async (how) => {
      const pending = await createPendingSignIn();
      const create = pending.database.create.bind(pending.database);
      let raced = false;
      vi.spyOn(pending.database, 'create').mockImplementation(async (params) => {
        if (params.model === 'sessions' && !raced) {
          raced = true;
          await pending.replacePassword(how);
        }
        return create(params);
      });

      const completed = await pending.complete();
      expect(raced).toBe(true);
      expect(completed.status).toBe(404);
      expect(completed.body.error).toMatchObject({ code: 'AUTHFN_NOT_FOUND', message: 'Two-factor challenge not found' });
      expect(completed.cookies).toEqual([]);
      expect(await pending.otherActiveSessions()).toEqual([]);
      expect(pending.afterSessionIssue).not.toHaveBeenCalled();
    }
  );

  it('refuses the sign-in when the password changes while the host hook runs', async () => {
    const pending = await createPendingSignIn();
    pending.afterSessionIssue.mockImplementationOnce(() => pending.replacePassword('change'));

    const completed = await pending.complete();
    expect(completed.body.error.code).toBe('AUTHFN_NOT_FOUND');
    expect(completed.cookies).toEqual([]);
    expect(await pending.otherActiveSessions()).toEqual([]);
  });

  it('ends the session when the challenge cannot be checked', async () => {
    const pending = await createPendingSignIn();
    const findOne = pending.database.findOne.bind(pending.database);
    let reads = 0;
    vi.spyOn(pending.database, 'findOne').mockImplementation(async (params) => {
      if (params.model === 'two_factor_challenges' && (reads += 1) > 1) throw new Error('test database failure');
      return findOne(params);
    });

    expect((await pending.complete()).status).toBe(500);
    expect(await pending.otherActiveSessions()).toEqual([]);
  });
});
