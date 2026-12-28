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
const plans = [plan('ten', 10), plan('twenty', 20), plan('running', 10, false), plan('five', 5), plan('two', 2), plan('running five', 5, false)];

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
        const check = billfn.quotaProvider.checkQuota({ ...subject, resource: 'api_requests', requestedBytes: 0 });
        if (catalog.plans.some(({ limitRefills }) => limitRefills)) {
          await expect(check).rejects.toMatchObject({ code: 'BILLFN_VALIDATION_ERROR' });
        } else {
          await expect(check).resolves.toMatchObject({ current: quota.current });
        }
        if (!usage.ok || !listed.ok) throw new Error('expected success');
        const item = listed.data.usage.find(({ resource }) => resource === 'api_requests');
        expect([item?.current, quota.current]).toEqual(Array(2).fill(usage.data.usage[0]?.current ?? 0));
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

/** Changes the account's plan and leaves every meter alone. */
const switchPlan = (db: Adapter, planKey: string) =>
  db.updateMany({ model: 'entitlementGrants', namespace, where: [], data: { planKey } });

/** Runs hooks around the calls for a model. */
function hookCalls(base: Adapter, hooks: {
  beforeFindMany?: (model: string, params: Parameters<Adapter['findMany']>[0]) => void | Promise<void>;
  afterFindMany?: (model: string) => void | Promise<void>;
  beforeCreate?: (model: string) => void | Promise<void>;
  beforeUpdate?: (model: string, data: Record<string, any>) => void | Promise<void>;
  afterUpdate?: (model: string, data: Record<string, any>) => void | Promise<void>;
}): Adapter {
  return {
    ...base,
    async findMany<T>(params: Parameters<Adapter['findMany']>[0]): Promise<T[]> {
      await hooks.beforeFindMany?.(params.model, params);
      const rows = await base.findMany<T>(params);
      await hooks.afterFindMany?.(params.model);
      return rows;
    },
    async create<T>(params: Parameters<Adapter['create']>[0]): Promise<T> {
      await hooks.beforeCreate?.(params.model);
      return base.create<T>(params);
    },
    async updateMany(params: Parameters<Adapter['updateMany']>[0]) {
      await hooks.beforeUpdate?.(params.model, params.data);
      const affected = await base.updateMany(params);
      await hooks.afterUpdate?.(params.model, params.data);
      return affected;
    }
  };
}

