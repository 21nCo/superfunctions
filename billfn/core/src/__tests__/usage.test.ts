import type { Adapter, TransactionAdapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it } from 'vitest';
import { createBillFn, type BillFnCatalog } from '../index.js';

const subject = { principalId: 'test-usage-user' };
const billingAccountId = `ba_user_${subject.principalId}`;
const scope = { subject, resource: 'storage' };
const catalog: BillFnCatalog = {
  plans: [{
    productKey: 'test-product', planKey: 'test-plan', displayName: 'Test plan',
    features: {}, limits: { storage: 10, small_units: 1, large_units: 2 ** 32 }, prices: []
  }, {
    productKey: 'test-product', planKey: 'test-small-plan', displayName: 'Test small plan',
    features: {}, limits: { storage: 6 }, prices: []
  }]
};

async function setup(db: Adapter = memoryAdapter(), limits = catalog.plans[0]!.limits) {
  let clock = Date.parse('2026-11-01T12:00:00.000Z');
  const create = () => createBillFn({ db, catalog: { plans: [{ ...catalog.plans[0]!, limits }, ...catalog.plans.slice(1)] }, now: () => new Date(clock) });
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

async function setupAdmissionHooks() {
  const base = memoryAdapter();
  const hooks: {
    entitlementUnavailable: boolean;
    meterUnavailable?: boolean;
    entitlementRead?: () => void;
    ledgerRead?: () => void;
    fenced?: () => void | Promise<void>;
    cleared?: () => Promise<void>;
  } = { entitlementUnavailable: false };
  const env = await setup({
    ...base,
    async findOne<T>(params: Parameters<Adapter['findOne']>[0]): Promise<T | null> {
      if (hooks.entitlementUnavailable && params.model === 'entitlementSnapshots') {
        throw new Error('test entitlement read unavailable');
      }
      if (params.model === 'entitlementSnapshots') hooks.entitlementRead?.();
      if (params.model === 'usageLedger') hooks.ledgerRead?.();
      if (hooks.meterUnavailable && params.model === 'usageMeters') {
        throw new Error('test meter read unavailable');
      }
      return base.findOne<T>(params);
    },
    async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
      const affected = await base.updateMany(params);
      if (affected === 1 && params.model === 'usageMeters') {
        if (params.data.pendingUsage?.kind === 'admit') {
          await hooks.fenced?.();
        }
        if (params.data.pendingUsageAt === null) {
          await hooks.cleared?.();
        }
      }
      return affected;
    }
  });
  await env.billfn.quotaProvider.recordUsage({ ...subject, bytes: 1 });
  return { ...env, base, hooks };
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
    await expect(env.reserve(keys[grantedIndex]!)).resolves.toEqual({ ...outcomes[grantedIndex], repeated: true });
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
    const again = await env.reserve('test-expiry', 4, 30);
    expect(again).toMatchObject({ granted: true, repeated: false });
    expect(again.reservationId).not.toBe(reservationId);
    await expect(env.reserve('test-after-expiry', 6, 30)).resolves.toMatchObject({ granted: true });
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

  it.each([-1, NaN, Infinity, 0.2, 2 ** 31])('rejects invalid amount %s with 400 and preserves accounting', async (amount) => {
    const env = await setup();
    const { reservationId } = await env.reserve('test-held');
    await expect(env.reserve('test-invalid', amount)).rejects.toMatchObject({ status: 400 });
    await expect(env.billfn.commitUsage(reservationId, { amount })).rejects.toMatchObject({ status: 400 });
    await expect(env.billfn.recordUsage({ ...scope, amount })).rejects.toMatchObject({ status: 400 });
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 6 });
    await expect(env.ledger()).resolves.toHaveLength(0);
  });

  it('rejects holds beyond the storage boundary even when the entitlement allows more', async () => {
    const env = await setup();
    const input = { ...scope, resource: 'large_units' };
    const maximum = 2 ** 31 - 1;
    const { reservationId, granted } = await env.billfn.reserveUsage({
      ...input, amount: maximum, idempotencyKey: 'test-max-hold'
    });
    expect(granted).toBe(true);
    await expect(env.billfn.reserveUsage({
      ...input, amount: 1, idempotencyKey: 'test-over-max-hold'
    })).rejects.toMatchObject({ status: 400 });
    await env.billfn.commitUsage(reservationId);
    await expect(env.billfn.recordUsage({ ...input, amount: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(env.meter()).resolves.toMatchObject({ current: maximum, reserved: 0 });
    await expect(env.ledger()).resolves.toMatchObject([{ amount: maximum }]);
  });

  it('preserves exact-fit fractional checks for the legacy provider', async () => {
    const env = await setup();
    await env.billfn.quotaProvider.recordUsage({ ...subject, resource: 'small_units', bytes: 0.8 });
    await expect(env.billfn.quotaProvider.checkQuota({ ...subject, resource: 'small_units', requestedBytes: 0.2 }))
      .resolves.toMatchObject({ allowed: true, current: 0.8, limit: 1 });
  });

  it('frees an expired hold before checking the storage ceiling on a record', async () => {
    const env = await setup();
    const input = { ...scope, resource: 'large_units' };
    await env.billfn.reserveUsage({ ...input, amount: 2 ** 31 - 1, idempotencyKey: 'test-expiring-max', ttlSeconds: 1 });
    env.advance(1);
    await env.billfn.recordUsage({ ...input, amount: 1 });
    await expect(env.meter()).resolves.toMatchObject({ current: 1, reserved: 0 });
  });

  it('returns the event dispatch result when the independent usage sweep fails', async () => {
    const base = memoryAdapter();
    const env = await setup({
      ...base,
      async findMany<T>(params: Parameters<Adapter['findMany']>[0]): Promise<T[]> {
        if (params.model === 'usageMeters' && params.where?.some(({ field }) => field === 'pendingUsageAt')) {
          throw new Error('test usage sweep temporarily unavailable');
        }
        return base.findMany<T>(params);
      }
    });
    await expect(env.billfn.services.events.dispatch()).resolves.toMatchObject({ delivered: 0 });
  });

  it('rechecks effective entitlements after fencing the meter for admission', async () => {
    const base = memoryAdapter();
    let afterFence = () => {};
    const env = await setup({
      ...base,
      async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
        const affected = await base.updateMany(params);
        if (affected === 1 && params.model === 'usageMeters' && params.data.pendingUsage?.kind === 'admit') {
          afterFence();
        }
        return affected;
      }
    });
    await env.billfn.quotaProvider.recordUsage({ ...subject, bytes: 1 });
    afterFence = () => env.advance(24 * 60 * 60);
    const outcome = await env.reserve('test-entitlements-expire-at-admission', 6, 2 * 24 * 60 * 60);
    expect(outcome.granted).toBe(false);
    const again = await env.reserve('test-entitlements-expire-at-admission');
    expect(again).toMatchObject({ granted: false, state: 'denied', repeated: false });
    expect(again.reservationId).not.toBe(outcome.reservationId);
    await expect(env.meter()).resolves.toMatchObject({ current: 1, reserved: 0 });
  });

  it('denies a still-unexpired hold after the effective entitlement expires under the fence', async () => {
    const env = await setupAdmissionHooks();
    const oneDay = 24 * 60 * 60;
    env.hooks.fenced = () => env.advance(oneDay);
    const outcome = await env.reserve('test-expired-grant-live-hold', 6, 2 * oneDay);
    expect(outcome.granted).toBe(false);
    await expect(env.base.findOne({ model: 'usageReservations', namespace: 'billfn', where: [] }))
      .resolves.toMatchObject({ id: outcome.reservationId, status: 'denied', expiresAt: '2026-11-03T12:00:00.000Z' });
    await expect(env.meter()).resolves.toMatchObject({ current: 1, reserved: 0 });
  });

  it('clears an expired admission when entitlement reads remain unavailable', async () => {
    const env = await setupAdmissionHooks();
    env.hooks.fenced = () => { env.hooks.entitlementUnavailable = true; };
    await expect(env.reserve('test-expired-unavailable-entitlements', 6, 1)).rejects.toThrow('test entitlement read unavailable');
    env.advance(1);
    await env.billfn.services.events.dispatch();
    await expect(env.base.findOne({ model: 'usageReservations', namespace: 'billfn', where: [] }))
      .resolves.toMatchObject({ status: 'denied' });
    await expect(env.meter()).resolves.toMatchObject({ current: 1, reserved: 0, pendingUsageAt: null });
  });

  it('returns an earlier durable hold even when a newer admission cannot read entitlements', async () => {
    const env = await setupAdmissionHooks();
    env.hooks.cleared = async () => {
      env.hooks.cleared = undefined;
      env.hooks.fenced = () => { env.hooks.entitlementUnavailable = true; };
      await expect(env.reserve('test-newer-unavailable-admission', 1)).rejects.toThrow('test entitlement read unavailable');
    };
    const earlier = await env.reserve('test-earlier-durable-admission');
    expect(earlier.granted).toBe(true);
    await expect(env.base.findOne({ model: 'usageReservations', namespace: 'billfn', where: [] }))
      .resolves.toMatchObject({ id: earlier.reservationId, status: 'active' });
    await expect(env.meter()).resolves.toMatchObject({ current: 1, reserved: 6, pendingUsage: { kind: 'admit' }, pendingUsageAt: expect.any(String) });
  });

  it('returns a hold straight after settling it when the next meter read would fail', async () => {
    const env = await setupAdmissionHooks();
    env.hooks.cleared = async () => { env.hooks.meterUnavailable = true; };
    const outcome = await env.reserve('test-meter-read-fails-after-settling');
    expect(outcome.granted).toBe(true);
    env.hooks.meterUnavailable = false;
    await expect(env.meter()).resolves.toMatchObject({ current: 1, reserved: 6, pendingUsageAt: null });
  });

  it('returns a hold that another process settled when the meter read fails', async () => {
    const env = await setupAdmissionHooks();
    env.hooks.fenced = async () => {
      await env.create().services.events.dispatch();
      env.hooks.meterUnavailable = true;
    };
    const outcome = await env.reserve('test-meter-read-fails-after-helper');
    expect(outcome.granted).toBe(true);
    env.hooks.meterUnavailable = false;
    await expect(env.meter()).resolves.toMatchObject({ current: 1, reserved: 6, pendingUsageAt: null });
  });

  it('rejects an unresolved resource before storing a reservation outcome', async () => {
    const env = await setup();
    await expect(env.billfn.reserveUsage({
      ...scope, resource: 'test-unconfigured', amount: 1, idempotencyKey: 'test-unresolved'
    })).rejects.toMatchObject({ status: 400 });
    await expect(env.meter()).resolves.toBeNull();
  });

  it('returns success when the last meter CAS writes durably but reports zero affected rows', async () => {
    const base = memoryAdapter();
    let recordAttempts = 0;
    const env = await setup({
      ...base,
      async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
        if (params.model === 'usageMeters' && params.data.pendingUsage?.kind === 'record') {
          recordAttempts += 1;
          if (recordAttempts === 50) {
            await base.updateMany(params);
          }
          return 0;
        }
        return base.updateMany(params);
      }
    });
    await env.billfn.quotaProvider.recordUsage({ ...subject, bytes: 1 });
    await env.billfn.recordUsage({ ...scope, amount: 2 });
    expect(recordAttempts).toBe(50);
    await expect(env.meter()).resolves.toMatchObject({ current: 3, pendingUsageAt: null });
    await expect(env.ledger()).resolves.toMatchObject([{ amount: 1 }, { amount: 2 }]);
  });

  // A normal row count needs no read after the write, so those two steps are
  // never reached. `pending` rows leave the marker for the next caller.
  describe.each([
    { reported: 1, failing: 'meter read', reached: false, pending: false },
    { reported: 1, failing: 'ledger read', reached: false, pending: false },
    { reported: 1, failing: 'ledger insert', reached: true, pending: true },
    { reported: 1, failing: 'marker clear', reached: true, pending: true },
    { reported: 0, failing: 'meter read', reached: true, pending: false },
    { reported: 0, failing: 'ledger read', reached: true, pending: true },
    { reported: 0, failing: 'ledger insert', reached: true, pending: true },
    { reported: 0, failing: 'marker clear', reached: true, pending: true }
  ])('unkeyed record reporting $reported rows when the $failing fails', ({ reported, failing, reached, pending }) => {
    it.each(['reader', 'writer'])('counts once with a retrying caller and is completed by the next %s', async (next) => {
      const base = memoryAdapter();
      let armed = false;
      let failed = false;
      const step = (name: string) => {
        if (armed && name === failing) {
          armed = false;
          failed = true;
          throw new Error(`test ${name} unavailable`);
        }
      };
      const env = await setup({
        ...base,
        async findOne<T>(params: Parameters<Adapter['findOne']>[0]): Promise<T | null> {
          step(params.model === 'usageMeters' ? 'meter read' : params.model === 'usageLedger' ? 'ledger read' : params.model);
          return base.findOne<T>(params);
        },
        async create<T>(params: Parameters<Adapter['create']>[0]): Promise<T> {
          step(params.model === 'usageLedger' ? 'ledger insert' : params.model);
          return base.create<T>(params);
        },
        async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
          step(params.data.pendingUsageAt === null ? 'marker clear' : params.model);
          const affected = await base.updateMany(params);
          if (params.data.pendingUsage?.kind !== 'record' || failed) return affected;
          armed = true;
          return reported;
        }
      });
      await env.billfn.quotaProvider.recordUsage({ ...subject, bytes: 1 });
      const record = () => env.billfn.recordUsage({ ...scope, amount: 2 });
      await record().catch(record);
      armed = false;
      expect(failed).toBe(reached);
      await expect(env.meter()).resolves.toMatchObject({ current: 3, pendingUsage: { kind: 'record' }, pendingUsageAt: pending ? expect.any(String) : null });

      failed = true;
      if (next === 'reader') {
        await env.create().quotaProvider.getUsage(subject.principalId);
      } else {
        await env.create().recordUsage({ ...scope, amount: 4 });
      }
      const amounts = next === 'reader' ? [1, 2] : [1, 2, 4];
      await expect(env.ledger()).resolves.toMatchObject(amounts.map((amount) => ({ amount })));
      await expect(env.meter()).resolves.toMatchObject({
        current: amounts.reduce((sum, amount) => sum + amount, 0), pendingUsageAt: null
      });
    });
  });

  it.each([
    { outage: 'the write is stored but reports zero rows and the meter stays unreadable', stored: true, throws: false },
    { outage: 'the write is stored but its acknowledgement is lost', stored: true, throws: true },
    { outage: 'the write never arrives', stored: false, throws: true }
  ])('counts once when a caller retries with the key from the error after $outage', async ({ stored, throws }) => {
    const base = memoryAdapter();
    let armed = false;
    let unavailable = false;
    const env = await setup({
      ...base,
      async findOne<T>(params: Parameters<Adapter['findOne']>[0]): Promise<T | null> {
        if (unavailable && params.model === 'usageMeters') throw new Error('test meter read unavailable');
        return base.findOne<T>(params);
      },
      async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
        if (!armed || params.data.pendingUsage?.kind !== 'record') return base.updateMany(params);
        armed = false;
        if (stored) await base.updateMany(params);
        if (throws) throw new Error('test write acknowledgement lost');
        unavailable = true;
        return 0;
      }
    });
    await env.billfn.quotaProvider.recordUsage({ ...subject, bytes: 1 });
    armed = true;
    const error = await env.billfn.recordUsage({ ...scope, amount: 2 }).catch((reason) => reason);
    expect(error).toMatchObject({ code: 'BILLFN_USAGE_RESULT_UNKNOWN', retryable: false, details: { idempotencyKey: expect.any(String) } });
    unavailable = false;
    const retry = { ...scope, amount: 2, idempotencyKey: error.details.idempotencyKey };
    await env.create().recordUsage(retry);
    await env.create().recordUsage(retry);
    await expect(env.meter()).resolves.toMatchObject({ current: 3, pendingUsageAt: null });
    await expect(env.ledger()).resolves.toMatchObject([{ amount: 1 }, { amount: 2 }]);
  });

  it('counts every call without a key and stores no key for it', async () => {
    const env = await setup();
    await env.billfn.recordUsage({ ...scope, amount: 2 });
    await env.billfn.recordUsage({ ...scope, amount: 2 });
    await expect(env.meter()).resolves.toMatchObject({ current: 4 });
    const rows = await env.ledger() as { amount: number; idempotencyKey?: string | null }[];
    expect(rows.map(({ amount, idempotencyKey }) => [amount, idempotencyKey ?? null])).toEqual([[2, null], [2, null]]);
  });

  it('does not apply a finished write again for the next reader or writer', async () => {
    const base = memoryAdapter();
    const env = await setup(base);
    await env.billfn.recordUsage({ ...scope, amount: 2 });
    await expect(env.meter()).resolves.toMatchObject({ current: 2, pendingUsage: { kind: 'record' }, pendingUsageAt: null });
    // Without its ledger row, applying the finished write again would insert it again.
    await base.deleteMany({ model: 'usageLedger', where: [{ field: 'amount', operator: 'eq', value: 2 }], namespace: 'billfn' });
    await expect(env.quota(0)).resolves.toMatchObject({ current: 2 });
    await expect(env.ledger()).resolves.toEqual([]);
    await env.create().recordUsage({ ...scope, amount: 3 });
    await env.create().quotaProvider.recordUsage({ ...subject, bytes: 1 });
    await expect(env.ledger()).resolves.toMatchObject([{ amount: 3 }, { amount: 1 }]);
    await expect(env.meter()).resolves.toMatchObject({ current: 6, pendingUsageAt: null });
  });

  it('settles writes on an adapter that rejects a plain null for JSON fields', async () => {
    const base = memoryAdapter();
    const env = await setup({
      ...base,
      async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
        if (params.data.pendingUsage === null) throw new Error('Argument `pendingUsage` must not be null');
        return base.updateMany(params);
      }
    });
    await env.billfn.recordUsage({ ...scope, amount: 1 });
    const { reservationId } = await env.reserve('test-json-null', 2);
    await env.billfn.commitUsage(reservationId);
    await expect(env.meter()).resolves.toMatchObject({ current: 3, reserved: 0, pendingUsageAt: null });
  });

  it.each(['before', 'under'])('leaves out a hold that expired %s the fence when admitting another', async (when) => {
    const env = await setupAdmissionHooks();
    const oneDay = 24 * 60 * 60;
    await env.billfn.services.grants.create({
      billingAccountId, subject, planKey: 'test-small-plan', kind: 'trial',
      expiresAt: '2026-11-05T12:00:00.000Z', operator: { id: 'test-operator', type: 'service' }
    });
    expect((await env.reserve('test-expiring-hold', 4, oneDay)).granted).toBe(true);
    if (when === 'under') {
      env.hooks.fenced = () => { env.hooks.fenced = undefined; env.advance(oneDay); };
    } else {
      env.hooks.entitlementRead = () => { env.hooks.entitlementRead = undefined; env.advance(oneDay); };
    }
    expect((await env.reserve('test-fits-after-expiry', 5, 2 * oneDay)).granted).toBe(true);
    await env.billfn.services.events.dispatch();
    await expect(env.meter()).resolves.toMatchObject({ current: 1, reserved: 5, pendingUsageAt: null });
  });

  it('cleans up other meters when one admission keeps failing', async () => {
    const env = await setupAdmissionHooks();
    const other = await env.billfn.reserveUsage({ ...scope, resource: 'small_units', amount: 1, idempotencyKey: 'test-other-hold', ttlSeconds: 60 });
    env.hooks.fenced = () => { env.hooks.entitlementUnavailable = true; };
    await expect(env.reserve('test-stuck-admission')).rejects.toThrow('test entitlement read unavailable');
    env.advance(60);
    await env.billfn.services.events.dispatch();
    await expect(env.base.findOne({
      model: 'usageReservations', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: other.reservationId }]
    })).resolves.toMatchObject({ status: 'expired' });
  });

  it('releases any number of expired holds with the same number of queries', async () => {
    const queries: Record<string, number[]> = {};
    for (const holds of [0, 8, 100]) {
      let count = 0;
      const base = memoryAdapter();
      const counted = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A) => { count += 1; return run(...args); };
      const env = await setup({
        ...base,
        findOne: counted(base.findOne) as Adapter['findOne'],
        findMany: counted(base.findMany) as Adapter['findMany'],
        create: counted(base.create) as Adapter['create'],
        updateMany: counted(base.updateMany)
      });
      const large = { ...scope, resource: 'large_units', amount: 1 };
      const fill = async (round: string) => {
        await env.billfn.reserveUsage({ ...large, idempotencyKey: `test-${round}-live`, ttlSeconds: 3600 });
        for (let index = 0; index < holds; index += 1) {
          await env.billfn.reserveUsage({ ...large, idempotencyKey: `test-${round}-${index}`, ttlSeconds: 60 });
        }
        env.advance(60);
        count = 0;
      };
      await fill('read');
      await env.billfn.getUsage(subject);
      (queries.read ??= []).push(count);
      await fill('cleanup');
      await env.billfn.services.events.dispatch();
      (queries.cleanup ??= []).push(count);
      await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 2, pendingUsageAt: null });
      const rows = await base.findMany<{ status: string }>({ model: 'usageReservations', namespace: 'billfn', where: [] });
      expect(rows.filter(({ status }) => status === 'expired')).toHaveLength(2 * holds);
      expect(rows.filter(({ status }) => status === 'active')).toHaveLength(2);
    }
    for (const [none, eight, hundred] of Object.values(queries)) {
      expect(eight).toBeGreaterThan(none!);
      expect(hundred).toBe(eight);
      expect(hundred).toBeLessThan(25);
    }
  });

  describe.each(['hold update', 'marker clear'])('an expiry cut off at the %s', (cut) => {
    it.each(['reader', 'writer', 'cleanup'])('is completed once by the next %s', async (next) => {
      const base = memoryAdapter();
      let armed = false;
      const released: number[] = [];
      const env = await setup({
        ...base,
        async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
          const step = params.data.status === 'expired' ? 'hold update' : params.data.pendingUsageAt === null ? 'marker clear' : '';
          if (armed && step === cut) {
            armed = false;
            throw new Error('test expiry cut off');
          }
          const affected = await base.updateMany(params);
          if (step === 'hold update' && affected > 0) released.push(affected);
          return affected;
        }
      });
      await env.reserve('test-expiring-first', 2, 60);
      await env.reserve('test-expiring-second', 3, 60);
      await env.reserve('test-live', 4, 3600);
      env.advance(60);
      armed = true;
      await expect(env.quota(0)).rejects.toThrow('test expiry cut off');
      await expect(env.meter()).resolves.toMatchObject({ reserved: 4, pendingUsage: { kind: 'expire' }, pendingUsageAt: expect.any(String) });
      const resumed = env.create();
      if (next === 'reader') {
        await resumed.quotaProvider.checkQuota({ ...subject, requestedBytes: 0 });
      } else if (next === 'writer') {
        await resumed.recordUsage({ ...scope, amount: 1 });
      } else {
        await resumed.services.events.dispatch();
      }
      await resumed.getUsage(subject);
      expect(released).toEqual([2]);
      await expect(env.meter()).resolves.toMatchObject({ current: next === 'writer' ? 1 : 0, reserved: 4, pendingUsageAt: null });
      const rows = await base.findMany<{ amount: number; status: string }>({ model: 'usageReservations', namespace: 'billfn', where: [] });
      expect(rows.map(({ amount, status }) => [amount, status])).toEqual([[2, 'expired'], [3, 'expired'], [4, 'active']]);
    });
  });

  it('corrects the reserved total after a delayed expiry ends a hold from a slower clock', async () => {
    const base = memoryAdapter();
    let interleave: (() => Promise<void>) | undefined;
    const env = await setup({
      ...base,
      async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
        const run = interleave;
        if (run && params.data.status === 'expired') {
          interleave = undefined;
          await run();
        }
        return base.updateMany(params);
      }
    });
    await env.reserve('test-expires-first', 2, 60);
    env.advance(60);
    interleave = async () => {
      await env.create().services.events.dispatch();
      env.advance(-30);
      expect((await env.reserve('test-slower-clock', 4, 10)).granted).toBe(true);
      env.advance(30);
    };
    await env.quota(0);
    await expect(env.quota(10)).resolves.toMatchObject({ allowed: true, current: 0 });
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 0, pendingUsageAt: null });
  });

  it('keeps an account listing within 50 queries when many meters have expired holds', async () => {
    const base = memoryAdapter();
    let queries = 0;
    const count = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A) => { queries += 1; return run(...args); };
    const resources = Array.from({ length: 30 }, (_, index) => `test-meter-${index}`);
    const env = await setup({
      ...base,
      findOne: count(base.findOne) as Adapter['findOne'],
      findMany: count(base.findMany) as Adapter['findMany'],
      create: count(base.create) as Adapter['create'],
      updateMany: count(base.updateMany)
    }, { storage: 10, ...Object.fromEntries(resources.map((resource) => [resource, 10])) });
    for (const resource of resources) {
      await env.billfn.recordUsage({ subject, resource, amount: 3 });
      await env.billfn.reserveUsage({ subject, resource, amount: 7, idempotencyKey: 'test-list-hold', ttlSeconds: 60 });
    }
    env.advance(60);
    queries = 0;
    const listed = await env.billfn.getUsage(subject);
    expect(queries).toBeLessThanOrEqual(50);
    expect(listed.data?.usage).toEqual(resources.map((resource) => ({ resource, current: 3, limit: 10 })));
    await expect(env.billfn.quotaProvider.checkQuota({ ...subject, resource: resources[29]!, requestedBytes: 7 })).resolves.toMatchObject({ allowed: true });
  });

  it('renews the job lease once per meter however many holds expired', async () => {
    const renewals: number[] = [];
    for (const holds of [1, 100]) {
      const base = memoryAdapter();
      let count = 0;
      const env = await setup({
        ...base,
        async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
          if (params.model === 'reconciliationJobs') count += 1;
          return base.updateMany(params);
        }
      });
      for (let index = 0; index < holds; index += 1) {
        await env.billfn.reserveUsage({ ...scope, resource: 'large_units', amount: 1, idempotencyKey: `test-lease-${index}`, ttlSeconds: 60 });
      }
      env.advance(60);
      const job = await env.billfn.enqueueReconciliationJob({ kind: 'lifecycle-events' });
      count = 0;
      await expect(env.billfn.runReconciliationJob({ jobId: job.data!.job.id })).resolves.toMatchObject({ data: { job: { status: 'succeeded' } } });
      renewals.push(count);
      await expect(env.meter()).resolves.toMatchObject({ reserved: 0, pendingUsageAt: null });
    }
    expect(renewals[0]).toBeGreaterThan(0);
    expect(renewals[1]).toBe(renewals[0]);
  });

  it.each(['reserve', 'record'])('settles an expired hold before the range check of a %s', async (action) => {
    const env = await setupAdmissionHooks();
    const large = { ...scope, resource: 'large_units' };
    const full = await env.billfn.reserveUsage({ ...large, amount: 2 ** 31 - 1, idempotencyKey: 'test-full-range', ttlSeconds: 60 });
    expect(full.granted).toBe(true);
    if (action === 'reserve') {
      env.hooks.entitlementRead = () => { env.hooks.entitlementRead = undefined; env.advance(60); };
      await expect(env.billfn.reserveUsage({ ...large, amount: 1, idempotencyKey: 'test-after-full-range' })).resolves.toMatchObject({ granted: true });
    } else {
      env.hooks.ledgerRead = () => { env.hooks.ledgerRead = undefined; env.advance(60); };
      await env.billfn.recordUsage({ ...large, amount: 1 });
    }
    await expect(env.base.findOne({ model: 'usageMeters', namespace: 'billfn', where: [{ field: 'resource', operator: 'eq', value: 'large_units' }] }))
      .resolves.toMatchObject(action === 'reserve' ? { current: 0, reserved: 1 } : { current: 1, reserved: 0 });
  });

  it('reaches meters behind a full batch of failing ones during cleanup', async () => {
    const base = memoryAdapter();
    let failing = true;
    const env = await setup({
      ...base,
      async create<T>(params: Parameters<Adapter['create']>[0]): Promise<T> {
        if (params.model === 'usageLedger' && (failing || params.data.resource !== 'healthy')) {
          throw new Error('test ledger insert unavailable');
        }
        return base.create<T>(params);
      }
    });
    // Each call returns once its write is stored and leaves the marker for cleanup.
    for (let index = 0; index < 100; index += 1) {
      await env.billfn.recordUsage({ subject, resource: `failing-${index}`, amount: 1 });
    }
    env.advance(1);
    await env.billfn.recordUsage({ subject, resource: 'healthy', amount: 1 });
    failing = false;
    await env.billfn.services.events.dispatch();
    await expect(env.ledger()).resolves.toMatchObject([{ resource: 'healthy', amount: 1 }]);
  });

  it('lists every meter of an account and reads again only those that need it', async () => {
    const base = memoryAdapter();
    let meterReads = 0;
    const env = await setup({
      ...base,
      async findOne<T>(params: Parameters<Adapter['findOne']>[0]): Promise<T | null> {
        if (params.model === 'usageMeters') meterReads += 1;
        return base.findOne<T>(params);
      }
    });
    await env.billfn.recordUsage({ ...scope, amount: 2 });
    await env.billfn.recordUsage({ ...scope, resource: 'large_units', amount: 3 });
    await env.billfn.reserveUsage({ ...scope, resource: 'small_units', amount: 1, idempotencyKey: 'test-list', ttlSeconds: 60 });
    const list = async () => (await env.billfn.getUsage(subject)).data?.usage;
    const usage = [{ resource: 'storage', current: 2 }, { resource: 'large_units', current: 3 }, { resource: 'small_units', current: 0 }];
    meterReads = 0;
    await expect(list()).resolves.toMatchObject(usage);
    expect(meterReads).toBe(0);
    env.advance(60);
    await expect(list()).resolves.toMatchObject(usage);
    await expect(base.findOne({ model: 'usageReservations', namespace: 'billfn', where: [] })).resolves.toMatchObject({ status: 'expired' });
  });

  it('keeps delimiter-containing meter scopes distinct across writers', async () => {
    const env = await setup();
    const other = { principalId: `${subject.principalId}:test` };
    await env.billfn.quotaProvider.recordUsage({ ...other, resource: 'bytes', bytes: 3 });
    await env.billfn.recordUsage({ subject, resource: 'test:bytes', amount: 2 });
    await expect(env.billfn.quotaProvider.getUsage(other.principalId, undefined, 'bytes')).resolves.toMatchObject({ current: 3 });
    await expect(env.billfn.quotaProvider.getUsage(subject.principalId, undefined, 'test:bytes')).resolves.toMatchObject({ current: 2 });
  });

  it('repairs a committed reservation whose ledger insert stopped before acknowledgement', async () => {
    const base = memoryAdapter();
    let fail = true;
    const env = await setup({
      ...base,
      async transaction<R>(run: (tx: TransactionAdapter) => Promise<R>): Promise<R> {
        return base.transaction((tx) => run({
          ...tx,
          async create<T>(params: Parameters<Adapter['create']>[0]): Promise<T> {
            if (params.model === 'usageLedger' && await tx.findOne({
              model: params.model,
              where: [{ field: 'id', operator: 'eq', value: params.data.id }],
              namespace: params.namespace
            })) {
              throw new Error('test duplicate aborts the transaction');
            }
            return tx.create<T>(params);
          }
        }));
      },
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
    await env.create().quotaProvider.recordUsage({ ...subject, bytes: 1 });
    await env.create().commitUsage(reservationId);
    await expect(env.meter()).resolves.toMatchObject({ current: 7, reserved: 0, pendingUsageAt: null });
    await expect(env.ledger()).resolves.toMatchObject([{ amount: 6 }, { amount: 1 }]);
  });
});

