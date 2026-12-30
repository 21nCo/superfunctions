import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { drizzleAdapter as drizzleAdapter02 } from '@superfunctions/db-0.2/adapters/drizzle';
import type { Adapter, TableSchema } from '@superfunctions/db';
import { drizzle } from 'drizzle-orm/d1';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { Miniflare } from 'miniflare';
import { expect, it, onTestFinished } from 'vitest';
import { createBillFn, getSchema } from '../../src/index.js';

const addedFields = new Set(['reserved', 'usageRevision', 'pendingUsage', 'pendingUsageAt', 'periodStart', 'idempotencyKey']);
const numberColumn = (type: string) => type === 'number' ? 'INTEGER' : 'TEXT';
const indexSql = (table: TableSchema, { name, fields, unique }: NonNullable<TableSchema['indexes']>[number]) =>
  `CREATE ${unique ? 'UNIQUE ' : ''}INDEX "${name}" ON "${table.modelName}" (${fields.map((field) => `"${field}"`).join(', ')})`;

function tableSql(table: TableSchema) {
  const columns = Object.entries(table.fields).map(([name, field]) =>
    `"${name}" ${numberColumn(field.type)}${name === 'resource' ? ' COLLATE NOCASE' : ''}${field.required ? ' NOT NULL' : ''}${field.unique ? ' UNIQUE' : ''}`
  );
  return [
    `CREATE TABLE "${table.modelName}" (${columns.join(', ')})`,
    ...(table.indexes ?? []).map((index) => indexSql(table, index))
  ];
}

async function openD1(version: string, accountId: string): Promise<Adapter> {
  const worker = new Miniflare({
    cf: false,
    compatibilityDate: '2025-11-13',
    modules: true,
    script: 'export default {}',
    d1Databases: { DB: 'billfn-test-usage' }
  });
  onTestFinished(() => worker.dispose());
  const binding = await worker.getD1Database('DB');
  const { schemas } = getSchema();
  const schema = Object.fromEntries(schemas.map((table) => [
    table.modelName,
    sqliteTable(table.modelName, Object.fromEntries(Object.entries(table.fields).map(([name, field]) => [
      name, field.type === 'number' ? integer(name) : field.type === 'json' ? text(name, { mode: 'json' }) : text(name)
    ])))
  ]));
  const additions = (table: TableSchema) =>
    Object.entries(table.fields).filter(([name]) => addedFields.has(name));
  const isUsageBase = (table: TableSchema) => ['usageMeters', 'usageLedger'].includes(table.modelName);
  const prior = schemas.filter(({ modelName }) => modelName !== 'usageReservations').flatMap((table) => {
    if (!isUsageBase(table)) return tableSql(table);
    return tableSql({
      ...table,
      fields: Object.fromEntries(Object.entries(table.fields).filter(([name]) => !addedFields.has(name))),
      indexes: table.indexes?.filter(({ fields }) => fields.every((name) => !addedFields.has(name)))
    });
  });
  await binding.batch(prior.map((sql) => binding.prepare(sql)));
  const timestamp = '2026-11-01T12:00:00.000Z';
  await binding.batch([
    binding.prepare('INSERT INTO usageMeters (id, billingAccountId, resource, current, updatedAt) VALUES (?, ?, ?, ?, ?)')
      .bind('test-v8-meter', accountId, 'storage', 1, timestamp),
    binding.prepare('INSERT INTO usageLedger (id, billingAccountId, resource, amount, createdAt) VALUES (?, ?, ?, ?, ?)')
      .bind('test-v8-ledger', accountId, 'storage', 1, timestamp)
  ]);
  const migration = schemas.flatMap((table) => {
    if (table.modelName === 'usageReservations') return tableSql(table);
    if (!isUsageBase(table)) return [];
    return [
      ...additions(table).map(([name, field]) =>
        `ALTER TABLE "${table.modelName}" ADD COLUMN "${name}" ${numberColumn(field.type)}`),
      ...(table.indexes ?? []).filter(({ fields }) => fields.some((name) => addedFields.has(name))).map((index) => indexSql(table, index))
    ];
  });
  await binding.batch(migration.map((sql) => binding.prepare(sql)));
  const createAdapter = version === '0.2' ? drizzleAdapter02 : drizzleAdapter;
  return createAdapter({
    db: drizzle(binding as Parameters<typeof drizzle>[0], { schema }),
    dialect: 'sqlite'
  }) as Adapter;
}

