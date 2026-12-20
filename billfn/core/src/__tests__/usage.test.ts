import type { Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it } from 'vitest';
import { createBillFn, type BillFnCatalog } from '../index.js';

const subject = { principalId: 'test-usage-user' };
const billingAccountId = `ba_user_${subject.principalId}`;
const scope = { subject, resource: 'storage' };
const catalog: BillFnCatalog = {
  plans: [{
    productKey: 'test-product', planKey: 'test-plan', displayName: 'Test plan',
    features: {}, limits: { storage: 10 }, prices: []
  }]
};

async function setup(db: Adapter = memoryAdapter()) {
  let clock = Date.parse('2026-11-01T12:00:00.000Z');
  const create = () => createBillFn({ db, catalog, now: () => new Date(clock) });
  const billfn = create();
  await billfn.services.grants.create({
    billingAccountId, subject, planKey: 'test-plan', kind: 'comp',
    expiresAt: '2026-11-02T12:00:00.000Z', operator: { id: 'test-operator', type: 'service' }
  });
  return {
    billfn,
    create,
    advance(seconds: number) { clock += seconds * 1000; },
    reserve: (idempotencyKey: string, amount = 6, ttlSeconds?: number) =>
      billfn.reserveUsage({ ...scope, idempotencyKey, amount, ttlSeconds }),
    meter: () => db.findOne({ model: 'usageMeters', where: [], namespace: 'billfn' }),
    ledger: () => db.findMany({ model: 'usageLedger', where: [], namespace: 'billfn' }),
    quota: (requestedBytes: number) => billfn.quotaProvider.checkQuota({ ...subject, requestedBytes })
  };
}

describe('BillFn usage reservations', () => {
  it('admits one of two concurrent reservations of six against a limit of ten', async () => {
    const env = await setup();
    const outcomes = await Promise.all([
      env.reserve('test-reservation-one'),
      env.create().reserveUsage({ ...scope, idempotencyKey: 'test-reservation-two', amount: 6 })
    ]);
    expect(outcomes.filter(({ granted }) => granted)).toHaveLength(1);
    const grantedIndex = outcomes.findIndex(({ granted }) => granted);
    const keys = ['test-reservation-one', 'test-reservation-two'];
    await expect(env.reserve(keys[grantedIndex]!)).resolves.toEqual(outcomes[grantedIndex]);
    await expect(env.quota(5)).resolves.toMatchObject({ allowed: false, current: 0, limit: 10 });
    await expect(env.quota(4)).resolves.toMatchObject({ allowed: true, current: 0, limit: 10 });
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 6 });
  });

  it('commits once, frees the unused part, and releases a separate hold without counting it', async () => {
    const env = await setup();
    const { reservationId } = await env.reserve('test-partial-commit');
    await expect(env.billfn.commitUsage(reservationId, { amount: 7 })).rejects.toMatchObject({ status: 400 });
    await Promise.all([
      env.billfn.commitUsage(reservationId, { amount: 4 }),
      env.create().commitUsage(reservationId, { amount: 4 })
    ]);
    await expect(env.ledger()).resolves.toMatchObject([{ amount: 4 }]);
    const released = await env.reserve('test-release');
    expect(released.granted).toBe(true);
    await env.billfn.releaseUsage(released.reservationId);
    await env.billfn.releaseUsage(released.reservationId);
    await expect(env.billfn.commitUsage(released.reservationId)).rejects.toMatchObject({ status: 409 });
    await expect(env.meter()).resolves.toMatchObject({ current: 4, reserved: 0 });
    await expect(env.quota(6)).resolves.toMatchObject({ allowed: true });
  });

  it.each([
    ['scheduled cleanup', (env: Awaited<ReturnType<typeof setup>>) => env.billfn.services.events.dispatch()],
    ['usage read', (env: Awaited<ReturnType<typeof setup>>) => env.billfn.getUsage(subject)]
  ])('frees an expired reservation through %s', async (_name, sweep) => {
    const env = await setup();
    const { reservationId } = await env.reserve('test-expiry');
    env.advance(899);
    await expect(env.quota(5)).resolves.toMatchObject({ allowed: false });
    env.advance(1);
    await sweep(env);
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 0 });
    await expect(env.billfn.commitUsage(reservationId)).rejects.toMatchObject({ status: 409 });
    await expect(env.reserve('test-expiry')).resolves.toEqual({ reservationId, granted: false });
    await expect(env.reserve('test-after-expiry', 10, 30)).resolves.toMatchObject({ granted: true });
  });

  it('counts a keyed write once and counts each unkeyed write', async () => {
    const env = await setup();
    const input = { ...scope, amount: 2, idempotencyKey: 'test-usage-key' };
    await Promise.all([env.billfn.recordUsage(input), env.create().recordUsage(input)]);
    await env.billfn.recordUsage({ ...input, amount: 9 });
    await expect(env.meter()).resolves.toMatchObject({ current: 2 });
    await env.billfn.recordUsage({ ...scope, amount: 2 });
    await env.billfn.recordUsage({ ...scope, amount: 2 });
    await expect(env.meter()).resolves.toMatchObject({ current: 6 });
    await expect(env.ledger()).resolves.toHaveLength(3);
  });

  it.each([-1, NaN, Infinity])('rejects invalid amount %s with 400 and preserves accounting', async (amount) => {
    const env = await setup();
    const { reservationId } = await env.reserve('test-held');
    await expect(env.reserve('test-invalid', amount)).rejects.toMatchObject({ status: 400 });
    await expect(env.billfn.commitUsage(reservationId, { amount })).rejects.toMatchObject({ status: 400 });
    await expect(env.billfn.recordUsage({ ...scope, amount })).rejects.toMatchObject({ status: 400 });
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 6 });
    await expect(env.ledger()).resolves.toHaveLength(0);
  });

  it('repairs a committed reservation whose ledger insert stopped before acknowledgement', async () => {
    const base = memoryAdapter();
    let fail = true;
    const env = await setup({
      ...base,
      async create<T>(params: Parameters<Adapter['create']>[0]): Promise<T> {
        const result = await base.create<T>(params);
        if (fail && params.model === 'usageLedger') {
          fail = false;
          throw new Error('test lost acknowledgement');
        }
        return result;
      }
    });
    const { reservationId } = await env.reserve('test-interrupted-commit');
    await expect(env.billfn.commitUsage(reservationId)).rejects.toThrow('test lost acknowledgement');
    await env.create().commitUsage(reservationId);
    await expect(env.meter()).resolves.toMatchObject({ current: 6, reserved: 0, pendingUsage: null });
    await expect(env.ledger()).resolves.toMatchObject([{ amount: 6 }]);
  });
});
