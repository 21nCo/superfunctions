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
    ('${older}', 'old', 0),
    ('${boundary}', 'at cutoff', ${cutoff}),
    ('${tied}', 'at cutoff', ${cutoff}),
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