it.each(['0.2', '0.3'])('accounts for usage on D1 adapter %s after an additive migration and interrupted write', async (version) => {
  const subject = { principalId: 'test-d1-usage' };
  const billingAccountId = `ba_user_${subject.principalId}`;
  const base = await openD1(version, billingAccountId);
  let interruptReservation = false;
  const db = {
    ...base,
    async create<T>(params: Parameters<Adapter['create']>[0]): Promise<T> {
      if (interruptReservation && params.model === 'usageReservations') {
        interruptReservation = false;
        throw new Error('test interrupted reservation');
      }
      return base.create<T>(params);
    }
  };
  let clock = Date.parse('2026-11-01T12:00:00.000Z');
  expect(db.capabilities.transactions.supported).toBe(false);
  const create = () => createBillFn({
    db,
    now: () => new Date(clock),
    catalog: {
      plans: [{ productKey: 'test-product', planKey: 'test-d1', displayName: 'Test D1', features: {}, limits: { storage: 10, jobs: 10 }, prices: [] }]
    }
  });
  const first = create();
  const second = create();
  const scope = { subject, resource: 'storage' };
  await first.services.grants.create({
    subject, billingAccountId, planKey: 'test-d1', kind: 'comp',
    expiresAt: '2026-11-02T12:00:00.000Z', operator: { id: 'test-operator', type: 'service' }
  });
  const reservations = await Promise.all([
    first.reserveUsage({ ...scope, amount: 6, idempotencyKey: 'test-d1-hold-first' }),
    second.reserveUsage({ ...scope, amount: 6, idempotencyKey: 'test-d1-hold-second' })
  ]);
  const granted = reservations.filter(({ granted }) => granted);
  expect(granted).toHaveLength(1);
  const id = granted[0]!.reservationId;
  await Promise.all([first.commitUsage(id), second.commitUsage(id)]);
  const record = { ...scope, amount: 2, idempotencyKey: 'test-d1-usage-key' };
  await Promise.all([first.recordUsage(record), second.recordUsage({ ...record, resource: 'STORAGE' })]);
  await first.recordUsage({ ...scope, amount: 1 });
  await expect(first.quotaProvider.getUsage(subject.principalId)).resolves.toEqual({ current: 10, limit: 10 });
  await expect(db.findMany({ model: 'usageLedger', where: [], namespace: 'billfn' })).resolves.toHaveLength(4);

  const work = { subject, resource: 'jobs', amount: 6, idempotencyKey: 'test-d1-interrupt' };
  interruptReservation = true;
  await expect(first.reserveUsage(work)).rejects.toThrow('test interrupted reservation');
  await second.services.events.dispatch();
  const recovered = await first.reserveUsage(work);
  expect(recovered.granted).toBe(true);
  await first.releaseUsage(recovered.reservationId);
  await second.releaseUsage(recovered.reservationId);
  await expect(second.commitUsage(recovered.reservationId)).rejects.toMatchObject({ status: 409 });
  const attempts = await Promise.all([first, second, first, second].map((server) => server.reserveUsage(work)));
  expect(new Set(attempts.map(({ reservationId, granted }) => `${reservationId} ${granted}`)).size).toBe(1);
  expect(attempts.filter(({ repeated }) => !repeated).length).toBeLessThanOrEqual(1);
  const again = attempts[0]!;
  expect(again).toMatchObject({ granted: true, state: 'active', amount: 6 });
  expect(again.reservationId).not.toBe(recovered.reservationId);
  await second.releaseUsage(recovered.reservationId);
  await expect(first.reserveUsage(work)).resolves.toEqual({ ...again, repeated: true });
  // This database compares resource names without case.
  await expect(first.releaseUsage(again.reservationId, { subject, resource: 'storage' })).rejects.toMatchObject({ status: 404 });
  await first.releaseUsage(again.reservationId, { subject, resource: 'JOBS' });
  await expect(first.reserveUsage(work)).resolves.toMatchObject({ granted: true, state: 'active', repeated: false });
  await first.releaseUsage((await first.reserveUsage(work)).reservationId);
  const expiry = await first.reserveUsage({ ...work, idempotencyKey: 'test-d1-expiry', ttlSeconds: 1 });
  expect(expiry.granted).toBe(true);
  clock += 1000;
  await second.services.events.dispatch();
  await expect(second.commitUsage(expiry.reservationId)).rejects.toMatchObject({ status: 409 });
  const findRow = (model: string, field: string, value: string) =>
    db.findOne({ model, where: [{ field, operator: 'eq', value }], namespace: 'billfn' });
  await expect(findRow('usageReservations', 'id', recovered.reservationId)).resolves.toMatchObject({ status: 'released' });
  await expect(findRow('usageReservations', 'id', expiry.reservationId)).resolves.toMatchObject({ status: 'expired' });
  await expect(findRow('usageMeters', 'resource', 'jobs')).resolves.toMatchObject({ current: 0, reserved: 0, pendingUsageAt: null });
});