/** The adapter of a process that stops between the two checks of a reservation. */
const stopsAfterAdmit = (base: Adapter) => hookCalls(base, {
  afterUpdate(model, data) {
    if (model === 'usageMeters' && data.pendingUsage?.kind === 'admit') throw new Error('test process stopped');
  }
});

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

  /** Runs `event` once while a reservation looks up holds, after `arm`. */
  async function setupHoldLookup(operator: string, planKey: string, event: (env: Awaited<ReturnType<typeof setup>>) => void | Promise<unknown>) {
    let armed = false;
    let fenced: (() => Promise<unknown>) | undefined;
    const env = await setup({ planKey, start: '2026-11-30T23:59:00.000Z', db: hookCalls(memoryAdapter() as Adapter, {
      async beforeFindMany(model, { where }) {
        if (armed && model === 'usageReservations' && where?.some((clause) => clause.field === 'expiresAt' && clause.operator === operator)) {
          armed = false;
          await event(env);
        }
      },
      async afterUpdate(model, data) {
        if (model === 'usageMeters' && data.pendingUsage?.kind === 'admit') await fenced?.();
      }
    }) });
    return {
      ...env,
      arm() {
        env.to(LAST_OF_NOVEMBER);
        armed = true;
        // The smaller limit has no room for the request in November.
        fenced = planKey === 'twenty' ? () => switchPlan(env.db, 'ten') : undefined;
      },
      fired: () => !armed
    };
  }

  it.each([
    ['expired holds are looked up', 'lte', 'ten', 10, 0],
    ['open holds are summed behind the marker', 'gt', 'twenty', 8, 0],
    ['expired holds are looked up and the plan starts refilling', 'lte', 'running', 10, 0],
    ['a hold that expires with it is looked up', 'lte', 'ten', 4, 6],
    ['a hold that expires with it is summed behind the marker', 'gt', 'twenty', 4, 6]
  ])('admits in the new month when the old one ends while %s', async (_name, operator, planKey, used, held) => {
    const env = await setupHoldLookup(operator, planKey, async ({ db, to }) => {
      if (planKey === 'running') await switchPlan(db, 'ten');
      to(DECEMBER);
    });
    await env.record(used);
    if (held) await env.reserve('test-expiring-hold', held, 60);
    env.arm();
    await expect(env.reserve('test-query-midnight', 5)).resolves.toMatchObject({ granted: true });
    expect(env.fired()).toBe(true);
    await env.billfn.services.events.dispatch();
    await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 5, periodStart: DECEMBER });
  });

  it('keeps the count when the plan stops refilling and the month then ends during the second check', async () => {
    const env = await setupHoldLookup('gt', 'twenty', async ({ db, to }) => {
      await switchPlan(db, 'running');
      to(DECEMBER);
    });
    await env.record(8);
    env.arm();
    await expect(env.reserve('test-stop-midnight', 3)).resolves.toMatchObject({ granted: false });
    expect(env.fired()).toBe(true);
    await expect(env.meter()).resolves.toMatchObject({ current: 8, reserved: 0, periodStart: NOVEMBER });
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
    await behind.record(1);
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
    await expect(env.reserve('test-same-hold', 2)).resolves.toEqual({ ...held, granted: false, state: 'committed', repeated: true });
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

  it('refuses two spellings of a resource only when it refills', () => {
    const create = (refills: boolean) => createBillFn({ db: memoryAdapter(), catalog: { plans: [
      plan('ten', 10, refills), { ...plan('running', 10, false), limits: { API_REQUESTS: 10 } }
    ] } });
    expect(() => create(true)).toThrow('limitRefills.api_requests of plan ten differs only in case from another limit');
    expect(() => create(false)).not.toThrow();
  });
});

