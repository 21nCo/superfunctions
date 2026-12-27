import type { Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it } from 'vitest';
import { createBillFn, type BillFnCatalog, type BillFnPlanDefinition } from '../index.js';

const NOVEMBER = '2026-11-01T00:00:00.000Z';
const DECEMBER = '2026-12-01T00:00:00.000Z';
const LAST_OF_NOVEMBER = '2026-11-30T23:59:59.999Z';
const subject = { principalId: 'test-period-user' };
const billingAccountId = `ba_user_${subject.principalId}`;
const namespace = 'billfn';
const operator = { id: 'test-operator', type: 'service' as const };

const plan = (planKey: string, limit: number, refills = true): BillFnPlanDefinition => ({
  productKey: 'test-product', planKey, displayName: planKey, features: {}, prices: [],
  limits: { api_requests: limit, storage: 100 },
  ...(refills ? { limitRefills: { api_requests: 'calendar_month' as const } } : {})
});
const plans = [plan('ten', 10), plan('twenty', 20), plan('running', 10, false)];

async function setup({ db = memoryAdapter() as Adapter, planKey = 'ten', start = '2026-11-15T12:00:00.000Z' } = {}) {
  let clock = Date.parse(start);
  const server = ({ catalog = { plans }, lag = 0, adapter = db }: { catalog?: BillFnCatalog; lag?: number; adapter?: Adapter } = {}) => {
    const billfn = createBillFn({ db: adapter, catalog, now: () => new Date(clock - lag) });
    const on = (resource: string) => ({ subject, resource });
    return {
      billfn,
      reserve: (idempotencyKey: string, amount = 1, ttlSeconds?: number) =>
        billfn.reserveUsage({ ...on('api_requests'), amount, idempotencyKey, ttlSeconds }),
      record: (amount: number, idempotencyKey?: string, resource = 'api_requests') =>
        billfn.recordUsage({ ...on(resource), amount, idempotencyKey }),
      legacy: (bytes: number) => billfn.quotaProvider.recordUsage({ ...subject, resource: 'api_requests', bytes }),
      async shown() {
        const usage = await billfn.getUsage(subject, 'api_requests');
        const listed = await billfn.getUsage(subject);
        const quota = await billfn.quotaProvider.getUsage(subject.principalId, undefined, 'api_requests');
        const check = await billfn.quotaProvider.checkQuota({ ...subject, resource: 'api_requests', requestedBytes: 0 });
        if (!usage.ok || !listed.ok) throw new Error('expected success');
        const item = listed.data.usage.find(({ resource }) => resource === 'api_requests');
        expect([item?.current, quota.current, check.current]).toEqual(Array(3).fill(usage.data.usage[0]?.current ?? 0));
        return quota.current;
      }
    };
  };
  const grant = (key: string) => server().billfn.services.grants.create({
    billingAccountId, subject, planKey: key, kind: 'comp', expiresAt: '2027-06-01T00:00:00.000Z', operator
  });
  const first = await grant(planKey);
  if (!first.ok) throw new Error('expected success');
  return {
    ...server(), server, db,
    to: (iso: string) => { clock = Date.parse(iso); },
    async changePlan(key: string) {
      await server().billfn.services.grants.revoke({ billingAccountId, grantId: first.data.grant.id, operator });
      await grant(key);
    },
    meter: (resource = 'api_requests') => db.findOne<Record<string, unknown>>({
      model: 'usageMeters', where: [{ field: 'resource', operator: 'eq', value: resource }], namespace
    }),
    ledger: () => db.findMany<{ amount: number; createdAt: string }>({ model: 'usageLedger', where: [], namespace })
  };
}

const withoutTransactions = (db: Adapter): Adapter =>
  ({ ...db, capabilities: { ...db.capabilities, transactions: { ...db.capabilities.transactions, supported: false } } });