it.each(['0.2', '0.3'])('recovers a D1 %s commit after the ledger insert loses its acknowledgement', async (version) => {
  const identity = { principalId: 'test-d1-commit-recovery' };
  const accountId = `ba_user_${identity.principalId}`;
  const adapter = await openD1(version, accountId);
  let interrupted = false;
  const create = () => createBillFn({
    db: {
      ...adapter,
      async create<T>(params: Parameters<Adapter['create']>[0]): Promise<T> {
        const row = await adapter.create<T>(params);
        if (!interrupted && params.model === 'usageLedger') {
          interrupted = true;
          throw new Error('test commit lost acknowledgement');
        }
        return row;
      }
    },
    now: () => new Date('2026-11-01T12:00:00.000Z'),
    catalog: { plans: [{
      productKey: 'test-product', planKey: 'test-storage', displayName: 'Test storage',
      features: {}, limits: { storage: 10 }, prices: []
    }] }
  });
  const billfn = create();
  await billfn.services.grants.create({
    subject: identity, billingAccountId: accountId, planKey: 'test-storage', kind: 'comp',
    expiresAt: '2026-11-02T12:00:00.000Z', operator: { id: 'test-operator', type: 'service' }
  });
  const request = { subject: identity, resource: 'STORAGE', amount: 6, idempotencyKey: 'test-recover-commit' };
  const reservation = await billfn.reserveUsage(request);
  expect(reservation.granted).toBe(true);
  await expect(billfn.reserveUsage({ ...request, resource: 'storage' })).resolves.toEqual({ ...reservation, repeated: true });
  await expect(billfn.commitUsage(reservation.reservationId)).rejects.toThrow('test commit lost acknowledgement');
  await create().commitUsage(reservation.reservationId);
  await expect(adapter.findOne({ model: 'usageReservations', namespace: 'billfn', where: [] }))
    .resolves.toMatchObject({ status: 'committed' });
  await expect(adapter.findOne({ model: 'usageMeters', namespace: 'billfn', where: [] }))
    .resolves.toMatchObject({ current: 7, reserved: 0, pendingUsageAt: null });
  const ledger = await adapter.findMany<{ amount: number }>({ model: 'usageLedger', namespace: 'billfn', where: [] });
  expect(ledger.map(({ amount }) => amount).sort((left, right) => left - right)).toEqual([1, 6]);
});

it.each(['0.2', '0.3'])('counts an unkeyed D1 %s record once when its write reports zero rows and the next meter read fails', async (version) => {
  const subject = { principalId: 'test-d1-unkeyed' };
  const adapter = await openD1(version, `ba_user_${subject.principalId}`);
  let published = 0;
  let failMeterRead = false;
  let failedReads = 0;
  const billfn = createBillFn({
    catalog: { plans: [] },
    db: {
      ...adapter,
      async findOne<T>(params: Parameters<Adapter['findOne']>[0]): Promise<T | null> {
        if (failMeterRead && params.model === 'usageMeters') {
          failMeterRead = false;
          failedReads += 1;
          throw new Error('test meter read unavailable');
        }
        return adapter.findOne<T>(params);
      },
      async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
        const affected = await adapter.updateMany(params);
        if (params.model === 'usageMeters' && params.data.pendingUsage?.kind === 'record') {
          published += 1;
          failMeterRead = true;
          return 0;
        }
        return affected;
      }
    }
  });
  await billfn.recordUsage({ subject, resource: 'storage', amount: 2 });
  expect(published).toBe(1);
  expect(failedReads).toBe(1);
  await expect(adapter.findOne({ model: 'usageMeters', namespace: 'billfn', where: [] }))
    .resolves.toMatchObject({ current: 3, pendingUsageAt: null });
  await expect(adapter.findMany({ model: 'usageLedger', namespace: 'billfn', where: [] })).resolves.toHaveLength(2);
});