// Every attempt to write a meter reads the row, then the limit and its rule, and
// writes only against that row. Six units are used in November. The writer adds
// three. When `other` is set, another server also records two.
describe('a change between the read and the write of one attempt', () => {
  type Outcome = [current: number, periodStart: string | null];
  type Reserved = [granted: boolean, ...Outcome];
  type Case = [
    name: string,
    change: { from: string; to?: string; at: string; monthEnds?: boolean; other?: boolean },
    outcome: { counts: Outcome; first: Reserved; second: Reserved }
  ];
  const LAST = LAST_OF_NOVEMBER;
  // Alone, a changed plan or limit leaves the row as it was. The write then
  // stands as if made when it read the rule.
  const either: Case[] = [
    ['the plan stops refilling', { from: 'ten', to: 'running', at: DECEMBER },
      { counts: [3, DECEMBER], first: [true, 6, NOVEMBER], second: [true, 0, DECEMBER] }],
    ['the plan stops refilling, other write', { from: 'ten', to: 'running', at: DECEMBER, other: true },
      { counts: [11, NOVEMBER], first: [false, 8, NOVEMBER], second: [true, 8, NOVEMBER] }],
    ['the plan starts refilling', { from: 'running', to: 'ten', at: DECEMBER },
      { counts: [9, null], first: [true, 0, DECEMBER], second: [true, 6, null] }],
    ['the plan starts refilling, other write', { from: 'running', to: 'ten', at: DECEMBER, other: true },
      { counts: [5, DECEMBER], first: [true, 2, DECEMBER], second: [true, 2, DECEMBER] }],
    ['the limit is cut', { from: 'ten', to: 'five', at: LAST },
      { counts: [9, NOVEMBER], first: [false, 6, NOVEMBER], second: [true, 6, NOVEMBER] }],
    ['the limit is cut, other write', { from: 'ten', to: 'five', at: LAST, other: true },
      { counts: [11, NOVEMBER], first: [false, 8, NOVEMBER], second: [false, 8, NOVEMBER] }],
    ['the plan stops refilling and the limit is cut', { from: 'ten', to: 'running five', at: DECEMBER },
      { counts: [3, DECEMBER], first: [false, 6, NOVEMBER], second: [true, 0, DECEMBER] }],
    ['the plan stops refilling and the limit is cut, other write', { from: 'ten', to: 'running five', at: DECEMBER, other: true },
      { counts: [11, NOVEMBER], first: [false, 8, NOVEMBER], second: [false, 8, NOVEMBER] }],
    ['the plan starts refilling and the limit is cut', { from: 'running', to: 'two', at: DECEMBER },
      { counts: [9, null], first: [false, 0, DECEMBER], second: [true, 6, null] }],
    ['the plan starts refilling and the limit is cut, other write', { from: 'running', to: 'two', at: DECEMBER, other: true },
      { counts: [5, DECEMBER], first: [false, 2, DECEMBER], second: [false, 2, DECEMBER] }]
  ];
  // After the rule is read, the end of the month starts the attempt over.
  const afterRead: Case[] = [
    ['the month ends', { from: 'ten', at: LAST, monthEnds: true },
      { counts: [3, DECEMBER], first: [true, 0, DECEMBER], second: [true, 0, DECEMBER] }],
    ['the month ends, other write', { from: 'ten', at: LAST, monthEnds: true, other: true },
      { counts: [5, DECEMBER], first: [true, 2, DECEMBER], second: [true, 2, DECEMBER] }],
    ['the month ends for a running total', { from: 'running', at: LAST, monthEnds: true },
      { counts: [9, null], first: [true, 6, null], second: [true, 6, null] }],
    ['the plan stops refilling and the month ends', { from: 'ten', to: 'running', at: LAST, monthEnds: true },
      { counts: [9, NOVEMBER], first: [true, 6, NOVEMBER], second: [true, 6, NOVEMBER] }],
    ['the plan starts refilling and the month ends', { from: 'running', to: 'ten', at: LAST, monthEnds: true },
      { counts: [3, DECEMBER], first: [true, 0, DECEMBER], second: [true, 0, DECEMBER] }],
    ['the limit is cut and the month ends', { from: 'ten', to: 'two', at: LAST, monthEnds: true },
      { counts: [3, DECEMBER], first: [false, 6, NOVEMBER], second: [false, 0, DECEMBER] }]
  ];
  // Right before the write, the month it was decided and dated in still counts.
  const beforeWrite: Case[] = [
    ['the month ends', { from: 'ten', at: LAST, monthEnds: true },
      { counts: [9, NOVEMBER], first: [true, 0, DECEMBER], second: [true, 6, NOVEMBER] }],
    ['the month ends, other write', { from: 'ten', at: LAST, monthEnds: true, other: true },
      { counts: [5, DECEMBER], first: [true, 2, DECEMBER], second: [true, 2, DECEMBER] }],
    ['the plan stops refilling and the month ends', { from: 'ten', to: 'running', at: LAST, monthEnds: true },
      { counts: [9, NOVEMBER], first: [true, 6, NOVEMBER], second: [true, 6, NOVEMBER] }],
    ['the plan starts refilling and the month ends', { from: 'running', to: 'ten', at: LAST, monthEnds: true },
      { counts: [9, null], first: [true, 0, DECEMBER], second: [true, 6, null] }],
    ['the limit is cut and the month ends', { from: 'ten', to: 'two', at: LAST, monthEnds: true },
      { counts: [9, NOVEMBER], first: [false, 0, DECEMBER], second: [true, 6, NOVEMBER] }]
  ];
  // The kind of the meter write that ends the attempt.
  const kinds = { 'reserve, first check': 'admit', 'reserve, second check': 'reserve', commit: 'finish', record: 'record' };
  const writers = Object.keys(kinds) as (keyof typeof kinds)[];

  describe.each([
    ...[...either, ...afterRead].map((values) => ['after its rule is read', ...values] as const),
    ...[...either, ...beforeWrite].map((values) => ['right before its write', ...values] as const)
  ])('%s: %s', (point, _name, change, outcome) => {
    it.each(writers)('%s', async (writer) => {
      const base = memoryAdapter() as Adapter;
      const env = await setup({ db: base, planKey: change.from, start: '2026-11-30T23:55:00.000Z' });
      await env.record(6);
      const hold = writer === 'commit' ? await env.reserve('test-hold', 3) : undefined;
      env.to(change.at);

      let armed = false;
      const happen = async () => {
        armed = false;
        if (change.to) await switchPlan(base, change.to);
        if (change.monthEnds) env.to(DECEMBER);
        if (change.other) await env.record(2);
      };
      const { billfn, record, reserve } = env.server({ adapter: hookCalls(base, {
        async afterFindMany(model) {
          // The last query of an entitlement read.
          if (armed && point === 'after its rule is read' && model === 'entitlementGrants') await happen();
        },
        async beforeUpdate(model, data) {
          if (armed && point === 'right before its write' && model === 'usageMeters' && data.pendingUsage?.kind === kinds[writer]) await happen();
        },
        afterUpdate(model, data) {
          if (writer === 'reserve, second check' && model === 'usageMeters' && data.pendingUsage?.kind === 'admit') armed = true;
        }
      }) });
      armed = writer !== 'reserve, second check';
      let granted: boolean | undefined;
      if (hold) await billfn.commitUsage(hold.reservationId);
      else if (writer === 'record') await record(3);
      else ({ granted } = await reserve('test-writer', 3));

      expect(armed).toBe(false);
      const meter = await env.meter();
      const actual = [meter?.current, meter?.periodStart ?? null];
      if (granted === undefined) {
        expect(actual).toEqual(outcome.counts);
      } else {
        expect([granted, ...actual]).toEqual(writer === 'reserve, first check' ? outcome.first : outcome.second);
      }
      expect(meter?.reserved).toBe(granted ? 3 : 0);
      const [entry] = (await env.ledger()).filter(({ amount }) => amount === 3);
      if (granted === undefined && !change.to) {
        // The entry is dated in the month that counts it.
        expect(entry?.createdAt.slice(0, 7)).toBe((meter?.periodStart as string | undefined)?.slice(0, 7) ?? '2026-12');
      }
    });
  });

  it.each([
    ['the month ends', 'ten', 'ten', false, 3],
    ['the plan starts refilling and the month ends', 'running', 'ten', false, 3],
    ['another server writes first and the month ends', 'ten', 'ten', true, 5]
  ])('counts the first use of a meter in the new month when %s', async (_name, from, to, other, current) => {
    const base = memoryAdapter() as Adapter;
    const env = await setup({ db: base, planKey: from, start: LAST });
    let armed = true;
    const { record } = env.server({ adapter: hookCalls(base, {
      async afterFindMany(model) {
        if (!armed || model !== 'entitlementGrants') return;
        armed = false;
        await switchPlan(base, to);
        env.to(DECEMBER);
        if (other) await env.record(2);
      }
    }) });
    await record(3);
    await expect(env.meter()).resolves.toMatchObject({ current, periodStart: DECEMBER });
  });

  // Six used and five more do not fit a limit of ten.
  it.each<[string, string, string, string, boolean, unknown[]]>([
    ['the limit is raised', 'ten', 'twenty', LAST, false, [false, 6, NOVEMBER]],
    ['the limit is raised and the meter changes', 'ten', 'twenty', LAST, true, [true, 8, NOVEMBER]],
    ['the month ends', 'ten', 'ten', DECEMBER, false, [false, 6, NOVEMBER]],
    ['the plan stops refilling and the meter changes', 'ten', 'running', LAST, true, [false, 8, NOVEMBER]],
    ['the plan starts refilling', 'running', 'ten', LAST, false, [false, 6, null]],
    ['the plan starts refilling and the meter changes', 'running', 'ten', LAST, true, [true, 2, NOVEMBER]],
    ['the plan starts refilling and the month ends', 'running', 'ten', DECEMBER, false, [false, 6, null]],
    ['the limit is raised and the month ends', 'ten', 'twenty', DECEMBER, false, [false, 6, NOVEMBER]],
    ['the month ends and the meter changes', 'ten', 'ten', DECEMBER, true, [true, 2, DECEMBER]]
  ])('right before a refusal is stored: %s', async (_name, from, to, at, other, expected) => {
    const base = memoryAdapter() as Adapter;
    const env = await setup({ db: base, planKey: from });
    await env.record(6);
    env.to(LAST);
    let armed = true;
    const { reserve } = env.server({ adapter: hookCalls(base, {
      async beforeUpdate(model, data) {
        if (!armed || model !== 'usageMeters' || data.pendingUsage?.kind !== 'reserve') return;
        armed = false;
        await switchPlan(base, to);
        env.to(at);
        if (other) await env.record(2);
      }
    }) });
    const { granted } = await reserve('test-refused', 5);
    const meter = await env.meter();
    expect([granted, meter?.current, meter?.periodStart ?? null]).toEqual(expected);
    expect(armed).toBe(false);
  });

});