/** Runs hooks around the calls for a model. */
function hookCalls(base: Adapter, hooks: {
  beforeFindMany?: (model: string, params: Parameters<Adapter['findMany']>[0]) => void | Promise<void>;
  beforeCreate?: (model: string) => void | Promise<void>;
  beforeUpdate?: (model: string) => void | Promise<void>;
  afterUpdate?: (model: string, data: Record<string, any>) => void | Promise<void>;
}): Adapter {
  return {
    ...base,
    async findMany<T>(params: Parameters<Adapter['findMany']>[0]): Promise<T[]> {
      await hooks.beforeFindMany?.(params.model, params);
      return base.findMany<T>(params);
    },
    async create<T>(params: Parameters<Adapter['create']>[0]): Promise<T> {
      await hooks.beforeCreate?.(params.model);
      return base.create<T>(params);
    },
    async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
      await hooks.beforeUpdate?.(params.model);
      const affected = await base.updateMany(params);
      await hooks.afterUpdate?.(params.model, params.data);
      return affected;
    }
  };
}

describe('limits that refill each calendar month', () => {
  it('refuses until the last millisecond of a month and has room from the first of the next', async () => {
    const env = await setup();
    await env.record(10);
    env.to(LAST_OF_NOVEMBER);
    await expect(env.reserve('test-november')).resolves.toMatchObject({ granted: false });
    env.to(DECEMBER);
    const before = await env.meter();
    await expect(env.shown()).resolves.toBe(0);
    await expect(env.meter()).resolves.toEqual(before);
    const { granted, reservationId } = await env.reserve('test-december', 10);
    expect(granted).toBe(true);
    await env.billfn.commitUsage(reservationId);
    env.to('2026-12-31T23:59:59.999Z');
    await expect(env.reserve('test-december-late')).resolves.toMatchObject({ granted: false });
    env.to('2027-01-01T00:00:00.000Z');
    await expect(env.reserve('test-january')).resolves.toMatchObject({ granted: true });
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 1, periodStart: '2027-01-01T00:00:00.000Z' });
  });

  it('admits one of two concurrent reservations of six as the first use of a month', async () => {
    const env = await setup();
    await env.record(10);
    env.to(DECEMBER);
    const outcomes = await Promise.all([env.reserve('test-one', 6), env.server().reserve('test-two', 6)]);
    expect(outcomes.filter(({ granted }) => granted)).toHaveLength(1);
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 6, periodStart: DECEMBER });
  });

  it.each([true, false])('counts two concurrent legacy writes of the old total (transactions: %s)', async (transactions) => {
    const base = memoryAdapter() as Adapter;
    let waiting: (() => void)[] | undefined;
    const env = await setup({
      db: transactions ? base : hookCalls(withoutTransactions(base), {
        // Both writers have read the old total before either one writes.
        async beforeUpdate(model) {
          if (model !== 'usageMeters' || !waiting) return;
          await new Promise<void>((resolve) => {
            waiting!.push(resolve);
            if (waiting!.length === 2) {
              waiting!.forEach((go) => go());
              waiting = undefined;
            }
          });
        }
      })
    });
    await env.legacy(5);
    env.to(DECEMBER);
    waiting = transactions ? undefined : [];
    await Promise.all([env.legacy(5), env.server().legacy(5)]);
    await expect(env.meter()).resolves.toMatchObject({ current: 10, periodStart: DECEMBER });
    await expect(env.ledger()).resolves.toHaveLength(3);
    await env.legacy(-3);
    await expect(env.shown()).resolves.toBe(7);
  });

  it('reads the rule before the legacy transaction, which can hold the only connection', async () => {
    const base = memoryAdapter() as Adapter;
    let open = false;
    const env = await setup({ db: {
      ...base,
      async findOne<T>(params: Parameters<Adapter['findOne']>[0]): Promise<T | null> {
        if (open) throw new Error('test connection in use');
        return base.findOne<T>(params);
      },
      transaction: ((run: Parameters<Adapter['transaction']>[0]) => base.transaction(async (tx) => {
        open = true;
        try { return await run(tx); } finally { open = false; }
      })) as Adapter['transaction']
    } });
    await env.legacy(10);
    env.to(DECEMBER);
    await env.legacy(4);
    await expect(env.shown()).resolves.toBe(4);
  });

  it.each([
    ['the same month', LAST_OF_NOVEMBER, { current: 5, periodStart: NOVEMBER }],
    ['a month that another writer refilled', DECEMBER, { current: 3, periodStart: DECEMBER }]
  ])('takes back a legacy write without a ledger entry in %s', async (_name, failsAt, expected) => {
    let failing: (() => Promise<void>) | undefined;
    const base = withoutTransactions(memoryAdapter() as Adapter);
    const env = await setup({ db: base });
    const writer = env.server({ adapter: hookCalls(base, {
      async beforeCreate(model) {
        if (model === 'usageLedger') await failing?.();
      }
    }) });
    await env.record(2);
    failing = async () => {
      env.to(failsAt);
      await env.record(3);
      throw new Error('test ledger unavailable');
    };
    await expect(writer.legacy(5)).rejects.toThrow('test ledger unavailable');
    await expect(env.meter()).resolves.toMatchObject(expected);
  });

  it('keeps the room of an open hold in the next month and counts its commit there once', async () => {
    const env = await setup({ start: '2026-11-30T23:55:00.000Z' });
    await env.record(4);
    const [held, released, expired] = [await env.reserve('test-held', 3), await env.reserve('test-released', 2), await env.reserve('test-expired', 1, 600)];
    env.to('2026-12-01T00:01:00.000Z');
    await expect(env.reserve('test-too-much', 5)).resolves.toMatchObject({ granted: false });
    await env.billfn.releaseUsage(released.reservationId);
    await env.billfn.commitUsage(held.reservationId);
    await env.server().billfn.commitUsage(held.reservationId);
    await expect(env.meter()).resolves.toMatchObject({ current: 3, reserved: 1, periodStart: DECEMBER });
    env.to('2026-12-01T00:06:00.000Z');
    await env.billfn.services.events.dispatch();
    await expect(env.billfn.commitUsage(expired.reservationId)).rejects.toMatchObject({ status: 409 });
    await expect(env.meter()).resolves.toMatchObject({ current: 3, reserved: 0, periodStart: DECEMBER });
    expect((await env.ledger()).map(({ amount, createdAt }) => [amount, createdAt])).toEqual([
      [4, '2026-11-30T23:55:00.000Z'], [3, '2026-12-01T00:01:00.000Z']
    ]);
  });

  it.each(['release', 'expiry'])('leaves the count alone when %s is the first write of a month', async (end) => {
    const env = await setup({ start: '2026-11-30T23:55:00.000Z' });
    await env.record(4);
    const { reservationId } = await env.reserve('test-hold', 3, 600);
    env.to('2026-12-01T00:05:00.000Z');
    await (end === 'release' ? env.billfn.releaseUsage(reservationId) : env.billfn.services.events.dispatch());
    await expect(env.meter()).resolves.toMatchObject({ current: 4, reserved: 0, periodStart: NOVEMBER });
    await expect(env.shown()).resolves.toBe(0);
  });

  it('decides an admission in the new month when the old one ends before the second limit check', async () => {
    let fenced: (() => void) | undefined;
    const env = await setup({ db: hookCalls(memoryAdapter() as Adapter, {
      afterUpdate(model, data) {
        if (model === 'usageMeters' && data.pendingUsage?.kind === 'admit') fenced?.();
      }
    }) });
    await env.record(4);
    env.to(LAST_OF_NOVEMBER);
    fenced = () => env.to(DECEMBER);
    await expect(env.reserve('test-midnight', 6)).resolves.toMatchObject({ granted: true });
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 6, periodStart: DECEMBER });
    await expect(env.reserve('test-new-room', 4)).resolves.toMatchObject({ granted: true });
  });

  it('decides an admission by the plan that applies behind the marker, without losing the count', async () => {
    let fenced: (() => Promise<void>) | undefined;
    const env = await setup({ db: hookCalls(memoryAdapter() as Adapter, {
      async afterUpdate(model, data) {
        if (model === 'usageMeters' && data.pendingUsage?.kind === 'admit') await fenced?.();
      }
    }) });
    await env.record(8);
    env.to(DECEMBER);
    fenced = () => env.changePlan('running');
    await expect(env.reserve('test-plan-change', 3)).resolves.toMatchObject({ granted: false });
    await expect(env.meter()).resolves.toMatchObject({ current: 8, periodStart: NOVEMBER });
  });

  it('counts a commit in the new month when the old one ends while its holds are read', async () => {
    let reading: (() => void) | undefined;
    const env = await setup({ start: LAST_OF_NOVEMBER, db: hookCalls(memoryAdapter() as Adapter, {
      beforeFindMany(model) {
        if (model === 'usageReservations') reading?.();
      }
    }) });
    await env.record(4);
    const { reservationId } = await env.reserve('test-commit-midnight', 3);
    reading = () => env.to(DECEMBER);
    await env.billfn.commitUsage(reservationId);
    await expect(env.meter()).resolves.toMatchObject({ current: 3, reserved: 0, periodStart: DECEMBER });
    expect((await env.ledger()).at(-1)).toMatchObject({ amount: 3, createdAt: DECEMBER });
  });

  it('refuses a commit whose hold expires in the new month while its holds are read', async () => {
    let reading: (() => void) | undefined;
    const env = await setup({ start: LAST_OF_NOVEMBER, db: hookCalls(memoryAdapter() as Adapter, {
      beforeFindMany(model) {
        if (model === 'usageReservations') reading?.();
      }
    }) });
    const { reservationId } = await env.reserve('test-commit-expired', 3, 1);
    reading = () => env.to('2026-12-01T00:00:01.000Z');
    await expect(env.billfn.commitUsage(reservationId)).rejects.toMatchObject({ status: 409 });
    await expect(env.ledger()).resolves.toHaveLength(0);
  });

  it.each([
    ['expired holds are looked up', 'lte', 'ten', 10],
    ['open holds are summed behind the marker', 'gt', 'twenty', 8]
  ])('admits in the new month when the old one ends while %s', async (_name, operator, planKey, used) => {
    let armed = false;
    let fenced: (() => Promise<void>) | undefined;
    const env = await setup({ planKey, start: LAST_OF_NOVEMBER, db: hookCalls(memoryAdapter() as Adapter, {
      beforeFindMany(model, { where }) {
        if (armed && model === 'usageReservations' && where?.some((clause) => clause.field === 'expiresAt' && clause.operator === operator)) {
          armed = false;
          env.to(DECEMBER);
        }
      },
      async afterUpdate(model, data) {
        if (model === 'usageMeters' && data.pendingUsage?.kind === 'admit') await fenced?.();
      }
    }) });
    await env.record(used);
    armed = true;
    // The smaller limit has no room for the request in November.
    fenced = planKey === 'twenty' ? () => env.changePlan('ten') : undefined;
    await expect(env.reserve('test-query-midnight', 3)).resolves.toMatchObject({ granted: true });
    expect(armed).toBe(false);
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 3, periodStart: DECEMBER });
  });

  it.each([
    ['expired holds are looked up', 'lte', 'ten'],
    ['open holds are summed behind the marker', 'gt', 'twenty']
  ])('frees a hold that expires with the month while %s', async (_name, operator, planKey) => {
    let armed = false;
    let fenced: (() => Promise<void>) | undefined;
    const env = await setup({ planKey, start: '2026-11-30T23:59:00.000Z', db: hookCalls(memoryAdapter() as Adapter, {
      beforeFindMany(model, { where }) {
        if (armed && model === 'usageReservations' && where?.some((clause) => clause.field === 'expiresAt' && clause.operator === operator)) {
          armed = false;
          env.to(DECEMBER);
        }
      },
      async afterUpdate(model, data) {
        if (model === 'usageMeters' && data.pendingUsage?.kind === 'admit') await fenced?.();
      }
    }) });
    await env.record(4);
    await env.reserve('test-expiring-hold', 6, 60);
    env.to(LAST_OF_NOVEMBER);
    armed = true;
    fenced = planKey === 'twenty' ? () => env.changePlan('ten') : undefined;
    await expect(env.reserve('test-expiry-midnight', 5)).resolves.toMatchObject({ granted: true });
    expect(armed).toBe(false);
    await env.billfn.services.events.dispatch();
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 5, periodStart: DECEMBER });
  });

  it('grants no hold above the storage range when the plan stops refilling behind the marker', async () => {
    const catalog = { plans: [...plans, plan('huge', 2 ** 32, false)] };
    let fenced: (() => Promise<void>) | undefined;
    const env = await setup({ db: hookCalls(memoryAdapter() as Adapter, {
      async afterUpdate(model, data) {
        if (model === 'usageMeters' && data.pendingUsage?.kind === 'admit') await fenced?.();
      }
    }) });
    await env.record(2 ** 31 - 1);
    env.to(DECEMBER);
    fenced = async () => {
      await env.db.updateMany({ model: 'entitlementGrants', namespace, where: [], data: { planKey: 'huge' } });
    };
    await expect(env.server({ catalog }).reserve('test-storage-range')).resolves.toMatchObject({ granted: false });
  });

  it('follows the stored spelling when a meter appears before the legacy transaction', async () => {
    const base = memoryAdapter() as Adapter;
    // Compares resources without case, as some databases do.
    const ignoringCase = (find: Adapter['findOne']): Adapter['findOne'] => async <T>(params: Parameters<Adapter['findOne']>[0]) =>
      await find<T>(params) ?? await find<T>({ ...params, where: params.where.map((clause) =>
        clause.field === 'resource' ? { ...clause, value: String(clause.value).toLowerCase() } : clause) });
    let armed = false;
    const env = await setup({ db: {
      ...base,
      findOne: ignoringCase(base.findOne.bind(base)),
      transaction: (async (run: Parameters<Adapter['transaction']>[0]) => {
        if (armed) {
          armed = false;
          await base.create({ model: 'usageMeters', namespace, data: {
            id: 'test-other-spelling', billingAccountId, resource: 'storage', current: 7, updatedAt: NOVEMBER
          } });
        }
        return base.transaction((tx) => run({ ...tx, findOne: ignoringCase(tx.findOne.bind(tx)) }));
      }) as Adapter['transaction']
    } });
    const catalog = { plans: [{ ...plan('ten', 10), limits: { storage: 100, STORAGE: 10 }, limitRefills: { STORAGE: 'calendar_month' as const } }] };
    const writer = env.server({ catalog }).billfn.quotaProvider;
    armed = true;
    await writer.recordUsage({ ...subject, resource: 'STORAGE', bytes: 3 });
    expect(armed).toBe(false);
    await expect(env.meter('storage')).resolves.toMatchObject({ current: 10 });
    expect((await env.meter('storage'))?.periodStart ?? null).toBeNull();
  });

  it.each([
    ['usageLedger', 'reader'], ['usageLedger', 'writer'], ['usageReservations', 'reader'], ['usageReservations', 'writer']
  ])('completes a refill once when the process stops before its %s row (next: %s)', async (stopped, next) => {
    const env = await setup();
    await env.record(10);
    env.to(DECEMBER);
    const stopping = env.server({ adapter: hookCalls(env.db, {
      beforeCreate(model) {
        if (model === stopped) throw new Error('test process stopped');
      }
    }) });
    const use = (server: Pick<typeof env, 'record' | 'reserve'>) =>
      stopped === 'usageLedger' ? server.record(3, 'test-use') : server.reserve('test-use', 3);
    await expect(use(stopping)).rejects.toThrow('test process stopped');
    if (next === 'reader') await env.shown();
    await use(env);
    await use(env.server());
    await expect(env.meter()).resolves.toMatchObject({
      ...(stopped === 'usageLedger' ? { current: 3, reserved: 0 } : { current: 0, reserved: 3 }), periodStart: DECEMBER
    });
  });

  it('counts a server whose clock is behind in the month the meter already has', async () => {
    const env = await setup();
    await env.record(10);
    env.to('2026-12-01T00:00:02.000Z');
    await env.record(3);
    const behind = env.server({ lag: 5000 });
    await behind.record(2);
    await behind.legacy(1);
    const { granted, reservationId } = await behind.reserve('test-behind', 4);
    expect(granted).toBe(true);
    await behind.billfn.commitUsage(reservationId);
    await expect(behind.shown()).resolves.toBe(10);
    await expect(env.reserve('test-full')).resolves.toMatchObject({ granted: false });
    await expect(env.meter()).resolves.toMatchObject({ current: 10, periodStart: DECEMBER });
  });

  it('applies a changed limit to the count of the month', async () => {
    const env = await setup();
    await env.record(8);
    const cut = env.server({ catalog: { plans: [plan('ten', 5)] } });
    await expect(cut.reserve('test-cut')).resolves.toMatchObject({ granted: false });
    const raised = env.server({ catalog: { plans: [plan('ten', 12)] } });
    await expect(raised.reserve('test-raised', 4)).resolves.toMatchObject({ granted: true });
    env.to('2026-12-10T00:00:00.000Z');
    await expect(cut.reserve('test-cut-december', 5)).resolves.toMatchObject({ granted: true });
  });

  it('keeps the count through a plan change and starts from zero only when a limit starts to refill', async () => {
    const env = await setup();
    await env.record(10);
    await env.changePlan('twenty');
    await expect(env.shown()).resolves.toBe(10);
    await expect(env.reserve('test-over', 11)).resolves.toMatchObject({ granted: false });
    const stopped = env.server({ catalog: { plans: [plan('twenty', 20, false)] } });
    env.to(DECEMBER);
    await expect(stopped.shown()).resolves.toBe(10);
    await stopped.record(2);
    await expect(env.meter()).resolves.toMatchObject({ current: 12, periodStart: NOVEMBER });
    await expect(env.shown()).resolves.toBe(0);
    await env.record(1);
    await expect(env.meter()).resolves.toMatchObject({ current: 1, periodStart: DECEMBER });
  });

  it('counts a repeated key once also in a later month', async () => {
    const env = await setup();
    await env.record(4, 'test-same-key');
    const held = await env.reserve('test-same-hold', 2);
    await env.billfn.commitUsage(held.reservationId);
    env.to(DECEMBER);
    await env.record(4, 'test-same-key');
    await env.billfn.commitUsage(held.reservationId);
    await expect(env.reserve('test-same-hold', 2)).resolves.toEqual({ ...held, granted: false });
    await expect(env.shown()).resolves.toBe(0);
    await expect(env.ledger()).resolves.toHaveLength(2);
  });

  it.each([['ten', 0, 2], ['running', 9, 11]])('reads a version 9 meter of plan %s as %i', async (planKey, shown, total) => {
    const env = await setup({ planKey });
    await env.db.create({ model: 'usageMeters', namespace, data: {
      id: 'test-v9-meter', billingAccountId, resource: 'api_requests', current: 9, updatedAt: NOVEMBER
    } });
    await expect(env.shown()).resolves.toBe(shown);
    await env.record(2);
    await expect(env.shown()).resolves.toBe(total);
  });

  it.each([
    ['an unknown rule', { api_requests: 'test-weekly' }],
    ['a rule without a limit', { test_missing: 'calendar_month' }]
  ])('refuses %s', (_name, limitRefills) => {
    const catalog = { plans: [{ ...plan('ten', 10), limitRefills }] } as unknown as BillFnCatalog;
    expect(() => createBillFn({ db: memoryAdapter(), catalog })).toThrow(expect.objectContaining({ code: 'BILLFN_VALIDATION_ERROR' }));
  });
});