it('applies the limit of the requested spelling like checkQuota on a D1 column that ignores case', async () => {
  const subject = { principalId: 'test-d1-spelling' };
  const billingAccountId = `ba_user_${subject.principalId}`;
  const billfn = createBillFn({
    db: await openD1('0.3', billingAccountId),
    now: () => new Date('2026-11-01T12:00:00.000Z'),
    catalog: { plans: [{ productKey: 'test-product', planKey: 'test-spelling', displayName: 'Test spelling', features: {}, limits: { storage: 10, STORAGE: 2 }, prices: [] }] }
  });
  await billfn.services.grants.create({
    subject, billingAccountId, planKey: 'test-spelling', kind: 'comp',
    expiresAt: '2026-11-02T12:00:00.000Z', operator: { id: 'test-operator', type: 'service' }
  });
  for (const [resource, allowed] of [['STORAGE', false], ['storage', true]] as const) {
    await expect(billfn.quotaProvider.checkQuota({ ...subject, resource, requestedBytes: 6 })).resolves.toMatchObject({ allowed });
    await expect(billfn.reserveUsage({ subject, resource, amount: 6, idempotencyKey: `test-${resource}` })).resolves.toMatchObject({ granted: allowed });
  }
});

it.each(['0.2', '0.3'])('refills a D1 %s meter once when every meter write reports zero rows', async (version) => {
  const subject = { principalId: 'test-d1-refill' };
  const billingAccountId = `ba_user_${subject.principalId}`;
  const adapter = await openD1(version, billingAccountId);
  let clock = '2026-11-30T23:59:00.000Z';
  const billfn = createBillFn({
    db: {
      ...adapter,
      async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
        const affected = await adapter.updateMany(params);
        return params.model === 'usageMeters' ? 0 : affected;
      }
    },
    now: () => new Date(clock),
    // The migrated row is stored as `storage`, in another case than the plan's limit.
    catalog: { plans: [{
      productKey: 'test-product', planKey: 'test-refill', displayName: 'Test refill', features: {},
      limits: { STORAGE: 10 }, limitRefills: { STORAGE: 'calendar_month' }, prices: []
    }] }
  });
  const meter = () => adapter.findOne({ model: 'usageMeters', namespace: 'billfn', where: [] });
  await billfn.services.grants.create({
    subject, billingAccountId, planKey: 'test-refill', kind: 'comp',
    expiresAt: '2027-02-01T00:00:00.000Z', operator: { id: 'test-operator', type: 'service' }
  });
  await expect(meter()).resolves.toMatchObject({ current: 1, periodStart: null });
  const scope = { subject, resource: 'STORAGE' };
  await billfn.recordUsage({ ...scope, amount: 4 });
  const held = await billfn.reserveUsage({ ...scope, amount: 6, idempotencyKey: 'test-d1-refill-hold' });
  expect(held.granted).toBe(true);
  await expect(meter()).resolves.toMatchObject({ current: 4, reserved: 6, periodStart: '2026-11-01T00:00:00.000Z' });
  clock = '2026-12-01T00:00:00.000Z';
  await billfn.commitUsage(held.reservationId);
  await billfn.recordUsage({ ...scope, amount: 3 });
  await expect(meter()).resolves.toMatchObject({ current: 9, reserved: 0, periodStart: clock });
  await expect(billfn.reserveUsage({ ...scope, amount: 2, idempotencyKey: 'test-d1-refill-full' }))
    .resolves.toMatchObject({ granted: false });
});