it('lists every resource in the same month', async () => {
  const base = memoryAdapter() as Adapter;
  const catalog: BillFnCatalog = { plans: [{ ...plan('ten', 10), limitRefills: { api_requests: 'calendar_month', storage: 'calendar_month' } }] };
  const env = await setup({ db: base });
  const { record } = env.server({ catalog });
  for (const resource of ['api_requests', 'storage']) await record(6, undefined, resource);
  // The month ends at each clock reading of the listing in turn.
  let readings = 1;
  for (let last = 0; last < readings; last += 1) {
    readings = 0;
    const billfn = createBillFn({ db: base, catalog, now: () => new Date((readings += 1) > last ? DECEMBER : LAST_OF_NOVEMBER) });
    const usage = await billfn.getUsage(subject);
    if (!usage.ok) throw new Error('expected success');
    const [first, second] = usage.data.usage;
    expect(second?.current).toBe(first?.current);
  }
  expect(readings).toBeGreaterThan(1);
});

it('completes an interrupted admission in the same cleanup when the month ends meanwhile', async () => {
  const base = memoryAdapter() as Adapter;
  const env = await setup({ db: base });
  await env.record(6);
  await expect(env.server({ adapter: stopsAfterAdmit(base) }).reserve('test-stopped', 3, 30 * 86_400)).rejects.toThrow('test process stopped');
  env.to(LAST_OF_NOVEMBER);
  const { billfn } = env.server({ adapter: hookCalls(base, {
    afterFindMany(model) {
      if (model === 'entitlementGrants') env.to(DECEMBER);
    }
  }) });
  await billfn.services.events.dispatch();
  await expect(env.meter()).resolves.toMatchObject({ current: 0, reserved: 3, periodStart: DECEMBER, pendingUsageAt: null });
});