describe('limits that never refill', () => {
  it('keeps one running total without a period', async () => {
    const env = await setup({ planKey: 'running' });
    await env.legacy(3);
    await env.record(4);
    env.to(DECEMBER);
    await env.legacy(1);
    const { reservationId } = await env.reserve('test-running', 2);
    await env.billfn.commitUsage(reservationId);
    await env.record(1, undefined, 'storage');
    await expect(env.shown()).resolves.toBe(10);
    await expect(env.reserve('test-running-full')).resolves.toMatchObject({ granted: false });
    for (const resource of ['api_requests', 'storage']) {
      expect((await env.meter(resource))?.periodStart ?? null).toBeNull();
    }
  });

  // The numbers are those of the version before limits could refill.
  it.each([
    [true, { record: 6, reserve: 16, commit: 8, release: 7, legacy: 6, check: 6, quotaUsage: 6, usage: 6, list: 5, entitlements: 4, overflow: 3 }],
    [false, { record: 6, reserve: 18, commit: 8, release: 7, legacy: 4, check: 7, quotaUsage: 7, usage: 7, list: 6, entitlements: 5, overflow: 3 }]
  ])('makes the same number of database queries as before (transactions: %s)', async (transactions, expected) => {
    let queries = 0;
    const count = <T extends object>(target: T): T => new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          queries += 1;
          if (key !== 'transaction') return value.apply(object, args);
          const [run, ...rest] = args as [(tx: object) => unknown, ...unknown[]];
          return value.call(object, (tx: object) => run(count(tx)), ...rest);
        };
      }
    });
    const db = transactions ? memoryAdapter() as Adapter : withoutTransactions(memoryAdapter() as Adapter);
    const env = await setup({ db, planKey: 'running' });
    const measure = async (adapter: Adapter) => {
      // No plan of this catalog refills `storage`, while another limit does.
      const { billfn } = env.server({ adapter: count(adapter), catalog: { plans: [...plans].reverse() } });
      const scope = { subject, resource: 'storage' };
      const made: Record<string, number> = {};
      const run = async <T>(name: string, call: () => Promise<T>) => {
        queries = 0;
        const result = await call();
        made[name] = queries;
        return result;
      };
      const quota = { ...subject, resource: 'storage' };
      await run('record', () => billfn.recordUsage({ ...scope, amount: 1 }));
      const held = await run('reserve', () => billfn.reserveUsage({ ...scope, amount: 1, idempotencyKey: 'test-count' }));
      await run('commit', () => billfn.commitUsage(held.reservationId));
      const freed = await billfn.reserveUsage({ ...scope, amount: 1, idempotencyKey: 'test-count-release' });
      await run('release', () => billfn.releaseUsage(freed.reservationId));
      await run('legacy', () => billfn.quotaProvider.recordUsage({ ...quota, bytes: 1 }));
      await run('check', () => billfn.quotaProvider.checkQuota({ ...quota, requestedBytes: 1 }));
      await run('quotaUsage', () => billfn.quotaProvider.getUsage(subject.principalId, undefined, 'storage'));
      await run('usage', () => billfn.getUsage(subject, 'storage'));
      await run('list', () => billfn.getUsage(subject));
      await run('entitlements', () => billfn.getEntitlements(subject));
      const full = await billfn.reserveUsage({ ...scope, amount: 1, idempotencyKey: 'test-count-full' });
      await billfn.quotaProvider.recordUsage({ ...quota, bytes: 2 ** 31 });
      await run('overflow', () => expect(billfn.commitUsage(full.reservationId)).rejects.toMatchObject({ status: 400 }));
      return made;
    };
    expect(await measure(db)).toEqual(expected);
  });
});
