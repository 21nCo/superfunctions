import { DuplicateKeyError, type Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/testing';
import { describe, expect, it, vi } from 'vitest';
import { createBillFn } from '../index.js';
import type { BillFnParsedWebhookEvent, BillFnPlanDefinition, BillFnProviderAdapter } from '../types.js';
import { looseStore } from './loose-store.js';

const OWNER = 'test-cafe';
const NOBODY = 'test-nobody';
const SPELLINGS = [['another case', 'Test-CAFE'], ['an accent', 'test-café'], ['a trailing space', 'test-cafe ']];
const namespace = 'billfn';
const resource = 'api_requests';
const operator = { id: 'test-operator' };
const expiresAt = '2027-06-01T00:00:00.000Z';
const NOT_FOUND = { code: 'BILLFN_NOT_FOUND' };
const CONFLICT = { code: 'BILLFN_CONFLICT' };
const idOf = (principalId: string) => `ba_user_${principalId}`;

const plan: BillFnPlanDefinition = {
  productKey: 'test-product', planKey: 'pro', displayName: 'Pro', features: { export: true }, limits: { [resource]: 10, storage: 10 },
  prices: [{
    priceId: 'price-pro', provider: 'dodo', providerProductId: 'product-pro', currency: 'USD', amount: 10, kind: 'subscription', interval: 'month'
  }]
};

/** A provider that answers every call with an active subscription; `asked` counts the calls. */
function testProvider() {
  const asked = vi.fn();
  const state = (providerSubscriptionId: string) => ({
    subscriptionStatus: 'active' as const, checkoutStatus: 'succeeded' as const, autoRenew: true,
    providerSubscriptionId, providerChargeId: 'charge-one', providerProductId: 'product-pro'
  });
  const operation = async () => { asked(); return { operationStatus: 'applied' as const, billingState: state('subscription-one') }; };
  const provider = {
    provider: 'dodo',
    capabilities: {
      createCheckout: true, verifyCheckout: true, cancelSubscription: true, syncSubscription: true, restorePurchases: true,
      webhookIngestion: true, refundCharge: true, changeSubscription: true, resumeSubscription: true, importSubscription: true
    },
    async createCheckout() { asked(); return { status: 'requires_action', providerCheckoutId: 'checkout-one' }; },
    async verifyCheckout() { asked(); return state('subscription-one'); },
    async fetchSubscription() { asked(); return state('subscription-one'); },
    async restorePurchases() { asked(); return [state('subscription-one')]; },
    async importSubscription({ providerReference }: { providerReference: string }) { asked(); return state(providerReference); },
    cancelSubscription: operation, changeSubscription: operation, resumeSubscription: operation, refundCharge: operation,
    async parseWebhook({ rawBody }: { rawBody: string }) { return JSON.parse(rawBody) as BillFnParsedWebhookEvent[]; }
  } as unknown as BillFnProviderAdapter;
  return { provider, asked };
}

/** The owner has a paid subscription, a comp but no trial, four used units, a hold and three units of storage. */
async function setup({ transactions = true, database = memoryAdapter({ debug: false }) as Adapter } = {}) {
  const stored = transactions ? database
    : { ...database, capabilities: { ...database.capabilities, transactions: { ...database.capabilities.transactions, supported: false } } } as Adapter;
  const { provider, asked } = testProvider();
  const config = { catalog: { plans: [plan] }, providers: { dodo: provider }, now: () => new Date('2026-11-15T12:00:00.000Z'), onEvent: async () => {} };
  const exact = createBillFn({ ...config, db: stored });
  const subject = { principalId: OWNER };
  const billingAccountId = idOf(OWNER);
  const checkout = await exact.createCheckout({ subject, planKey: 'pro', provider: 'dodo' });
  if (!checkout.ok) throw new Error('checkout failed');
  const { checkoutSessionId } = checkout.data.checkoutSession;
  await exact.verifyCheckout({ subject, checkoutSessionId });
  const comp = await exact.services.grants.create({ billingAccountId, planKey: 'pro', kind: 'comp', expiresAt, operator });
  if (!comp.ok) throw new Error('grant failed');
  await exact.recordUsage({ subject, resource, amount: 4 });
  const { reservationId } = await exact.reserveUsage({ subject, resource, amount: 2, idempotencyKey: 'test-hold' });
  await exact.quotaProvider.recordUsage({ ...subject, bytes: 3 });
  asked.mockClear();
  const models = Object.values(exact.getSchema().schemas).map(({ modelName }) => modelName);
  return {
    exact, database, asked, checkoutSessionId, reservationId, grantId: comp.data.grant.id,
    billfn: createBillFn({ ...config, db: looseStore(stored) }),
    server: (db: Adapter) => createBillFn({ ...config, db }),
    /** Every row of every table. */
    rows: async () => Object.fromEntries(await Promise.all(models.map(async (model) =>
      [model, await database.findMany<Record<string, unknown>>({ model, where: [], namespace })] as const)))
  };
}
type Env = Awaited<ReturnType<typeof setup>>;
type Call = (env: Env, principalId: string) => Promise<unknown>;

/** What a call answers, without the envelope's time of the answer. */
const outcome = (call: Promise<unknown>) => call.then(
  (value) => ({ value: (value as { data?: unknown } | null)?.data ?? value }),
  ({ code, message }) => ({ code, message })
);

const readsOrNeedsAccount: Array<[string, Call]> = [
  ['getActiveSubscription', ({ billfn }, principalId) => billfn.subscriptionProvider.getActiveSubscription({ principalId })],
  ['getEntitlementSnapshot', ({ billfn }, principalId) => billfn.subscriptionProvider.getEntitlementSnapshot({ principalId })],
  ['isActive', ({ billfn }, principalId) => billfn.subscriptionProvider.isActive({ principalId })],
  ['hasFeature', ({ billfn }, principalId) => billfn.subscriptionProvider.hasFeature({ principalId }, 'export')],
  ['quotaProvider.checkQuota', ({ billfn }, principalId) => billfn.quotaProvider.checkQuota({ principalId, requestedBytes: 1 })],
  ['quotaProvider.getUsage', ({ billfn }, principalId) => billfn.quotaProvider.getUsage(principalId)],
  ['getUsageQuota', ({ billfn }, principalId) => billfn.getUsageQuota({ subject: { principalId }, resource })],
  ['getUsage', ({ billfn }, principalId) => billfn.getUsage({ principalId })],
  ['getUsage of one resource', ({ billfn }, principalId) => billfn.getUsage({ principalId }, resource)],
  ['getEntitlements', ({ billfn }, principalId) => billfn.getEntitlements({ principalId })],
  ['recomputeEntitlements', ({ billfn }, principalId) => billfn.recomputeEntitlements(idOf(principalId))],
  ['subscriptions.list', ({ billfn }, principalId) => billfn.services.subscriptions.list({ subject: { principalId } })],
  ['events.list', ({ billfn }, principalId) => billfn.services.events.list({ billingAccountId: idOf(principalId) })],
  ['cancelSubscription', ({ billfn }, principalId) => billfn.cancelSubscription({ subject: { principalId } })],
  ['refundCharge', ({ billfn }, principalId) => billfn.refundCharge({ subject: { principalId } })],
  ['syncSubscription', ({ billfn }, principalId) => billfn.syncSubscription({ subject: { principalId } })],
  ['subscriptions.import', ({ billfn }, principalId) => billfn.services.subscriptions.import({
    billingAccountId: idOf(principalId), planKey: 'pro', provider: 'dodo', providerSubscriptionId: 'subscription-two', operator
  })],
  ['grants.create', ({ billfn }, principalId) => billfn.services.grants.create({
    billingAccountId: idOf(principalId), planKey: 'pro', kind: 'trial', expiresAt, operator
  })],
  ['grants.revoke', ({ billfn, grantId }, principalId) => billfn.services.grants.revoke({ billingAccountId: idOf(principalId), grantId })]
];

const createsAccount: Array<[string, Call]> = [
  ['reserveUsage', ({ billfn }, principalId) => billfn.reserveUsage({ subject: { principalId }, resource, amount: 1, idempotencyKey: 'test-key' })],
  ['recordUsage', ({ billfn }, principalId) => billfn.recordUsage({ subject: { principalId }, resource, amount: 1 })],
  ['quotaProvider.recordUsage', ({ billfn }, principalId) => billfn.quotaProvider.recordUsage({ principalId, bytes: -1 })],
  ['createCheckout', ({ billfn }, principalId) => billfn.createCheckout({ subject: { principalId }, planKey: 'pro', provider: 'dodo' })],
  ['verifyCheckout', ({ billfn, checkoutSessionId }, principalId) => billfn.verifyCheckout({ subject: { principalId }, checkoutSessionId })],
  ['restorePurchases', ({ billfn }, principalId) => billfn.restorePurchases({
    subject: { principalId }, planKey: 'pro', provider: 'dodo', purchaseReference: 'subscription-one'
  })],
  ['subscriptions.import with a subject', ({ billfn }, principalId) => billfn.services.subscriptions.import({
    billingAccountId: idOf(principalId), subject: { principalId }, planKey: 'pro', provider: 'dodo', providerSubscriptionId: 'subscription-two', operator
  })],
  ['grants.create with a subject', ({ billfn }, principalId) => billfn.services.grants.create({
    billingAccountId: idOf(principalId), subject: { principalId }, planKey: 'pro', kind: 'trial', expiresAt, operator
  })]
];

describe.each(SPELLINGS)('a database that finds an account by %s', (_name, lookAlike) => {
  it.each(readsOrNeedsAccount)('%s answers as for a missing account', async (_call, call) => {
    const env = await setup();
    const before = await env.rows();
    const found = await outcome(call(env, lookAlike));
    const missing = await outcome(call(env, NOBODY));
    // The answer for a missing account can repeat the asked ID.
    expect(JSON.stringify(found).replaceAll(lookAlike, NOBODY)).toBe(JSON.stringify(missing));
    expect(await env.rows()).toEqual(before);
    expect(env.asked).not.toHaveBeenCalled();
    // The same call does find the account that was stored.
    expect(await outcome(call(env, OWNER))).not.toEqual(missing);
  });

  it.each(createsAccount)('%s writes nothing and creates no second account', async (_call, call) => {
    const env = await setup();
    const before = await env.rows();
    await expect(call(env, lookAlike)).rejects.toMatchObject(CONFLICT);
    expect(await env.rows()).toEqual(before);
    expect(env.asked).not.toHaveBeenCalled();
  });

  it('gives no reservation that a commit could count for the other account', async () => {
    const env = await setup();
    const before = await env.rows();
    const reservation = await env.billfn
      .reserveUsage({ subject: { principalId: lookAlike }, resource, amount: 2, idempotencyKey: 'test-hold' }).catch(() => null);
    expect(reservation).toBeNull();
    // What the look-alike would have been given on a database that compares exactly.
    const alone = await setup();
    const own = await alone.exact.reserveUsage({ subject: { principalId: lookAlike }, resource, amount: 2, idempotencyKey: 'test-hold' });
    expect(own.reservationId).not.toBe(env.reservationId);
    await expect(env.billfn.commitUsage(own.reservationId)).rejects.toMatchObject(NOT_FOUND);
    expect(await env.rows()).toEqual(before);
    await env.billfn.commitUsage(env.reservationId);
    await expect(env.exact.getUsageQuota({ subject: { principalId: OWNER }, resource })).resolves.toMatchObject({ used: 6, reserved: 0 });
  });

  it.each([true, false])('leaves the grants and unrecorded events of the other account alone (transactions: %s)', async (transactions) => {
    const env = await setup({ transactions });
    await env.database.deleteMany({ model: 'billingEvents', where: [{ field: 'type', operator: 'eq', value: 'billfn.grant.created' }], namespace });
    const before = await env.rows();
    const request = { billingAccountId: idOf(lookAlike), planKey: 'pro', kind: 'comp' as const, expiresAt, operator };
    await expect(env.billfn.services.grants.create(request)).rejects.toMatchObject(NOT_FOUND);
    await expect(env.billfn.services.grants.revoke({ billingAccountId: idOf(lookAlike), grantId: env.grantId })).rejects.toMatchObject(NOT_FOUND);
    expect(await env.rows()).toEqual(before);
  });

  it('syncs no subscription of the other account in an account scan', async () => {
    const env = await setup();
    const { subscriptions } = await env.rows();
    const scan = async (principalId: string) => {
      const queued = await env.billfn.enqueueReconciliationJob({ kind: 'account-scan', billingAccountId: idOf(principalId) });
      if (!queued.ok) throw new Error('enqueue failed');
      await expect(env.billfn.runReconciliationJob({ jobId: queued.data.job.id })).resolves.toMatchObject({ data: { job: { status: 'succeeded' } } });
    };
    await scan(lookAlike);
    expect(env.asked).not.toHaveBeenCalled();
    expect((await env.rows()).subscriptions).toEqual(subscriptions);
    await scan(OWNER);
    expect(env.asked).toHaveBeenCalledTimes(1);
  });

  it('lists the events of an account behind newer ones of the look-alike', async () => {
    const env = await setup();
    const list = (limit?: number, billfn = env.billfn) => billfn.services.events.list({ billingAccountId: idOf(OWNER), limit });
    const own = await list(undefined, env.exact);
    for (const id of ['event-one', 'event-two', 'event-three']) {
      await env.database.create({
        model: 'lifecycleEvents', data: { ...own[0], id, billingAccountId: idOf(lookAlike), createdAt: '2026-11-16T00:00:00.000Z' }, namespace
      });
    }
    expect(own.length).toBeGreaterThan(2);
    for (const limit of [1, 2, undefined]) expect(await list(limit)).toEqual(own.slice(0, limit));
  });

  it('stores a provider event that names the look-alike account as unlinked', async () => {
    const env = await setup();
    const { subscriptions } = await env.rows();
    const event = {
      providerEventId: 'event-one', type: 'subscription.active', signatureVerified: true, occurredAt: '2026-11-15T12:00:00.000Z', priceId: 'price-pro',
      billingState: { subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerSubscriptionId: 'subscription-two' },
      raw: { metadata: { billfn_billing_account_id: idOf(lookAlike) } }
    };
    await env.billfn.handleWebhook({ provider: 'dodo', rawBody: JSON.stringify([event]), headers: new Headers() });
    const after = await env.rows();
    expect(after.subscriptions).toEqual(subscriptions);
    expect(after.unlinkedWebhookEvents).toMatchObject([{ reason: 'billing_account_not_found' }]);
  });

  it('refuses a look-alike account that another server creates at the same moment', async () => {
    const { server, database } = await setup();
    const loose = looseStore(database);
    const row = { id: idOf('test-new-cafe'), ownerType: 'user', ownerId: 'test-new-cafe', createdAt: expiresAt, updatedAt: expiresAt };
    const racing = server({
      ...loose,
      async create(params: Parameters<Adapter['create']>[0]) {
        if (params.model !== 'billingAccounts') return database.create(params);
        await database.create({ model: 'billingAccounts', data: row, namespace });
        throw new DuplicateKeyError('test duplicate');
      }
    } as Adapter);
    const principalId = lookAlike.replace(/^test-/i, 'test-new-');
    await expect(racing.recordUsage({ subject: { principalId }, resource, amount: 1 })).rejects.toMatchObject(CONFLICT);
    const meters = await database.findMany<{ billingAccountId: string }>({ model: 'usageMeters', where: [], namespace });
    expect(meters.map((meter) => meter.billingAccountId)).toEqual([idOf(OWNER), idOf(OWNER)]);
  });
});

it('makes the same store calls as before on a database that compares exactly', async () => {
  const { server, database } = await setup();
  let calls = 0;
  const counting = (db: any): Adapter => ({
    ...db,
    ...Object.fromEntries(['findOne', 'findMany', 'create', 'update', 'updateMany'].map((name) =>
      [name, (...args: unknown[]) => { calls += 1; return db[name](...args); }])),
    transaction: (run: (tx: Adapter) => unknown) => { calls += 1; return db.transaction((tx: unknown) => run(counting(tx))); }
  });
  const billfn = server(counting(database));
  const subject = { principalId: OWNER };
  const count = async (call: () => Promise<unknown>) => { calls = 0; await call(); return calls; };
  let reservationId = '';
  expect({
    getUsageQuota: await count(() => billfn.getUsageQuota({ subject, resource })),
    reserveUsage: await count(async () => {
      ({ reservationId } = await billfn.reserveUsage({ subject, resource, amount: 1, idempotencyKey: 'test-count' }));
    }),
    commitUsage: await count(() => billfn.commitUsage(reservationId)),
    recordUsage: await count(() => billfn.recordUsage({ subject, resource, amount: 1 })),
    newAccount: await count(() => billfn.recordUsage({ subject: { principalId: NOBODY }, resource, amount: 1 })),
    checkQuota: await count(() => billfn.quotaProvider.checkQuota({ ...subject, requestedBytes: 1 })),
    legacyRecord: await count(() => billfn.quotaProvider.recordUsage({ ...subject, bytes: 1 })),
    getEntitlements: await count(() => billfn.getEntitlements(subject)),
    isActive: await count(() => billfn.subscriptionProvider.isActive(subject)),
    listEvents: await count(() => billfn.services.events.list({ billingAccountId: idOf(OWNER) })),
    listOneEvent: await count(() => billfn.services.events.list({ billingAccountId: idOf(OWNER), limit: 1 }))
  }).toEqual({
    getUsageQuota: 6, reserveUsage: 14, commitUsage: 8, recordUsage: 8, newAccount: 7,
    checkQuota: 5, legacyRecord: 6, getEntitlements: 4, isActive: 2, listEvents: 1, listOneEvent: 1
  });
});
