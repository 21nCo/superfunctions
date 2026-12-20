import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { drizzle } from 'drizzle-orm/d1';
import { real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { Miniflare } from 'miniflare';
import { expect, it, onTestFinished } from 'vitest';
import { createBillFn, getSchema } from '../../src/index.js';

async function openD1() {
  const worker = new Miniflare({
    cf: false,
    compatibilityDate: '2025-11-13',
    modules: true,
    script: 'export default {}',
    d1Databases: { DB: 'billfn-test-usage' }
  });
  onTestFinished(() => worker.dispose());
  const binding = await worker.getD1Database('DB');
  const schema = Object.fromEntries(getSchema().schemas.map((table) => [
    table.modelName,
    sqliteTable(table.modelName, Object.fromEntries(Object.entries(table.fields).map(([name, field]) => [
      name, field.type === 'number' ? real(name) : field.type === 'json' ? text(name, { mode: 'json' }) : text(name)
    ])))
  ]));
  const statements = getSchema().schemas.flatMap((table) => {
    const columns = Object.entries(table.fields).map(([name, field]) =>
      `"${name}" ${field.type === 'number' ? 'REAL' : 'TEXT'}${field.required ? ' NOT NULL' : ''}${field.unique ? ' UNIQUE' : ''}`
    );
    return [
      `CREATE TABLE "${table.modelName}" (${columns.join(', ')})`,
      ...(table.indexes ?? []).map(({ name, fields, unique }) =>
        `CREATE ${unique ? 'UNIQUE ' : ''}INDEX "${name}" ON "${table.modelName}" (${fields.map((field) => `"${field}"`).join(', ')})`
      )
    ];
  });
  await binding.batch(statements.map((sql) => binding.prepare(sql)));
  return drizzleAdapter({
    db: drizzle(binding as Parameters<typeof drizzle>[0], { schema }),
    dialect: 'sqlite'
  });
}

it('accounts for reservations and keyed writes through the D1 adapter without interactive transactions', async () => {
  const db = await openD1();
  expect(db.capabilities.transactions.supported).toBe(false);
  const create = () => createBillFn({
    db,
    now: () => new Date('2026-11-01T12:00:00.000Z'),
    catalog: {
      plans: [{ productKey: 'test-product', planKey: 'test-d1', displayName: 'Test D1', features: {}, limits: { storage: 10 }, prices: [] }]
    }
  });
  const first = create();
  const second = create();
  const subject = { principalId: 'test-d1-usage' };
  const scope = { subject, resource: 'storage' };
  await first.services.grants.create({
    subject, billingAccountId: `ba_user_${subject.principalId}`, planKey: 'test-d1', kind: 'comp',
    expiresAt: '2026-11-02T12:00:00.000Z', operator: { id: 'test-operator', type: 'service' }
  });
  await first.quotaProvider.recordUsage({ ...subject, bytes: 1 });
  const reservations = await Promise.all([
    first.reserveUsage({ ...scope, amount: 6, idempotencyKey: 'test-d1-hold-first' }),
    second.reserveUsage({ ...scope, amount: 6, idempotencyKey: 'test-d1-hold-second' })
  ]);
  const granted = reservations.filter(({ granted }) => granted);
  expect(granted).toHaveLength(1);
  const id = granted[0]!.reservationId;
  await Promise.all([first.commitUsage(id), second.commitUsage(id)]);
  const record = { ...scope, amount: 2, idempotencyKey: 'test-d1-usage-key' };
  await Promise.all([first.recordUsage(record), second.recordUsage(record)]);
  await expect(first.quotaProvider.getUsage(subject.principalId)).resolves.toEqual({ current: 9, limit: 10 });
  await expect(db.findMany({ model: 'usageLedger', where: [], namespace: 'billfn' })).resolves.toHaveLength(3);
});
