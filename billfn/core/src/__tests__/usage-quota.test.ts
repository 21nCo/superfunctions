import type { Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it } from 'vitest';
import { createBillFn, type BillFnPlanDefinition } from '../index.js';

const NOVEMBER = '2026-11-01T00:00:00.000Z';
const DECEMBER = '2026-12-01T00:00:00.000Z';
const JANUARY = '2027-01-01T00:00:00.000Z';
const LAST_OF_NOVEMBER = '2026-11-30T23:59:59.999Z';
const subject = { principalId: 'test-quota-user' };
const billingAccountId = `ba_user_${subject.principalId}`;
const namespace = 'billfn';
const resource = 'api_requests';

const plan = (planKey: string, limits: Record<string, number>, refills = false): BillFnPlanDefinition => ({
  productKey: 'test-product', planKey, displayName: planKey, features: {}, prices: [], limits,
  ...(refills ? { limitRefills: { api_requests: 'calendar_month' as const } } : {})
});
const plans = [
  plan('monthly', { api_requests: 10 }, true), plan('monthly twenty', { api_requests: 20 }, true),
  plan('running', { api_requests: 10 }), plan('unlimited', { api_requests: -1 }, true), plan('other', { storage: 5 }),
  plan('accents monthly', { api_requests: 20, 'ápi_requests': 10 }, true), plan('accents running', { api_requests: 20, 'ápi_requests': 10 })
];

type Hook = (model: string) => void | Promise<unknown>;

/** `hooks.read` runs before each read of a model and `hooks.afterRead` after it. */
async function setup({ planKey = 'monthly' as string | null, start = '2026-11-15T12:00:00.000Z', database = memoryAdapter() as Adapter } = {}) {
  let clock = Date.parse(start);
  const hooks: { read?: Hook; afterRead?: Hook; update?: (data: Record<string, any>) => void } = {};
  const reading = <P extends { model: string }, R>(read: (params: P) => Promise<R>) => async (params: P) => {
    await hooks.read?.(params.model);
    const result = await read(params);
    await hooks.afterRead?.(params.model);
    return result;
  };
  const db = {
    ...database,
    findOne: reading(database.findOne.bind(database)),
    findMany: reading(database.findMany.bind(database)),
    async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
      const affected = await database.updateMany(params);
      hooks.update?.(params.data);
      return affected;
    }
  } as Adapter;
  const server = (lag = 0, on = db) => createBillFn({ db: on, catalog: { plans }, now: () => new Date(clock - lag) });
  const billfn = server();
  if (planKey) {
    await billfn.services.grants.create({
      billingAccountId, subject, planKey, kind: 'comp', expiresAt: '2027-06-01T00:00:00.000Z',
      operator: { id: 'test-operator', type: 'service' }
    });
  }
  let keys = 0;
  const reserve = (amount = 1, name = resource, on = billfn) =>
    on.reserveUsage({ subject, resource: name, amount, idempotencyKey: `test-key-${keys += 1}`, ttlSeconds: 600 });
  return {
    billfn, server, hooks, database, reserve, unhooked: server(0, database),
    to: (iso: string) => { clock = Date.parse(iso); },
    record: (amount: number, name = resource) => billfn.recordUsage({ subject, resource: name, amount }),
    quota: (name = resource, on = billfn) => on.getUsageQuota({ subject, resource: name }),
    /** Reads the quota, then checks that a reservation of one unit is decided the same way. */
    async agreed(name = resource, on = billfn) {
      const quota = await on.getUsageQuota({ subject, resource: name });
      const fits = quota !== null && (quota.limit < 0 || quota.used + quota.reserved < quota.limit);
      await expect(reserve(1, name, on)).resolves.toMatchObject({ granted: fits });
      return quota;
    },
    /** Changes the account's plan and leaves every meter alone. */
    switchPlan: (key: string) => database.updateMany({ model: 'entitlementGrants', namespace, where: [], data: { planKey: key } }),
    rows: (model: string) => database.findMany<Record<string, unknown>>({ model, where: [], namespace })
  };
}

/** A database that compares resources without case, accents or trailing spaces. */
function looseNames(): Adapter {
  const base = memoryAdapter() as Adapter;
  const loose = <P extends { where?: Array<{ field: string; value?: unknown }> }>(params: P): P => ({
    ...params,
    where: params.where?.map((clause) => clause.field === 'resource'
      ? { ...clause, value: String(clause.value).normalize('NFD').replace(/\p{M}/gu, '').trimEnd().toLowerCase() } : clause)
  });
  return {
    ...base,
    findOne: (params: Parameters<Adapter['findOne']>[0]) => base.findOne(loose(params)),
    findMany: (params: Parameters<Adapter['findMany']>[0]) => base.findMany(loose(params)),
    updateMany: (params: Parameters<Adapter['updateMany']>[0]) => base.updateMany(loose(params))
  } as Adapter;
}