describe('BillFn usage reservation states', () => {
  type Env = Awaited<ReturnType<typeof setup>>;
  const key = 'test-operation';
  const expiresAt = '2026-11-01T12:15:00.000Z';
  const totals = async (env: Env) => {
    const { current, reserved } = await env.meter() as { current: number; reserved: number };
    return [current, reserved];
  };
  const caught = (run: Promise<unknown>) => run.then(() => undefined, (error) => error);
  const allRows = async (db: Adapter) => Promise.all(['billingAccounts', 'usageMeters', 'usageReservations', 'usageLedger']
    .map((model) => db.findMany({ model, where: [], namespace: 'billfn' })));

  // Each ends the first attempt of the key.
  const ended: Array<[string, (env: Env) => Promise<string>]> = [
    ['released', async (env) => {
      const { reservationId } = await env.reserve(key);
      await env.billfn.releaseUsage(reservationId);
      return reservationId;
    }],
    ['expired and marked', async (env) => {
      const { reservationId } = await env.reserve(key);
      env.advance(900);
      await env.billfn.services.events.dispatch();
      return reservationId;
    }],
    ['expired and not marked yet', async (env) => {
      const { reservationId } = await env.reserve(key);
      env.advance(900);
      return reservationId;
    }],
    ['denied', async (env) => (await env.reserve(key, 11)).reservationId]
  ];

  it('says that a first call made the reservation, and finds an active or committed one', async () => {
    const env = await setup();
    const first = await env.reserve(key);
    expect(first).toEqual({ reservationId: expect.stringMatching(/^usr_[0-9a-f]{64}$/), granted: true, state: 'active', amount: 6, expiresAt, repeated: false });
    env.advance(60);
    await expect(env.reserve(key)).resolves.toEqual({ ...first, repeated: true });
    await env.billfn.commitUsage(first.reservationId, { amount: 4 });
    env.advance(3600);
    await expect(env.reserve(key)).resolves.toEqual({ ...first, granted: false, state: 'committed', repeated: true });
    await expect(env.reserve('test-too-much', 7)).resolves.toMatchObject({ granted: false, state: 'denied', amount: 7, repeated: false });
    expect(await totals(env)).toEqual([4, 0]);
  });

  it.each(['active', 'committed'])('refuses another amount for an %s reservation', async (state) => {
    const base = memoryAdapter();
    const env = await setup(base);
    const { reservationId } = await env.reserve(key, 1);
    if (state === 'committed') await env.billfn.commitUsage(reservationId);
    const before = await allRows(base);
    await expect(env.reserve(key, 5)).rejects.toMatchObject({
      code: 'BILLFN_VALIDATION_ERROR', status: 400, details: { reason: 'reservation_amount_mismatch' }
    });
    expect(await allRows(base)).toEqual(before);
  });

  it.each(ended)('reserves again after an attempt that was %s, out of reach of the old ID', async (_name, end) => {
    const env = await setup();
    const old = await end(env);
    const next = await env.reserve(key, 5);
    expect(next).toMatchObject({ granted: true, state: 'active', amount: 5, repeated: false });
    expect(next.reservationId).not.toBe(old);
    await env.billfn.releaseUsage(old);
    await expect(env.billfn.commitUsage(old)).rejects.toMatchObject({ status: 409 });
    expect(await totals(env)).toEqual([0, 5]);
    await expect(env.reserve(key, 5)).resolves.toEqual({ ...next, repeated: true });
    await env.billfn.commitUsage(next.reservationId);
    await env.billfn.releaseUsage(old);
    expect(await totals(env)).toEqual([5, 0]);
  });

  it.each(ended)('makes one reservation for twenty repeats at once after an attempt that was %s', async (_name, end) => {
    const env = await setup();
    const old = await end(env);
    const all = await Promise.all(Array.from({ length: 20 }, () => env.create().reserveUsage({ ...scope, idempotencyKey: key, amount: 6 })));
    expect(new Set(all.map(({ reservationId }) => reservationId)).size).toBe(1);
    expect(all[0]!.reservationId).not.toBe(old);
    expect(all.every(({ granted }) => granted)).toBe(true);
    expect(all.filter(({ repeated }) => !repeated)).toHaveLength(1);
    expect(await totals(env)).toEqual([0, 6]);
  });

  it('shares one refusal between calls at the same moment', async () => {
    const base = memoryAdapter();
    const env = await setup(base);
    const all = await Promise.all(Array.from({ length: 20 }, () => env.reserve(key, 11)));
    expect(all.filter(({ repeated }) => !repeated)).toHaveLength(1);
    expect(all.every(({ granted, state }) => !granted && state === 'denied')).toBe(true);
    await expect(base.findMany({ model: 'usageReservations', where: [], namespace: 'billfn' })).resolves.toHaveLength(1);
  });

  it('finds the newest of many attempts with the same number of store calls', async () => {
    const base = memoryAdapter();
    let calls = 0;
    const counted = Object.fromEntries((['findOne', 'findMany', 'create', 'updateMany'] as const).map((name) =>
      [name, (params: never) => { calls += 1; return (base[name] as (input: never) => unknown)(params); }]));
    const env = await setup({ ...base, ...counted } as Adapter);
    await env.billfn.recordUsage({ ...scope, amount: 1 });
    const count = async <T>(run: () => Promise<T>) => { calls = 0; return [await run(), calls] as const; };
    const ids = new Set<string>();
    const made = new Set<number>();
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const [{ reservationId }, reserveCalls] = await count(() => env.reserve(key));
      ids.add(reservationId);
      made.add(reserveCalls);
      await env.billfn.releaseUsage(reservationId);
    }
    expect(ids.size).toBe(12);
    // The first attempt and the twelfth make the same number of calls.
    expect([...made]).toEqual([16]);
    const last = await env.reserve(key);
    expect(await count(() => env.reserve(key))).toEqual([{ ...last, repeated: true }, 5]);
    await expect(base.findMany({ model: 'usageReservations', where: [], namespace: 'billfn' })).resolves.toHaveLength(13);
    const foreign = { subject: { principalId: 'test-nobody' }, resource: 'storage' };
    const [, unknownCalls] = await count(() => caught(env.billfn.commitUsage('usr_test-unknown', foreign)));
    const [, foreignCalls] = await count(() => caught(env.billfn.commitUsage(last.reservationId, foreign)));
    expect([unknownCalls, foreignCalls]).toEqual([1, 1]);
  });

  it('tells the maker from the others when the store never reports a changed row', async () => {
    const base = memoryAdapter();
    const env = await setup({ ...base, async updateMany(params: Parameters<Adapter['updateMany']>[0]) { await base.updateMany(params); return 0; } });
    await env.billfn.recordUsage({ ...scope, amount: 1 });
    await expect(env.reserve(key)).resolves.toMatchObject({ granted: true, repeated: false });
    await expect(env.reserve(key)).resolves.toMatchObject({ granted: true, repeated: true });
    const all = await Promise.all(Array.from({ length: 5 }, () => env.reserve('test-at-once', 1)));
    expect(all.every(({ granted }) => granted)).toBe(true);
    expect(all.filter(({ repeated }) => !repeated).length).toBeLessThanOrEqual(1);
    await expect(env.reserve('test-refused', 9)).resolves.toMatchObject({ granted: false, repeated: false });
  });

  it('settles only for the account and resource it was reserved for', async () => {
    const base = memoryAdapter();
    const env = await setup(base);
    const { reservationId } = await env.reserve(key);
    await env.billfn.recordUsage({ ...scope, resource: 'small_units', amount: 1 });
    const before = await allRows(base);
    const calls = [
      (id: string, owner: typeof scope) => env.billfn.commitUsage(id, { amount: 2, ...owner }),
      (id: string, owner: typeof scope) => env.billfn.releaseUsage(id, owner)
    ];
    for (const settle of calls) {
      const unknown = await caught(settle('usr_test-unknown', scope));
      expect(unknown).toMatchObject({ code: 'BILLFN_NOT_FOUND', status: 404 });
      for (const owner of [
        { subject: { principalId: 'test-other-user' }, resource: 'storage' },
        { subject: { principalId: subject.principalId.toUpperCase() }, resource: 'storage' },
        { subject: { ...subject, tenantId: 'test-tenant' }, resource: 'storage' },
        { subject, resource: 'small_units' },
        { subject, resource: 'test-unknown' }
      ]) {
        const error = await caught(settle(reservationId, owner));
        expect({ ...error, message: error.message }).toEqual({ ...unknown, message: unknown.message });
      }
      const callable = Object.assign(() => {}, { subject: { principalId: 'test-other-user' }, resource: 'storage' });
      await expect(env.billfn.releaseUsage(reservationId, callable)).rejects.toMatchObject({ status: 404 });
      for (const half of [{ subject }, { resource: 'storage' }, { subject: undefined, resource: undefined }, { subject: undefined, resource: 'storage' }]) {
        await expect(settle(reservationId, half as never)).rejects.toMatchObject({ status: 400 });
      }
    }
    expect(await allRows(base)).toEqual(before);
    await env.billfn.commitUsage(reservationId, { amount: 2, ...scope });
    expect(await totals(env)).toEqual([2, 0]);
    const freed = await env.reserve('test-freed');
    await env.billfn.releaseUsage(freed.reservationId, scope);
    expect(await totals(env)).toEqual([2, 0]);
  });

  it('gives the reason of a conflict apart from its message', async () => {
    const base = memoryAdapter();
    let busy = false;
    const env = await setup({
      ...base,
      updateMany: async (params: Parameters<Adapter['updateMany']>[0]) => busy ? 0 : base.updateMany(params)
    });
    const reason = async (id: string) => {
      const error = await caught(env.billfn.commitUsage(id));
      expect(error).toMatchObject({ code: 'BILLFN_CONFLICT', status: 409 });
      return error.details.reason;
    };
    const released = await env.reserve('test-released');
    await env.billfn.releaseUsage(released.reservationId);
    expect(await reason(released.reservationId)).toBe('reservation_inactive');
    expect(await reason((await env.reserve('test-denied', 11)).reservationId)).toBe('reservation_inactive');
    const { reservationId } = await env.reserve(key);
    busy = true;
    expect(await reason(reservationId)).toBe('concurrent_writes');
    busy = false;
    env.advance(900);
    expect(await reason(reservationId)).toBe('reservation_expired');
    await env.billfn.services.events.dispatch();
    expect(await reason(reservationId)).toBe('reservation_expired');
  });

  it('keeps a commit that a late expiry of another server overtakes, so its key is not counted again', async () => {
    const base = memoryAdapter();
    const env = await setup({
      ...base,
      async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
        if (params.model === 'usageMeters' && params.data.pendingUsage?.kind === 'finish') {
          await base.updateMany({
            model: 'usageReservations', where: [{ field: 'status', operator: 'eq', value: 'active' }], data: { status: 'expired' }, namespace: 'billfn'
          });
        }
        return base.updateMany(params);
      }
    });
    const { reservationId } = await env.reserve(key, 3);
    await env.billfn.commitUsage(reservationId);
    await expect(env.reserve(key, 3)).resolves.toMatchObject({ reservationId, granted: false, state: 'committed', repeated: true });
    await expect(env.ledger()).resolves.toHaveLength(1);
    expect(await totals(env)).toEqual([3, 0]);
  });

  it('answers with its own reservation when another call has already released it and reserved again', async () => {
    const env = await setupAdmissionHooks();
    let later: Awaited<ReturnType<Env['reserve']>> | undefined;
    env.hooks.cleared = async () => {
      env.hooks.cleared = undefined;
      const { reservationId } = await env.reserve(key);
      await env.billfn.releaseUsage(reservationId);
      later = await env.reserve(key, 4);
    };
    const own = await env.reserve(key);
    expect(own).toMatchObject({ granted: false, state: 'released', amount: 6, repeated: false });
    expect(later).toMatchObject({ granted: true, state: 'active', amount: 4, repeated: false });
    expect(later!.reservationId).not.toBe(own.reservationId);
    expect(await totals(env)).toEqual([1, 4]);
  });

  it('never holds and counts more than the limit in mixed calls at once', async () => {
    let seed = 144;
    const pick = (size: number) => { seed = (seed * 48271) % 2147483647; return seed % size; };
    const base = memoryAdapter();
    const env = await setup(base);
    const ids: string[] = [];
    for (let round = 0; round < 60; round += 1) {
      await Promise.all(Array.from({ length: 8 }, async () => {
        const billfn = env.create();
        const id = ids[pick(ids.length || 1)];
        const action = pick(5);
        const work = action > 1 || !id
          ? billfn.reserveUsage({ ...scope, idempotencyKey: `test-mixed-${round >> 3}-${pick(3)}`, amount: 1, ttlSeconds: 20 + pick(40) }).then(({ reservationId }) => { ids.push(reservationId); })
          : action === 1 ? billfn.commitUsage(id) : billfn.releaseUsage(id);
        const error = await caught(work);
        if (error) expect(error).toMatchObject({ status: 409 });
      }));
      if (pick(3) === 0) env.advance(15);
      const rows = await base.findMany<{ status: string; amount: number }>({ model: 'usageReservations', where: [], namespace: 'billfn' });
      const sum = (status: string) => rows.filter((row) => row.status === status).reduce((total, { amount }) => total + amount, 0);
      const [current, reserved] = await totals(env);
      expect(current! + reserved!).toBeLessThanOrEqual(10);
      expect([current, reserved]).toEqual([sum('committed'), sum('active')]);
    }
    expect(ids.length).toBeGreaterThan(100);
  });
});
