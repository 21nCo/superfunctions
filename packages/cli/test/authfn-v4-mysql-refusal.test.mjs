import assert from 'node:assert/strict';
import test from 'node:test';
import { preflightAuthFnV4MySqlUpgrade } from '../src/utils/authfn-v4-mysql-refusal.ts';

const auth = { libraryName: 'authfn', namespace: 'tenant_auth', version: 4 };

for (const [current, target] of [[0, 4], [1, 4], [2, 4], [3, 4], [3, 5]]) {
  test(`MySQL refuses an AuthFn schema change from v${current} to v${target}`, async () => {
    const reads = [];
    await assert.rejects(
      preflightAuthFnV4MySqlUpgrade('mysql', { ...auth, version: target }, async (namespace) => {
        reads.push(namespace);
        return current;
      }),
      /AuthFn v4 token-table upgrade is unsupported on MySQL.*https:\/\/linear\.app\/21n\/issue\/AUTH-67/,
    );
    assert.deepEqual(reads, ['tenant_auth']);
  });
}

test('MySQL allows a recorded v4 or later and returns the version for planning', async () => {
  for (const current of [4, 5]) {
    assert.equal(await preflightAuthFnV4MySqlUpgrade('mysql', { ...auth, version: 5 }, async () => current), current);
  }
});

for (const [scenario, dialect, library] of [
  ['an earlier AuthFn target', 'mysql', { ...auth, version: 3 }],
  ['another library using the authfn namespace', 'mysql', { ...auth, libraryName: 'other', namespace: 'authfn' }],
  ['PostgreSQL', 'postgres', auth],
  ['SQLite', 'sqlite', auth],
]) {
  test(`skips the preflight for ${scenario}`, async () => {
    assert.equal(await preflightAuthFnV4MySqlUpgrade(dialect, library, async () => {
      assert.fail('The preflight should not read the schema version');
    }), undefined);
  });
}

test('a failed namespace-version read aborts preflight', async () => {
  const readFailure = new Error('test version read failed');
  await assert.rejects(preflightAuthFnV4MySqlUpgrade('mysql', auth, async () => {
    throw readFailure;
  }), (error) => error === readFailure);
});
