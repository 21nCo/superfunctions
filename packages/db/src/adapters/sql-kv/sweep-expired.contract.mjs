import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { verifySweepBatches, verifySweepValidation } from './sweep-expired.fixture.mjs';

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return nextResolve(specifier.slice(0, -3) + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { createSqlAtomicKVStore, SQL_ATOMIC_KV_DDL, SQL_ATOMIC_KV_SWEEP_INDEX_DDL } = await import('./index.ts');
hooks.deregister();

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(SQL_ATOMIC_KV_DDL.sqlite);
  const all = (sql, params) => db.prepare(sql).all(Object.fromEntries(params.map((value, i) => [i + 1, value])));
  const query = async (sql, params) => all(sql, params);
  return { db, all, query, store: createSqlAtomicKVStore({ dialect: 'sqlite', query }) };
}

test('sweeps literal prefixes in bounded batches, including expiry at the cutoff, without an index', async (t) => {
  const { db, store, query } = fixture(t);
  // Use a fixed SQLite Julian date to make expiry equal to the statement cutoff.
  db.function('julianday', (_value) => 2451544.5);
  await verifySweepBatches(store, query, 946684800000);
});

test('rejects missing or empty prefixes and invalid limits before any SQL', async () => {
  const store = createSqlAtomicKVStore({
    dialect: 'sqlite',
    query: async () => assert.fail('Invalid arguments reached the database'),
  });
  await verifySweepValidation(store);
});

test('bounds Unicode prefixes at the next scalar, including when no upper bound exists', async (t) => {
  const { db, store } = fixture(t);
  const prefixes = ['\uD7FF', 'name\u{10FFFF}', '\u{10FFFF}'];
  const insert = db.prepare("INSERT INTO sf_kv (key, value, expires_at) VALUES (?, 'test', 0)");
  for (const prefix of prefixes) {
    insert.run(prefix);
    insert.run(prefix + ':suffix');
  }
  for (const key of ['\uE000', 'namf', 'name\u{10FFFE}', '\u{10FFFE}', '\uFFFD']) insert.run(key);
  assert.equal(await store.sweepExpired({ prefix: '\uD800', limit: 10 }), 0);
  for (const prefix of prefixes) assert.equal(await store.sweepExpired({ prefix, limit: 10 }), 2);
  assert.equal(db.prepare('SELECT count(*) AS count FROM sf_kv').get().count, 5);
});

test('adds the index repeatedly and bounds the candidate search on a mixed table', async (t) => {
  const { db, all } = fixture(t);
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25000)
    INSERT INTO sf_kv (key, value, expires_at)
      SELECT 'rl:other:' || i, 'expired', 0 FROM n
      UNION ALL SELECT 'rl:live:' || i, 'live', 4102444800000 FROM n;
    INSERT INTO sf_kv (key, value, expires_at) VALUES ('rl:target:1', 'expired', 0)`);
  for (let i = 0; i < 2; i++) {
    db.exec(SQL_ATOMIC_KV_DDL.sqlite);
    db.exec(SQL_ATOMIC_KV_SWEEP_INDEX_DDL);
  }
  db.exec('ANALYZE');
  const store = createSqlAtomicKVStore({
    dialect: 'sqlite',
    async query(sql, params) {
      const plan = all('EXPLAIN QUERY PLAN ' + sql, params).map((row) => row.detail).join('\n');
      t.diagnostic(plan);
      assert.match(plan, /SEARCH sf_kv USING COVERING INDEX sf_kv_sweep_idx \(key>\? AND key<\?\)/);
      return all(sql, params);
    },
  });
  assert.equal(await store.sweepExpired({ prefix: 'rl:target:', limit: 10 }), 1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM sf_kv').get().count, 50000);
});
