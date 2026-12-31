import assert from 'node:assert/strict';

export async function verifySweepBatches(store, query, cutoff) {
  const prefix = 'job%_*?[:';
  const older = prefix + 'a';
  const boundary = prefix + 'b';
  const tied = prefix + 'c';
  const keep = [
    'Job%_*?[:case', 'jobXY*?[:wildcards', 'other:expired', 'xjob%_*?[:inside',
    prefix + 'future', prefix + 'persistent',
  ];
  await query(`INSERT INTO sf_kv (key, value, expires_at) VALUES
    ('${tied}', 'oldest', 0),
    ('${older}', 'older', ${cutoff - 1}),
    ('${boundary}', 'at cutoff', ${cutoff}),
    ('${keep[0]}', 'test', 0), ('${keep[1]}', 'test', 0),
    ('${keep[2]}', 'test', 0), ('${keep[3]}', 'test', 0),
    ('${keep[4]}', 'test', 4102444800000), ('${keep[5]}', 'test', NULL)`, []);
  const keys = async () => (await query('SELECT key AS value FROM sf_kv ORDER BY key', []))
    .map(({ value }) => value);
  assert.equal(await store.get(older), null);
  assert.ok((await keys()).includes(older));

  assert.equal(await store.sweepExpired({ prefix, limit: 2 }), 2);
  assert.deepEqual(await keys(), [...keep, tied].sort());
  assert.equal(await store.sweepExpired({ prefix, limit: 2 }), 1);
  assert.deepEqual(await keys(), keep.sort());
  assert.equal(await store.sweepExpired({ prefix, limit: 2 }), 0);
}

export async function verifySweepValidation(store) {
  for (const limit of [undefined, 0, -1, 1.5, NaN, Infinity, 1001, '1']) {
    await assert.rejects(store.sweepExpired({ prefix: 'job:', limit }), RangeError);
  }
  for (const options of [undefined, { limit: 1 }, { prefix: '', limit: 1 }]) {
    await assert.rejects(store.sweepExpired(options), TypeError);
  }
}

export function registerSqliteSweepTests(test, open, {
  createSqlAtomicKVStore, SQL_ATOMIC_KV_DDL, SQL_ATOMIC_KV_SWEEP_INDEX_DDL,
}) {
  function sqliteTest(name, run, encoding) {
    test(name, async () => {
      const db = open();
      try {
        if (encoding) db.exec(`PRAGMA encoding = '${encoding}'`);
        db.exec(SQL_ATOMIC_KV_DDL.sqlite);
        const all = (sql, params) => {
          const statement = db.prepare(sql);
          const bindings = Object.fromEntries(params.map((value, index) => [index + 1, value]));
          if (statement.reader === false) {
            statement.run(bindings);
            return [];
          }
          return statement.all(bindings);
        };
        const query = async (sql, params) => all(sql, params);
        await run({ db, all, query, store: createSqlAtomicKVStore({ dialect: 'sqlite', query }) });
      } finally {
        db.close();
      }
    });
  }

  sqliteTest('sweeps literal prefixes in bounded batches, including expiry at the cutoff, without an index', async ({ db, store, query }) => {
    // Use a fixed SQLite Julian date to make expiry equal to the statement cutoff.
    db.exec('PRAGMA reverse_unordered_selects = ON');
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

  sqliteTest('bounds Unicode prefixes at the next scalar, including when no upper bound exists', async ({ db, store }) => {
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

  sqliteTest('adds the index repeatedly and bounds the candidate search on a mixed table', async ({ db, all }) => {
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
        if (params.length === 0) return all(sql, params);
        const plan = all('EXPLAIN QUERY PLAN ' + sql, params).map((row) => row.detail).join('\n');
        console.log(plan);
        assert.match(plan, /SEARCH sf_kv USING (?:COVERING )?INDEX \S+ \(key>\? AND key<\?\)/);
        assert.match(plan, /SEARCH sf_kv USING COVERING INDEX sf_kv_sweep_idx \(key=\? AND expires_at<\?\)/);
        return all(sql, params);
      },
    });
    assert.equal(await store.sweepExpired({ prefix: 'rl:target:', limit: 10 }), 1);
    assert.equal(db.prepare('SELECT count(*) AS count FROM sf_kv').get().count, 50000);
  });

  sqliteTest('matches literal prefixes on a UTF-16 SQLite database', async ({ db, store }) => {
    db.exec(`INSERT INTO sf_kv (key, value, expires_at) VALUES
      ('a:match', 'expired', 0), ('š:other', 'expired', 0),
      ('ÿ:match', 'expired', 0), ('Ā:other', 'expired', 0)`);
    assert.equal(await store.sweepExpired({ prefix: 'a', limit: 10 }), 1);
    assert.equal(await store.sweepExpired({ prefix: 'ÿ', limit: 10 }), 1);
    const keys = db.prepare('SELECT key FROM sf_kv').all().map(({ key }) => key);
    assert.deepEqual(keys.sort(), ['Ā:other', 'š:other']);
  }, 'UTF-16le');
}