it('keeps the count for a removed rule when a cleanup runs before the switch', async () => {
  const base = memoryAdapter() as Adapter;
  const env = await setup({ db: base });
  await env.record(6);
  await expect(env.server({ adapter: stopsAfterAdmit(base) }).reserve('test-stopped', 3, 30 * 86_400)).rejects.toThrow('test process stopped');
  await env.billfn.services.events.dispatch();
  env.to(DECEMBER);
  // One process still reads with the old catalog.
  await expect(env.shown()).resolves.toBe(0);
  const switched = env.server({ catalog: { plans: [plan('ten', 10, false)] } });
  await expect(switched.shown()).resolves.toBe(6);
});

describe('the legacy quota calls', () => {
  it.each(['ten', 'running'])('refuses a resource that any plan refills, for an account on plan %s', async (planKey) => {
    const env = await setup({ planKey });
    await env.record(6);
    const before = [await env.meter(), await env.ledger()];
    for (const bytes of [3, -3, 0]) {
      await expect(env.legacy(bytes)).rejects.toMatchObject({
        code: 'BILLFN_VALIDATION_ERROR', message: expect.stringMatching(/api_requests.*billfn\.recordUsage/)
      });
    }
    expect([await env.meter(), await env.ledger()]).toEqual(before);
    await expect(env.shown()).resolves.toBe(6);
  });

  // The plan or the month can change right after the check, so it must not answer at all.
  it.each(['api_requests', 'API_REQUESTS', 'api_requests '])('refuse %j without a query, and complete no pending write', async (resource) => {
    const base = memoryAdapter() as Adapter;
    const env = await setup({ db: base });
    await env.record(6);
    await expect(env.server({ adapter: stopsAfterAdmit(base) }).reserve('test-stopped', 3, 30 * 86_400)).rejects.toThrow('test process stopped');
    env.to(DECEMBER);
    const before = await env.meter();
    let queries = 0;
    const { quotaProvider } = env.server({ adapter: new Proxy(base, {
      get(target, key) {
        const value = Reflect.get(target, key);
        return typeof value !== 'function' ? value : (...args: unknown[]) => {
          queries += 1;
          return value.apply(target, args);
        };
      }
    }) }).billfn;
    for (const call of [
      () => quotaProvider.checkQuota({ ...subject, resource, requestedBytes: 5 }),
      () => quotaProvider.recordUsage({ ...subject, resource, bytes: 5 })
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'BILLFN_VALIDATION_ERROR', status: 400, message: expect.stringContaining(resource) });
    }
    expect(queries).toBe(0);
    await expect(env.meter()).resolves.toEqual(before);
    expect(before?.pendingUsageAt).toBeTruthy();
  });

  // FileFn checks the quota, stores the file, and records its size afterwards.
  it.each([
    ['stop at the limit when storage never refills', false, 2, 20],
    ['store nothing when storage refills', true, 0, 0]
  ])('%s', async (_name, refills, files, current) => {
    const env = await setup();
    const { quotaProvider } = env.server({ catalog: { plans: [{
      ...plan('ten', 10), limits: { storage: 20 }, limitRefills: refills ? { storage: 'calendar_month' } : undefined
    }] } }).billfn;
    const stored: number[] = [];
    const upload = async (size: number) => {
      if (!(await quotaProvider.checkQuota({ ...subject, requestedBytes: size })).allowed) throw new Error('quota exceeded');
      stored.push(size);
      await quotaProvider.recordUsage({ ...subject, bytes: size });
    };
    const outcomes = await [10, 10, 10, 10].reduce(async (done, size) =>
      [...await done, await upload(size).then(() => 'stored', (error: Error) => error.message)], Promise.resolve<string[]>([]));
    expect(stored).toHaveLength(files);
    expect(outcomes.filter((outcome) => outcome === 'stored')).toHaveLength(files);
    expect(outcomes.at(-1)).toMatch(refills ? /do not support storage/ : /quota exceeded/);
    await expect(quotaProvider.getUsage(subject.principalId)).resolves.toEqual({ current, limit: 20 });
  });

  it('creates no billing account for a refused write', async () => {
    const env = await setup();
    const accounts = () => env.db.findMany({ model: 'billingAccounts', where: [], namespace });
    const before = await accounts();
    await expect(env.billfn.quotaProvider.recordUsage({ principalId: 'test-new-user', resource: 'api_requests', bytes: 1 })).rejects.toThrow();
    await expect(accounts()).resolves.toEqual(before);
  });

  it('cannot change a meter unseen between the read and the write of another writer', async () => {
    const base = memoryAdapter() as Adapter;
    const env = await setup({ db: base });
    await env.record(6);
    env.to(DECEMBER);
    let refused = 0;
    const { record } = env.server({ adapter: hookCalls(base, {
      async beforeUpdate(model, data) {
        if (model !== 'usageMeters' || data.pendingUsage?.kind !== 'record') return;
        await switchPlan(base, 'running');
        for (const bytes of [2, -2]) await env.legacy(bytes).catch(() => { refused += 1; });
      }
    }) });
    await record(3);
    expect(refused).toBe(2);
    await expect(env.meter()).resolves.toMatchObject({ current: 3, periodStart: DECEMBER });
  });

  it.each([true, false])('refuses a name that the database treats as the one that refills (transactions: %s)', async (transactions) => {
    // Ignores trailing spaces, as some databases do.
    const trimmed = (find: Adapter['findOne']): Adapter['findOne'] => (params) => find({ ...params, where: params.where.map((clause) =>
      clause.field === 'resource' ? { ...clause, value: String(clause.value).trimEnd() } : clause) });
    const memory = memoryAdapter() as Adapter;
    const base = transactions ? memory : withoutTransactions(memory);
    const env = await setup({ db: {
      ...base,
      findOne: trimmed(base.findOne.bind(base)),
      transaction: ((run: Parameters<Adapter['transaction']>[0]) =>
        base.transaction((tx) => run({ ...tx, findOne: trimmed(tx.findOne.bind(tx)) }))) as Adapter['transaction']
    } });
    await env.record(6);
    env.to(DECEMBER);
    await expect(env.billfn.quotaProvider.recordUsage({ ...subject, resource: 'api_requests ', bytes: 3 }))
      .rejects.toMatchObject({ code: 'BILLFN_VALIDATION_ERROR' });
    await expect(env.meter()).resolves.toMatchObject({ current: 6, periodStart: NOVEMBER });
    await expect(env.ledger()).resolves.toHaveLength(1);
  });
});

