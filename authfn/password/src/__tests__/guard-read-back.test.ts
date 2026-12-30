import { describe, expect, it } from 'vitest';
import { NotFoundError } from '../../../../packages/db/src/index.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { NEW_PASSWORD, createAccount, workspaceInstalled, type TestDatabase } from './helpers.js';

/**
 * Says `false` for RETURNING and batch writes, as `capabilities` does by
 * default, and still counts `updateMany()`. Its `update()` writes and then
 * reads the row back with the same `where`, so a write that changes a guarded
 * field looks lost.
 */
function readsBackByGuard(database: TestDatabase): TestDatabase {
  return {
    ...database,
    capabilities: {
      ...database.capabilities,
      operations: { ...database.capabilities.operations, returning: false, batch: false }
    },
    async update(params) {
      await database.updateMany(params);
      const row = await database.findOne(params);
      if (!row) throw new NotFoundError(params.model, params.where);
      return row as never;
    },
    transaction: (run, options) => database.transaction((trx) => run(readsBackByGuard(trx as TestDatabase)), options)
  };
}

describe('an adapter without RETURNING or batch writes that reads back by its guard', { timeout: 60_000 }, () => {
  it('changes the password', async () => {
    const account = await createAccount(readsBackByGuard(memoryAdapter({ debug: false })));
    const changed = await account.change();
    expect(changed.status, JSON.stringify(changed.body.error)).toBe(200);
    expect((await account.signIn(NEW_PASSWORD)).status).toBe(200);
  });

  it.runIf(workspaceInstalled)('accepts a recovery code once', async () => {
    const account = await createAccount(readsBackByGuard(memoryAdapter({ debug: false })), { secondFactor: true });
    const completeWithFirstCode = async () => {
      const gated = await account.signIn();
      expect(gated.status).toBe(401);
      return account.complete(gated.body.error.details.challengeId);
    };
    const completed = await completeWithFirstCode();
    expect(completed.status, JSON.stringify(completed.body.error)).toBe(200);
    expect((await completeWithFirstCode()).status).toBe(400);
  });
});