describe('getUsageQuota', () => {
  it('answers limit, use, holds and the month of a limit that refills', async () => {
    const env = await setup();
    await env.record(1);
    const { reservationId } = await env.reserve(3);
    await env.billfn.commitUsage(reservationId);
    await env.reserve(3);
    await expect(env.agreed()).resolves.toEqual({
      billingAccountId, resource, limit: 10, used: 4, reserved: 3,
      refill: 'calendar_month', period: { start: NOVEMBER, end: DECEMBER }
    });
  });

  it('shows the next month from its first moment without a write', async () => {
    const env = await setup();
    await env.record(10);
    env.to(LAST_OF_NOVEMBER);
    await expect(env.agreed()).resolves.toMatchObject({ used: 10, period: { start: NOVEMBER, end: DECEMBER } });
    env.to(DECEMBER);
    const before = await env.rows('usageMeters');
    await expect(env.quota()).resolves.toMatchObject({ used: 0, reserved: 0, period: { start: DECEMBER, end: JANUARY } });
    await expect(env.rows('usageMeters')).resolves.toEqual(before);
    await env.agreed();
  });

  it('answers a running total without a period for a limit that never refills', async () => {
    const env = await setup({ planKey: 'running' });
    await env.record(4);
    env.to(DECEMBER);
    await env.record(5);
    await expect(env.agreed()).resolves.toMatchObject({ limit: 10, used: 9, reserved: 0, refill: 'never', period: null });
    await expect(env.agreed()).resolves.toMatchObject({ used: 9, reserved: 1 });
  });

  it('keeps the negative number of an unlimited limit', async () => {
    const env = await setup({ planKey: 'unlimited' });
    await env.record(50);
    await expect(env.agreed()).resolves.toMatchObject({ limit: -1, used: 50, period: { start: NOVEMBER, end: DECEMBER } });
  });

  it('answers a limit whose meter does not exist yet', async () => {
    const env = await setup();
    await expect(env.quota()).resolves.toMatchObject({ limit: 10, used: 0, reserved: 0, period: { start: NOVEMBER, end: DECEMBER } });
    await expect(env.rows('usageMeters')).resolves.toHaveLength(0);
    await env.agreed();
  });

  it.each([
    ['no billing account', null, 0], ['an inactive entitlement', 'monthly', 1], ['a plan without the limit', 'other', 1]
  ])('answers null for %s and creates no account', async (reason, planKey, accounts) => {
    const env = await setup({ planKey });
    if (reason === 'an inactive entitlement') env.to('2027-06-02T00:00:00.000Z');
    await expect(env.quota()).resolves.toBeNull();
    await expect(env.rows('billingAccounts')).resolves.toHaveLength(accounts);
    await expect(env.agreed()).resolves.toBeNull();
  });

  it.each([null, 'monthly'])('refuses a resource that no plan lists (plan: %s)', async (planKey) => {
    const env = await setup({ planKey });
    const refusal = { status: 400, code: 'BILLFN_VALIDATION_ERROR' };
    for (const ask of [env.quota, (name: string) => env.reserve(1, name)]) {
      for (const name of ['test_unknown', 'API_REQUESTS', 'api_requests ']) {
        await expect(ask(name)).rejects.toMatchObject(refusal);
      }
    }
  });

  it.each(['billingAccounts', 'entitlementSnapshots', 'entitlementGrants', 'usageMeters', 'usageReservations'])(
    'throws when %s cannot be read', async (failing) => {
      const env = await setup();
      await env.record(1);
      env.hooks.read = (model) => {
        if (model === failing) throw new Error('test store failure');
      };
      await expect(env.quota()).rejects.toThrow('test store failure');
    }
  );

  it('answers the same for a comp and a paid plan', async () => {
    const env = await setup();
    await env.record(4);
    const comp = await env.quota();
    await env.database.deleteMany({ model: 'entitlementGrants', where: [], namespace });
    await expect(env.quota()).resolves.toBeNull();
    await env.database.create({
      model: 'entitlementSnapshots', namespace,
      data: {
        id: 'test-paid-snapshot', billingAccountId, planKey: 'monthly', status: 'active', features: {},
        limits: { api_requests: 10 }, effectiveAt: NOVEMBER, updatedAt: NOVEMBER
      }
    });
    expect(comp).toMatchObject({ limit: 10, used: 4 });
    await expect(env.agreed()).resolves.toEqual(comp);
  });

  it('leaves out an expired hold and keeps an open one across the month', async () => {
    const env = await setup({ start: '2026-11-30T23:55:00.000Z' });
    await env.reserve(6);
    env.to(DECEMBER);
    await expect(env.quota()).resolves.toMatchObject({ used: 0, reserved: 6, period: { start: DECEMBER, end: JANUARY } });
    env.to('2026-12-01T00:05:00.000Z');
    await expect(env.agreed()).resolves.toMatchObject({ used: 0, reserved: 0 });
  });

  it('answers the month the meter already has to a server whose clock is behind', async () => {
    const env = await setup({ start: '2026-12-01T00:00:02.000Z' });
    await env.record(9);
    const behind = env.server(5000);
    await expect(env.agreed(resource, behind)).resolves.toMatchObject({ used: 9, period: { start: DECEMBER, end: JANUARY } });
    await expect(env.agreed(resource, behind)).resolves.toMatchObject({ used: 9, reserved: 1 });
  });

  it('follows a rule that is added and removed', async () => {
    const env = await setup({ planKey: 'running' });
    await env.record(10);
    await env.switchPlan('monthly');
    await expect(env.agreed()).resolves.toMatchObject({ used: 0, period: { start: NOVEMBER, end: DECEMBER } });
    await env.record(9);
    await env.switchPlan('running');
    env.to(DECEMBER);
    await expect(env.agreed()).resolves.toMatchObject({ used: 9, reserved: 0, refill: 'never', period: null });
  });

  it('completes an interrupted reservation before it answers', async () => {
    const env = await setup();
    env.hooks.update = ({ pendingUsage }) => {
      if (pendingUsage?.kind === 'admit') throw new Error('test process stopped');
    };
    await env.record(4);
    await expect(env.reserve(3)).rejects.toThrow('test process stopped');
    env.hooks.update = undefined;
    await expect(env.agreed()).resolves.toMatchObject({ used: 4, reserved: 3 });
  });

  it.each([['other case', 'API_Requests'], ['a trailing space', 'api_requests ']])(
    'finds the limit by the stored name when the database treats %s as equal', async (_name, requested) => {
      const env = await setup({ database: looseNames() });
      await env.record(9);
      await expect(env.agreed(requested)).resolves.toMatchObject({ resource: requested, limit: 10, used: 9, refill: 'calendar_month' });
      await expect(env.agreed(requested)).resolves.toMatchObject({ used: 9, reserved: 1 });
    }
  );

  it('takes the limit of the requested name and the rule of the stored one, as a reservation does', async () => {
    const env = await setup({ planKey: 'accents monthly', database: looseNames() });
    await env.record(9);
    const month = { refill: 'calendar_month', period: { start: NOVEMBER, end: DECEMBER } };
    await expect(env.agreed('ápi_requests')).resolves.toMatchObject({ resource: 'ápi_requests', limit: 10, used: 9, reserved: 0, ...month });
    await expect(env.agreed('ápi_requests')).resolves.toMatchObject({ limit: 10, used: 9, reserved: 1, ...month });
    await expect(env.agreed()).resolves.toMatchObject({ resource, limit: 20, used: 9, reserved: 1, ...month });
  });

  it('does not mix two rules when the plan stops refilling the stored name', async () => {
    const env = await setup({ planKey: 'accents monthly', database: looseNames() });
    await env.record(9);
    env.to(DECEMBER);
    let reads = 0;
    env.hooks.afterRead = async (model) => {
      if (model === 'usageMeters' && (reads += 1) === 2) {
        await env.unhooked.recordUsage({ subject, resource, amount: 1 });
        await env.switchPlan('accents running');
      }
    };
    await expect(env.quota('ápi_requests')).resolves.toMatchObject({ limit: 10, used: 1, refill: 'never', period: null });
  });

  // The meter is read twice for one answer: before and after its holds are checked.
  it.each([1, 2])('does not mix two plans when the plan and the meter change after meter read %i', async (last) => {
    const env = await setup();
    await env.record(9);
    let reads = 0;
    env.hooks.afterRead = async (model) => {
      if (model === 'usageMeters' && (reads += 1) === last) {
        await env.switchPlan('monthly twenty');
        await env.unhooked.recordUsage({ subject, resource, amount: 6 });
      }
    };
    await expect(env.quota()).resolves.toMatchObject({ limit: 20, used: 15 });
    await env.agreed();
  });

  it.each(['usageMeters', 'usageReservations', 'entitlementGrants'])(
    'answers one month when the old one ends after a read of %s', async (last) => {
      const env = await setup({ start: LAST_OF_NOVEMBER });
      await env.record(10);
      let metered = false;
      env.hooks.afterRead = (model) => {
        metered ||= model === 'usageMeters';
        if (metered && model === last) env.to(DECEMBER);
      };
      await expect(env.agreed()).resolves.toMatchObject({ used: 0, period: { start: DECEMBER, end: JANUARY } });
    }
  );

  it('answers at the first attempt while the meter is busy', async () => {
    const env = await setup({ planKey: 'unlimited' });
    await env.record(1);
    const countGrantReads = async (busy: boolean) => {
      let reads = 0;
      env.hooks.afterRead = async (model) => {
        if (model === 'entitlementGrants') reads += 1;
        if (busy && model === 'usageMeters') await env.unhooked.recordUsage({ subject, resource, amount: 1 });
      };
      await expect(env.quota()).resolves.toMatchObject({ limit: -1 });
      return reads;
    };
    const quiet = await countGrantReads(false);
    expect(quiet).toBeGreaterThan(0);
    await expect(countGrantReads(true)).resolves.toBe(quiet);
  });

  it('throws when the plan changes at every attempt', async () => {
    const env = await setup();
    let changes = 0;
    env.hooks.afterRead = async (model) => {
      if (model === 'entitlementGrants') await env.switchPlan((changes += 1) % 2 ? 'monthly twenty' : 'monthly');
    };
    await expect(env.quota()).rejects.toMatchObject({ status: 409, code: 'BILLFN_CONFLICT' });
  });
});