describe('limits that never refill', () => {
  it('keeps one running total without a period', async () => {
    const env = await setup({ planKey: 'running' });
    const alone = env.server({ catalog: { plans: [plan('running', 10, false)] } });
    await alone.legacy(3);
    await alone.record(4);
    env.to(DECEMBER);
    await alone.legacy(1);
    const { reservationId } = await env.reserve('test-running', 2);
    await env.billfn.commitUsage(reservationId);
    await env.billfn.quotaProvider.recordUsage({ ...subject, resource: 'storage', bytes: 1 });
    for (const server of [alone, env]) {
      await expect(server.shown()).resolves.toBe(10);
      await expect(server.reserve('test-running-full')).resolves.toMatchObject({ granted: false });
    }
    for (const resource of ['api_requests', 'storage']) {
      expect((await env.meter(resource))?.periodStart ?? null).toBeNull();
    }
  });

  it('shows the limit that applied before the meter lookup', async () => {
    const base = memoryAdapter() as Adapter;
    const env = await setup({ db: base, planKey: 'running' });
    await env.record(1, undefined, 'storage');
    const { billfn } = env.server({ adapter: {
      ...base,
      async findOne<T>(params: Parameters<Adapter['findOne']>[0]) {
        const row = await base.findOne<T>(params);
        // The grant has expired by then.
        if (params.model === 'usageMeters') env.to('2027-06-02T00:00:00.000Z');
        return row;
      }
    } });
    const usage = await billfn.getUsage(subject, 'storage');
    expect(usage.ok && usage.data.usage[0]).toMatchObject({ current: 1, limit: 100 });
  });

  it('commits a hold that expires right after the clock is read', async () => {
    const base = memoryAdapter() as Adapter;
    const env = await setup({ db: base, planKey: 'running' });
    const { reservationId } = await env.reserve('test-last-moment', 2, 60);
    const times = ['2026-11-15T12:00:59.999Z'];
    const billfn = createBillFn({
      db: base, catalog: { plans: [plan('running', 10, false)] },
      now: () => new Date(times.shift() ?? '2026-11-15T12:01:00.000Z')
    });
    await billfn.commitUsage(reservationId);
    await expect(env.ledger()).resolves.toMatchObject([{ amount: 2, createdAt: '2026-11-15T12:00:59.999Z' }]);
  });

  it('grants a reservation of zero units above the storage range', async () => {
    const env = await setup({ planKey: 'running' });
    const { legacy, record, reserve } = env.server({ catalog: { plans: [plan('running', 2 ** 32, false)] } });
    await record(2 ** 31 - 2);
    await reserve('test-hold', 1);
    await legacy(1);
    await expect(reserve('test-zero', 0)).resolves.toMatchObject({ granted: true });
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
