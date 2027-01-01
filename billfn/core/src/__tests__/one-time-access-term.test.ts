import { memoryAdapter } from '@superfunctions/db/testing';
import { MemoryQueueAdapter } from '@superfunctions/queue';
import { expect, it, vi } from 'vitest';
import { createBillFn, createBillFnReconciliationWorker } from '../index.js';
import type {
  BillFnAccessTerm, BillFnCatalog, BillFnConfig, BillFnEntitlementSnapshot, BillFnLifecycleEvent,
  BillFnParsedWebhookEvent, BillFnPriceDefinition, BillFnProviderAdapter, BillFnReconciliationJob, BillFnSubscription, BillFnVerifiedBillingState
} from '../types.js';
import { pauseStoreCall } from './refund-fixture.js';

const subject = { principalId: 'test-term-buyer' };
const jan = '2027-01-10T10:00:00.000Z';
const feb = '2027-02-10T10:00:00.000Z';
const firstEnd = '2028-01-10T10:00:00.000Z';
const secondEnd = '2029-01-10T10:00:00.000Z';
const year: BillFnAccessTerm = { unit: 'year', count: 1 };

function fixture(accessTerm: BillFnAccessTerm | null = year, transactions = true, name: 'apple' | 'dodo' | 'stripe' = 'dodo') {
  const price: BillFnPriceDefinition = {
    priceId: 'test-yearly', providerProductId: 'test-product-yearly', provider: name,
    kind: 'one_time', interval: 'year', currency: 'USD', amount: 1000,
    ...(accessTerm && { accessTerm })
  };
  const lifetime: BillFnPriceDefinition = { ...price, priceId: 'test-lifetime', interval: 'lifetime', accessTerm: undefined };
  const monthly: BillFnPriceDefinition = { ...lifetime, priceId: 'test-monthly', kind: 'subscription', interval: 'month' };
  const other: BillFnPriceDefinition = { ...price, priceId: 'test-upgrade', providerProductId: 'test-product-upgrade' };
  const plan = { productKey: 'test-product', planKey: 'yearly', displayName: 'Yearly', features: { sync: true }, limits: {} };
  const catalog: BillFnCatalog = { plans: [
    { ...plan, prices: [price, lifetime] },
    { ...plan, planKey: 'upgrade', features: { sync: true, upgrade: true }, prices: [other] },
    { ...plan, planKey: 'monthly', prices: [monthly] }
  ] };
  const store = memoryAdapter({ debug: false });
  // Install interleaving hooks outside the memory adapter's operation queue.
  const db = {
    ...store, capabilities: { ...store.capabilities, transactions: { ...store.capabilities.transactions, supported: transactions } }
  };
  const states = new Map<string, BillFnVerifiedBillingState>();
  let now = jan;
  const events: BillFnLifecycleEvent[] = [];
  const provider: BillFnProviderAdapter = {
    provider: name,
    capabilities: {
      createCheckout: true, verifyCheckout: true, syncSubscription: true, restorePurchases: true,
      syncLinkedSubscription: true, cancelSubscription: false, webhookIngestion: true
    },
    async createCheckout({ checkoutSessionId }) {
      return { status: 'requires_action', providerCheckoutId: `test-provider-${checkoutSessionId}` };
    },
    async verifyCheckout({ checkoutSession }) {
      return states.get(checkoutSession.checkoutSessionId)!;
    },
    async fetchSubscription({ subscription }) {
      return states.get(subscription.providerChargeId!)!;
    },
    async fetchLinkedSubscription({ subscription }) {
      return states.get(subscription.providerChargeId!)!;
    },
    async restorePurchases({ purchaseReference }) {
      return [states.get(purchaseReference)!];
    },
    async parseWebhook({ rawBody }) {
      return [JSON.parse(rawBody) as BillFnParsedWebhookEvent];
    }
  };
  const config: BillFnConfig = {
    db, catalog, providers: { [name]: provider }, now: () => new Date(now),
    onEvent: (event) => { events.push(event); }
  };
  const billfn = createBillFn(config);
  const deliver = (event: BillFnParsedWebhookEvent, instance = billfn) => instance.handleWebhook({
    provider: name, headers: new Headers(), rawBody: JSON.stringify(event)
  });

  /** Receives webhooks without processing them; `run` then processes one, in whatever order the test asks for. */
  function queue() {
    const queued = createBillFn({ ...config, queue: new MemoryQueueAdapter() });
    return {
      deliver: (event: BillFnParsedWebhookEvent) => deliver(event, queued),
      async run(providerEventId: string) {
        const job = await db.findOne<BillFnReconciliationJob>({
          model: 'reconciliationJobs', where: [{ field: 'providerEventId', operator: 'eq', value: providerEventId }], namespace: 'billfn'
        });
        expect(await queued.runReconciliationJob({ jobId: job!.id })).toMatchObject({ ok: true, data: { job: { status: 'succeeded' } } });
      }
    };
  }

  async function prepare(charge: string, planKey = 'yearly', priceId = price.priceId, buyer = subject) {
    const created = await billfn.createCheckout({ subject: buyer, planKey, provider: name, priceId });
    if (!created.ok) throw new Error('Expected a checkout');
    const { checkoutSessionId: checkout, providerCheckoutId } = created.data.checkoutSession;
    const state: BillFnVerifiedBillingState = {
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', providerChargeId: charge, paymentConfirmed: true,
      ...(planKey === 'monthly' && { providerSubscriptionId: `test-sub-${charge}`, autoRenew: true })
    };
    states.set(charge, state);
    states.set(checkout, state);
    return {
      state,
      checkout,
      providerCheckoutId,
      event(at: string, eventId = `test-confirm-${charge}`): BillFnParsedWebhookEvent {
        return {
          providerEventId: eventId, type: 'payment.succeeded', signatureVerified: true, occurredAt: at,
          checkoutReferenceId: providerCheckoutId, checkoutReferenceSource: 'provider', providerChargeId: charge,
          providerSubscriptionId: state.providerSubscriptionId, billingState: state, raw: {}
        };
      },
      confirm(at: string) { return deliver(this.event(at)); }
    };
  }

  return {
    billfn, config, db, price, lifetime, monthly, other, prepare, deliver, queue,
    move(at: string) { now = at; },
    subs: () => db.findMany<BillFnSubscription>({ model: 'subscriptions', namespace: 'billfn' }),
    snapshot: () => db.findOne<BillFnEntitlementSnapshot>({ model: 'entitlementSnapshots', namespace: 'billfn' }),
    snapshots: () => db.findMany<BillFnEntitlementSnapshot>({ model: 'entitlementSnapshots', namespace: 'billfn' }),
    changes: () => events.filter((event) => event.type === 'entitlement.changed'),
    expiry: () => createBillFnReconciliationWorker(config).run({ type: 'lifecycle-events' }),
    async verify(checkoutSessionId: string) {
      const response = await billfn.verifyCheckout({ subject, checkoutSessionId });
      if (!response.ok) throw new Error('Expected checkout verification');
      return response.data;
    },
    async read() {
      const response = await billfn.getEntitlements(subject);
      if (!response.ok) throw new Error('Expected entitlements');
      return response.data.entitlements;
    },
    refund(charge: string, id = `test-refund-${charge}`, type = 'refund.succeeded', effectiveAt?: string, observedAt = now) {
      return deliver({
        providerEventId: id, providerChargeId: charge, type, occurredAt: observedAt, signatureVerified: true,
        raw: effectiveAt ? { timestamp: effectiveAt } : {},
        refund: type === 'refund.succeeded' || type === 'REFUND' ? { scope: 'transaction', outcome: 'succeeded', occurredAt: effectiveAt } : undefined,
        billingState: { subscriptionStatus: 'canceled', checkoutStatus: 'succeeded', providerChargeId: charge }
      });
    }
  };
}

it('ends access at the stored year boundary without a provider event', async () => {
  const env = fixture();
  await (await env.prepare('test-charge')).confirm(jan);
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: firstEnd });
  env.move('2028-01-10T09:59:59.999Z');
  expect(await env.billfn.subscriptionProvider.isActive(subject)).toBe(true);
  env.move(firstEnd);
  expect(await env.billfn.subscriptionProvider.isActive(subject)).toBe(false);
  await env.expiry();
  expect(await env.read()).toMatchObject({ status: 'inactive' });
  expect(env.changes().map(({ data }) => data.status)).toEqual(['active', 'inactive']);
});

it('passes a price with an inherited access term to the checkout adapter', async () => {
  const env = fixture();
  env.config.catalog.plans[0]!.prices[0] = Object.create(env.price) as BillFnPriceDefinition;
  const checkout = vi.spyOn(env.config.providers!.dodo!, 'createCheckout');
  await env.prepare('test-charge');
  expect(checkout.mock.calls.map(([{ price }]) => price.accessTerm)).toEqual([year]);
});

it.each([
  [year, '2028-02-29T23:00:00.123Z', '2029-02-28T23:00:00.123Z'],
  [{ unit: 'month', count: 1 } as const, '2027-01-31T18:10:00.000Z', '2027-02-28T18:10:00.000Z']
] as const)('clamps %o in UTC for the purchase at %s', async (term, paidAt, end) => {
  const env = fixture(term);
  env.move(paidAt);
  await (await env.prepare('test-charge')).confirm(paidAt);
  expect(await env.subs()).toMatchObject([{ currentPeriodStart: paidAt, currentPeriodEnd: end }]);
});

it('preserves a provider payment time across a UTC month boundary and grants access immediately', async () => {
  const env = fixture({ unit: 'month', count: 1 });
  const paidAt = '2027-02-01T00:00:01.000Z';
  const end = '2027-03-01T00:00:01.000Z';
  env.move('2027-01-31T23:59:59.000Z');
  const purchase = await env.prepare('test-charge');
  purchase.state.paymentOccurredAt = paidAt;
  const verified = await env.verify(purchase.checkout);
  expect(verified.subscription).toMatchObject({ currentPeriodStart: paidAt, currentPeriodEnd: end });
  expect(verified.entitlements).toMatchObject({ status: 'active', expiresAt: end });
  expect((await env.billfn.subscriptionProvider.getActiveSubscription(subject))?.id).toBe(verified.subscription.id);
});

it.each(['verify', 'restore'] as const)('starts a StoreKit purchase from its signed date on %s', async (action) => {
  const env = fixture(year, true, 'apple');
  const purchase = await env.prepare('test-storekit-charge');
  delete purchase.state.paymentConfirmed;
  purchase.state.providerSubscriptionId = 'test-storekit-original-transaction';
  purchase.state.providerProductId = env.price.providerProductId;
  purchase.state.currentPeriodStart = jan;
  env.move(feb);
  if (action === 'verify') {
    await env.verify(purchase.checkout);
  } else {
    const restored = await env.billfn.restorePurchases({
      subject, provider: 'apple', purchaseReference: 'test-storekit-charge', planKey: 'yearly', priceId: env.price.priceId
    });
    expect(restored.ok).toBe(true);
  }
  expect(await env.subs()).toMatchObject([{ currentPeriodStart: jan, currentPeriodEnd: firstEnd }]);
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: firstEnd });
});

it.each([
  [0, true, undefined, feb], [0, false, jan, undefined], [1000, true, jan, feb]
] as const)('verifies a Dodo payment of %s with matching provider session %s and creation time %s', async (amount, matches, createdAt, start) => {
  const env = fixture();
  const charge = 'test-dodo-charge';
  const purchase = await env.prepare(charge);
  purchase.state.paymentConfirmed = amount > 0 ? true : undefined;
  purchase.state.raw = {
    payment_id: charge, checkout_session_id: matches ? purchase.providerCheckoutId : 'test-other-session',
    status: 'succeeded', total_amount: amount, created_at: createdAt
  };
  env.move(feb);
  const verified = await env.verify(purchase.checkout);
  expect(verified.entitlements.status).toBe(start ? 'active' : 'inactive');
  expect(verified.subscription.currentPeriodStart).toBe(start);
});

it.each(['checkout', 'webhook'] as const)('starts a Dodo term when its payment succeeded, not when it was created, through the %s', async (through) => {
  const env = fixture();
  const charge = 'test-slow-charge';
  const purchase = await env.prepare(charge);
  const succeeded = { ...purchase.state };
  const raw = { payment_id: charge, checkout_session_id: purchase.providerCheckoutId, total_amount: 1000, currency: 'USD', created_at: jan };
  Object.assign(purchase.state, {
    subscriptionStatus: 'pending', checkoutStatus: 'pending', paymentConfirmed: undefined, raw: { ...raw, status: 'processing' }
  });
  expect((await env.verify(purchase.checkout)).subscription.currentPeriodStart).toBeUndefined();

  Object.assign(purchase.state, succeeded, { raw: { ...raw, status: 'succeeded' } });
  env.move('2027-02-10T10:05:00.000Z');
  if (through === 'checkout') await env.verify(purchase.checkout);
  const start = through === 'checkout' ? '2027-02-10T10:05:00.000Z' : feb;
  await env.deliver(purchase.event(feb));
  env.move('2027-02-11T10:00:00.000Z');
  await env.verify(purchase.checkout);
  await env.deliver(purchase.event(feb, 'test-repeat'));
  expect(await env.subs()).toMatchObject([{ status: 'active', currentPeriodStart: start, currentPeriodEnd: start.replace('2027', '2028') }]);
});

it.each([['in order', ['test-first', 'test-second']], ['in reverse order', ['test-second', 'test-first']]] as const)(
  'starts terms whose confirmations have no time when BillFn received them, with jobs run %s', async (_name, order) => {
    const env = fixture({ unit: 'month', count: 1 });
    const queue = env.queue();
    env.move('2027-01-31T10:00:00.000Z');
    await queue.deliver({ ...(await env.prepare('test-first')).event(jan), occurredAt: undefined });
    env.move('2027-01-31T11:00:00.000Z');
    await queue.deliver({ ...(await env.prepare('test-second')).event(jan), occurredAt: undefined });
    env.move('2027-02-01T10:00:00.000Z');
    for (const charge of order) await queue.run(`test-confirm-${charge}`);
    expect(await env.subs()).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerChargeId: 'test-first', currentPeriodStart: '2027-01-31T10:00:00.000Z', currentPeriodEnd: '2027-02-28T10:00:00.000Z' }),
      expect.objectContaining({ providerChargeId: 'test-second', currentPeriodStart: '2027-02-28T10:00:00.000Z', currentPeriodEnd: '2027-03-28T10:00:00.000Z' })
    ]));
  }
);

it('starts a term when BillFn received its confirmation, also when that was kept until the purchase was linked', async () => {
  const env = fixture({ unit: 'month', count: 1 });
  const queue = env.queue();
  const purchase = await env.prepare('test-charge');
  const received = '2027-01-31T10:00:00.000Z';
  env.move(received);
  const event = purchase.event(jan);
  await queue.deliver({
    ...event, billingState: { ...purchase.state }, occurredAt: undefined, checkoutReferenceId: undefined, checkoutReferenceSource: undefined
  });
  env.move('2027-02-01T10:00:00.000Z');
  await queue.run(event.providerEventId);
  expect(await env.subs()).toEqual([]);
  Object.assign(purchase.state, { subscriptionStatus: 'pending', checkoutStatus: 'pending', paymentConfirmed: undefined });
  // The checkout read started before the stored event, so the event is newer than what it shows.
  env.move('2027-01-31T12:00:00.000Z');
  await env.verify(purchase.checkout);
  expect(await env.subs()).toMatchObject([{ status: 'active', currentPeriodStart: received, currentPeriodEnd: '2027-02-28T10:00:00.000Z' }]);
});

it('does not queue a paid term behind a pending purchase whose retired price cannot grant access', async () => {
  const env = fixture();
  const pending = await env.prepare('test-pending-charge');
  Object.assign(pending.state, { subscriptionStatus: 'pending', checkoutStatus: 'pending', paymentConfirmed: undefined });
  const { subscription } = await env.verify(pending.checkout);
  const plan = env.config.catalog.plans.find(({ planKey }) => planKey === 'yearly')!;
  env.lifetime.accessTerm = year;
  plan.prices = [env.lifetime];
  Object.assign(pending.state, { subscriptionStatus: 'active', checkoutStatus: 'succeeded', paymentConfirmed: true });
  const synced = await env.billfn.syncSubscription({ subject, subscriptionId: subscription.id });
  expect(synced.ok && synced.data.subscription.status).toBe('pending');
  env.move(feb);
  await (await env.prepare('test-paid-charge', 'yearly', env.lifetime.priceId)).confirm(feb);
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: '2028-02-10T10:00:00.000Z' });
});

it('accepts a custom adapter confirmation for a completed zero-total term', async () => {
  const env = fixture(year, true, 'stripe');
  const purchase = await env.prepare('test-zero-total');
  Object.assign(purchase.state, { paymentConfirmed: false, accessTermConfirmed: true, paymentOccurredAt: jan });
  env.move(feb);
  const verified = await env.verify(purchase.checkout);
  expect(verified.entitlements).toMatchObject({ status: 'active', expiresAt: firstEnd });
  expect(verified.subscription.metadata?.billfnPurchasedAt).toBeUndefined();
});

it('keeps the first confirmation time and duration through repeated webhooks, sync, restore and a catalog edit', async () => {
  const env = fixture();
  const purchase = await env.prepare('test-charge');
  const verified = await env.verify(purchase.checkout);
  expect(verified.subscription).toMatchObject({ currentPeriodStart: jan, currentPeriodEnd: firstEnd });

  env.price.accessTerm = { unit: 'month', count: 2 };
  env.move(feb);
  purchase.state.paymentOccurredAt = '2026-11-01T00:00:00.000Z';
  await env.deliver(purchase.event(feb));
  await env.deliver(purchase.event(feb));
  const synced = await env.billfn.syncSubscription({ subject, subscriptionId: verified.subscription.id });
  const restored = await env.billfn.restorePurchases({ subject, planKey: 'yearly', provider: 'dodo', purchaseReference: purchase.checkout });
  if (!synced.ok || !restored.ok) throw new Error('Expected sync and restore');
  for (const subscription of [synced.data.subscription, restored.data.subscription, ...(await env.subs())]) {
    expect(subscription).toMatchObject({ currentPeriodStart: jan, currentPeriodEnd: firstEnd });
  }
});

it('falls back to a renewing subscription and records exactly one change when a stopped sweep is repeated', async () => {
  const env = fixture(year, false);
  await (await env.prepare('test-monthly-charge', 'monthly', env.monthly.priceId)).confirm(jan);
  await (await env.prepare('test-yearly-charge')).confirm(jan);
  expect(await env.snapshot()).toMatchObject({ planKey: 'yearly', expiresAt: firstEnd });
  env.move(firstEnd);

  const write = env.db.updateMany.bind(env.db);
  let stopped = false;
  vi.spyOn(env.db, 'updateMany').mockImplementation(async (input) => {
    if (!stopped && input.model === 'entitlementSnapshots') {
      stopped = true;
      throw new Error('test-expiry-interrupted');
    }
    return write(input);
  });
  await env.expiry();
  expect(stopped).toBe(true);
  expect(await env.snapshot()).toMatchObject({ planKey: 'yearly' });
  await env.expiry();
  await env.expiry();
  expect(await env.snapshot()).toMatchObject({ planKey: 'monthly', status: 'active', expiresAt: null });
  expect(env.changes().map(({ data }) => data.planKey)).toEqual(['monthly', 'yearly', 'monthly']);
});

it('expires the other accounts when one account fails, and retries that one on the next run', async () => {
  const env = fixture();
  await (await env.prepare('test-charge-a')).confirm(jan);
  await (await env.prepare('test-charge-b', 'yearly', env.price.priceId, { principalId: 'test-term-buyer-b' })).confirm(jan);
  env.move(firstEnd);
  const [failing, healthy] = (await env.snapshots()).map(({ id }) => id).sort();
  const statuses = async () => Object.fromEntries((await env.snapshots()).map(({ id, status }) => [id, status]));

  const find = env.db.findOne.bind(env.db);
  const broken = vi.spyOn(env.db, 'findOne').mockImplementation(async (input) => {
    if (input.model === 'entitlementSnapshots' && input.where.some(({ value }) => value === failing!.replace(/^ent_/, ''))) {
      throw new Error('test-account-unreadable');
    }
    return find(input);
  });
  await env.expiry();
  expect(broken).toHaveBeenCalled();
  expect(await statuses()).toEqual({ [failing!]: 'active', [healthy!]: 'inactive' });
  broken.mockRestore();
  await env.expiry();
  expect(await statuses()).toEqual({ [failing!]: 'inactive', [healthy!]: 'inactive' });
});

it.each(['in order', 'simultaneously'] as const)('stacks two terms set up %s without losing any paid time', async (order) => {
  const env = fixture();
  const first = await env.prepare('test-first');
  const second = await env.prepare('test-second');
  env.move(feb);
  if (order === 'simultaneously') {
    const pause = pauseStoreCall((input) => input.model === 'subscriptions' && input.data?.providerChargeId === 'test-first');
    const create = env.db.create.bind(env.db);
    vi.spyOn(env.db, 'create').mockImplementation(async (input) => {
      await pause.hook(input);
      return create(input);
    });
    const otherProcess = createBillFn(env.config);
    await pause.around(() => first.confirm(jan), async () => { await env.deliver(second.event(feb), otherProcess); });
  } else {
    await first.confirm(jan);
    await second.confirm(feb);
  }
  expect(await env.subs()).toEqual(expect.arrayContaining([
    expect.objectContaining({ providerChargeId: 'test-first', currentPeriodStart: jan, currentPeriodEnd: firstEnd }),
    expect.objectContaining({ providerChargeId: 'test-second', currentPeriodStart: firstEnd, currentPeriodEnd: secondEnd })
  ]));
  env.move(firstEnd);
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: secondEnd });
});

it.each(['test-first', 'test-second', 'lost dispute'] as const)('reorders late confirmation and handles revocation of %s once', async (target) => {
  const env = fixture();
  const first = await env.prepare('test-first');
  const second = await env.prepare('test-second');
  env.move(feb);
  await second.confirm(feb);
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: '2028-02-10T10:00:00.000Z' });
  env.move('2027-03-10T10:00:00.000Z');
  await first.confirm(jan);
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: secondEnd });

  const refundedAt = '2027-04-10T10:00:00.000Z';
  env.move('2027-04-12T10:00:00.000Z');
  if (target === 'lost dispute') await env.refund('test-first', 'test-dispute', 'dispute.lost', refundedAt);
  else await env.refund(target, undefined, 'refund.succeeded', refundedAt);
  const changes = env.changes().length;

  env.move('2027-05-10T10:00:00.000Z');
  if (target === 'lost dispute') await env.refund('test-first', 'test-dispute-repeat', 'dispute.lost');
  else await env.refund(target, 'test-refund-repeat');
  const [earlier, later] = (await env.subs()).sort((a, b) => a.providerChargeId!.localeCompare(b.providerChargeId!));
  expect(earlier).toMatchObject({ currentPeriodStart: jan, currentPeriodEnd: firstEnd });
  const keepsFirst = target === 'test-second';
  const laterEnd = keepsFirst ? secondEnd : '2028-04-10T10:00:00.000Z';
  expect(later).toMatchObject({ currentPeriodStart: keepsFirst ? firstEnd : refundedAt, currentPeriodEnd: laterEnd });
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: keepsFirst ? firstEnd : laterEnd });
  expect(env.changes()).toHaveLength(changes);
});

it('starts an accepted upgrade at once and uses lifetime access ahead of a term of the same plan', async () => {
  const env = fixture();
  await (await env.prepare('test-term')).confirm(jan);
  env.move(feb);
  await (await env.prepare('test-lifetime', 'yearly', env.lifetime.priceId)).confirm(feb);
  expect((await env.read())?.expiresAt).toBeUndefined();
  await (await env.prepare('test-upgrade', 'upgrade', env.other.priceId)).confirm(feb);
  expect(await env.read()).toMatchObject({ planKey: 'upgrade', status: 'active', features: { upgrade: true }, expiresAt: '2028-02-10T10:00:00.000Z' });
  expect(await env.subs()).toContainEqual(expect.objectContaining({ planKey: 'upgrade', currentPeriodStart: feb }));
  await env.refund('test-upgrade');
  expect(await env.read()).toMatchObject({ planKey: 'yearly', status: 'active' });
});

it.each(['old', 'new', 'legacy'] as const)('selects the accepted upgrade when the %s plan is lifetime', async (lifetimePlan) => {
  const env = fixture();
  const oldPrice = lifetimePlan === 'new' ? env.price : env.lifetime;
  if (lifetimePlan === 'new') env.other.accessTerm = undefined;
  await (await env.prepare('test-original', 'yearly', oldPrice.priceId)).confirm(jan);
  if (lifetimePlan === 'legacy') {
    const [original] = await env.subs();
    await env.db.updateMany({
      model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: original!.id }], data: { metadata: {} }
    });
    env.config.catalog.plans[0]!.prices = [env.price];
  }
  const before = await env.read();
  env.move(feb);
  await (await env.prepare('test-upgrade', 'upgrade', env.other.priceId)).confirm(feb);
  const upgraded = await env.read();
  expect(upgraded).toMatchObject({ planKey: 'upgrade', status: 'active', features: { upgrade: true } });
  expect(upgraded?.expiresAt).toBe(lifetimePlan === 'new' ? undefined : '2028-02-10T10:00:00.000Z');
  await env.refund('test-upgrade');
  expect(await env.read()).toMatchObject({ planKey: before?.planKey, status: 'active' });
  expect((await env.read())?.expiresAt).toBe(before?.expiresAt);
});

it.each(['verify', 'future timestamp'] as const)('uses a signed refund boundary after %s and keeps the next term active', async (scenario) => {
  const env = fixture();
  const first = await env.prepare('test-first');
  await first.confirm(jan);
  env.move(feb);
  await (await env.prepare('test-second')).confirm(feb);
  const refundAt = '2027-04-10T10:00:00.000Z';
  const refundEnd = '2028-04-10T10:00:00.000Z';

  if (scenario === 'verify') {
    env.move('2027-04-12T10:00:00.000Z');
    first.state.subscriptionStatus = 'canceled';
    await env.verify(first.checkout);
    // Even when the delivery's state clock predates verification, its refund time can refine a provisional boundary.
    await env.refund('test-first', undefined, 'refund.succeeded', refundAt, '2027-04-11T10:00:00.000Z');
  } else {
    env.move('2027-04-10T09:59:58.000Z');
    await env.refund('test-first', undefined, 'refund.succeeded', refundAt, refundAt);
  }
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: refundEnd });
  expect(await env.billfn.subscriptionProvider.getActiveSubscription(subject)).toMatchObject({ providerChargeId: 'test-second' });
  env.move('2027-04-13T10:00:00.000Z');
  await env.refund('test-first', 'test-refund-repeat');
  expect(await env.subs()).toContainEqual(expect.objectContaining({
    providerChargeId: 'test-second', currentPeriodStart: refundAt, currentPeriodEnd: refundEnd
  }));
});

it('keeps the running term as the active subscription and the default refund target while later terms wait', async () => {
  const env = fixture();
  const provider = env.config.providers.dodo!;
  provider.capabilities.refundCharge = true;
  const refundCharge = vi.fn<NonNullable<BillFnProviderAdapter['refundCharge']>>(async () => ({ operationStatus: 'applied' }));
  provider.refundCharge = refundCharge;
  await (await env.prepare('test-first')).confirm(jan);
  for (const [charge, at] of [['test-second', feb], ['test-third', '2027-03-10T10:00:00.000Z']] as const) {
    env.move(at);
    await (await env.prepare(charge)).confirm(at);
  }
  const expectActive = async (providerChargeId: string) => {
    const entitlements = await env.billfn.getEntitlements(subject);
    expect(entitlements).toMatchObject({ ok: true, data: { subscription: { providerChargeId }, entitlements: { expiresAt: '2030-01-10T10:00:00.000Z' } } });
    expect(await env.billfn.subscriptionProvider.getActiveSubscription(subject)).toMatchObject({ providerChargeId });
  };
  await expectActive('test-first');
  expect(await env.billfn.refundCharge({ subject })).toMatchObject({
    ok: true, data: { operationStatus: 'applied', refund: { status: 'succeeded', providerChargeId: 'test-first' } }
  });
  expect(refundCharge.mock.calls.map(([input]) => input.providerChargeId)).toEqual(['test-first']);
  env.move(firstEnd);
  await expectActive('test-second');
});

it('names the next of several waiting terms when a refund time just ahead of our clock ends the running one', async () => {
  const env = fixture();
  await (await env.prepare('test-first')).confirm(jan);
  env.move(feb);
  await (await env.prepare('test-second')).confirm(feb);
  env.move('2027-03-10T10:00:00.000Z');
  await (await env.prepare('test-third')).confirm('2027-03-10T10:00:00.000Z');
  env.move('2027-04-10T09:59:58.000Z');
  await env.refund('test-first', undefined, 'refund.succeeded', '2027-04-10T10:00:00.000Z');
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: '2029-04-10T10:00:00.000Z' });
  expect(await env.billfn.subscriptionProvider.getActiveSubscription(subject)).toMatchObject({ providerChargeId: 'test-second' });
});

type RefundStep = 'read' | `dispute-${11 | 16}` | `april-${10 | 12}${'' | ' partly refunded'}`;

/**
 * Two terms of one plan. The first one's payment is refunded in parts, on April 10 (400) and on April 12 (600).
 * BillFn takes the steps from April 15 on, one a day.
 */
async function partialRefundFixture(confirmed = true) {
  const env = fixture();
  const first = await env.prepare('test-first');
  first.state.raw = { payment_id: 'test-first', status: 'succeeded', total_amount: 1000, currency: 'USD' };
  if (confirmed) await first.confirm(jan);
  env.move(feb);
  await (await env.prepare('test-second')).confirm(feb);
  const second = async () => (await env.subs()).find(({ providerChargeId }) => providerChargeId === 'test-second')!;
  const starts = new Set<string | undefined>();
  let day = 15;
  function notice(step: RefundStep, eventId: string, occurredAt: string): BillFnParsedWebhookEvent {
    const last = step.startsWith('april-12');
    return {
      providerEventId: eventId, providerChargeId: 'test-first', type: 'refund.succeeded',
      occurredAt, signatureVerified: true, raw: { data: { currency: 'USD' } },
      refund: {
        partial: true, outcome: 'succeeded', occurredAt: `2027-04-${step.slice(6, 8)}T10:00:00.000Z`,
        providerRefundId: last ? 'test-refund-last' : 'test-refund-earlier', amount: last ? 600 : 400
      },
      ...(!step.endsWith('partly refunded') && {
        billingState: { subscriptionStatus: 'canceled', checkoutStatus: 'succeeded', providerChargeId: 'test-first' }
      })
    };
  }
  return {
    env, first, starts, second, notice,
    /** Unless a step says otherwise, it comes after the charge was fully refunded: the payment read shows it canceled. */
    async step(step: RefundStep) {
      const at = `2027-04-${day}T10:00:00.000Z`;
      const eventId = `test-notice-${day}`;
      day += 1;
      env.move(at);
      if (step === 'read') {
        first.state.subscriptionStatus = 'canceled';
        await env.verify(first.checkout);
      } else if (step.startsWith('dispute')) {
        await env.refund('test-first', eventId, 'dispute.lost', `2027-04-${step.slice(8)}T10:00:00.000Z`);
      } else {
        await env.deliver(notice(step, eventId, at));
      }
      starts.add((await second()).currentPeriodStart);
    },
    async expectSecond(start: string) {
      const end = start.replace(/^\d+/, (startYear) => String(Number(startYear) + 1));
      expect(await second()).toMatchObject({ currentPeriodStart: start, currentPeriodEnd: end });
      expect(await env.read()).toMatchObject({ status: 'active', expiresAt: end });
      expect(await env.billfn.subscriptionProvider.getActiveSubscription(subject)).toMatchObject({ providerChargeId: 'test-second' });
    }
  };
}

it.each<[string, RefundStep[], number]>([
  ['the last notice', ['april-10 partly refunded', 'april-12'], 16],
  ['the last notice before a late one', ['april-12', 'april-10'], 15],
  ['the last notice before one sent while partly refunded', ['april-12', 'april-10 partly refunded'], 15],
  ['a delayed first notice', ['april-10', 'april-12'], 15],
  ['the last of repeated notices', ['april-10 partly refunded', 'april-12', 'april-12', 'april-10'], 16],
  ['a live read before the notices', ['read', 'april-10', 'april-12'], 15],
  ['a live read before the reversed notices', ['read', 'april-12', 'april-10'], 15],
  ['a lost dispute, by its signed time, before a late notice', ['dispute-11', 'april-12'], 11]
])('moves the next term once when a charge refunded in parts is first seen returned in full by %s', async (_name, steps, day) => {
  const { env, step, starts, expectSecond } = await partialRefundFixture();
  for (const next of steps) await step(next);
  const start = `2027-04-${day}T10:00:00.000Z`;
  await expectSecond(start);
  expect([...starts].filter((seen) => seen !== firstEnd)).toEqual([start]);
  expect(await env.subs()).toContainEqual(expect.objectContaining({ providerChargeId: 'test-first', status: 'canceled', canceledAt: start }));
});

it.each([
  ['in order', ['test-seen-first', 'test-seen-second']],
  ['in reverse order', ['test-seen-second', 'test-seen-first']]
] as const)('dates a charge refunded in parts by when BillFn received the first notice that shows it, with jobs run %s', async (_name, order) => {
  const { env, notice, expectSecond } = await partialRefundFixture();
  const queue = env.queue();
  env.move('2027-04-15T10:00:00.000Z');
  // The provider's clock is ahead of BillFn's, so the time that orders the state is later than its receipt.
  await queue.deliver(notice('april-10', 'test-seen-first', '2027-04-15T10:05:00.000Z'));
  env.move('2027-04-16T10:00:00.000Z');
  await queue.deliver(notice('april-12', 'test-seen-second', '2027-04-16T10:05:00.000Z'));
  env.move('2027-04-18T10:00:00.000Z');
  for (const eventId of order) await queue.run(eventId);
  await expectSecond('2027-04-15T10:00:00.000Z');
});

it.each([
  ['verify', 'partial refund'], ['restore', 'partial refund'],
  ['verify', 'whole refund'], ['restore', 'whole refund'], ['verify', 'lost dispute']
] as const)('moves the waiting term once when %s reads a queued return from a %s', async (read, kind) => {
  const { env, first, notice, expectSecond } = await partialRefundFixture();
  const queue = env.queue();
  const receivedAt = '2027-04-15T10:00:00.000Z';
  const recordedChanges = () => env.db.findMany<BillFnLifecycleEvent>({
    model: 'lifecycleEvents', namespace: 'billfn', where: [{ field: 'type', operator: 'eq', value: 'entitlement.changed' }]
  });
  env.move(receivedAt);
  const event = notice('april-10', 'test-queued-refund', '2027-04-15T10:05:00.000Z');
  if (kind === 'whole refund') event.refund = { ...event.refund!, partial: false };
  if (kind === 'lost dispute') {
    event.type = 'dispute.lost';
    event.raw = { timestamp: event.refund!.occurredAt };
    event.refund = undefined;
  }
  await queue.deliver(event);
  const before = env.changes().length;
  expect(await recordedChanges()).toHaveLength(before);
  const startsAt = kind === 'partial refund' ? receivedAt : '2027-04-10T10:00:00.000Z';

  env.move('2027-04-16T10:00:00.000Z');
  first.state.subscriptionStatus = 'canceled';
  const result = read === 'verify'
    ? await env.billfn.verifyCheckout({ subject, checkoutSessionId: first.checkout })
    : await env.billfn.restorePurchases({ subject, planKey: 'yearly', provider: 'dodo', purchaseReference: first.checkout });
  expect(result).toMatchObject({ ok: true, data: { entitlements: { status: 'active', expiresAt: startsAt.replace('2027', '2028') } } });
  await expectSecond(startsAt);
  expect(env.changes()).toHaveLength(before + 1);

  await queue.run('test-queued-refund');
  await expectSecond(startsAt);
  expect(await recordedChanges()).toHaveLength(before + 1);
  expect(env.changes()).toHaveLength(before + 1);
});

it('dates a full return by the redelivery that first shows it, not by the first delivery of that notice', async () => {
  const { env, notice, expectSecond } = await partialRefundFixture();
  const update = env.db.updateMany.bind(env.db);
  let failures = 2;
  vi.spyOn(env.db, 'updateMany').mockImplementation(async (input) => {
    if (failures && input.model === 'webhookReceipts' && input.data.processedAt) {
      failures -= 1;
      throw new Error('test-receipt-not-finished');
    }
    return update(input);
  });
  const deliverOn = (day: number, step: RefundStep) => {
    const at = `2027-04-${day}T10:00:00.000Z`;
    env.move(at);
    return env.deliver(notice(step, 'test-redelivered', at));
  };
  await expect(deliverOn(15, 'april-12 partly refunded')).rejects.toThrow('test-receipt-not-finished');
  await expect(deliverOn(16, 'april-12')).rejects.toThrow('test-receipt-not-finished');
  await deliverOn(17, 'april-12');
  await expectSecond('2027-04-16T10:00:00.000Z');
});

it.each<[string, RefundStep]>([['a live read', 'read'], ['a partial notice', 'april-12']])(
  'replaces the time of %s by the first signed time, also a later one, and then only by an earlier signed time', async (_name, seen) => {
    const { env, step, expectSecond } = await partialRefundFixture();
    await step(seen);
    const signed = '2027-04-15T10:00:05.000Z';
    await env.refund('test-first', 'test-signed-refund', 'refund.succeeded', signed);
    await expectSecond(signed);
    await step('dispute-16');
    await step('april-10');
    await step('read');
    await expectSecond(signed);
    await step('dispute-11');
    await expectSecond('2027-04-11T10:00:00.000Z');
  }
);

it('applies a signed refund time inside a mutation window even when the provider cannot be read', async () => {
  const { env, step, expectSecond } = await partialRefundFixture();
  await step('read');
  const first = (await env.subs()).find(({ providerChargeId }) => providerChargeId === 'test-first')!;
  await env.db.updateMany({
    model: 'subscriptions', where: [{ field: 'id', operator: 'eq', value: first.id }], namespace: 'billfn',
    data: { metadata: { ...first.metadata, billfnProviderMutationStartedAt: '2027-04-15T09:59:00.000Z' } }
  });
  vi.spyOn(env.config.providers.dodo!, 'fetchSubscription').mockRejectedValue(new Error('test-provider-down'));
  const signed = '2027-04-15T09:59:30.000Z';
  await expect(env.refund('test-first', 'test-window-refund', 'refund.succeeded', signed, signed)).rejects.toThrow('test-provider-down');
  await expectSecond(signed);
});

it('ends a purchase refunded in parts once the whole charge is returned when there is no other paid access', async () => {
  const { env, step } = await partialRefundFixture();
  await env.refund('test-second');
  await step('april-10 partly refunded');
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: firstEnd });
  await step('april-12');
  expect(await env.read()).toMatchObject({ status: 'inactive' });
});

it('does not date a refund by a partial notice that came before the payment was confirmed', async () => {
  const { first, second, step, expectSecond } = await partialRefundFixture(false);
  await step('april-10 partly refunded');
  first.state.paymentOccurredAt = jan;
  await first.confirm('2027-04-15T10:00:01.000Z');
  expect(await second()).toMatchObject({ currentPeriodStart: firstEnd, currentPeriodEnd: secondEnd });
  await step('april-12');
  await expectSecond('2027-04-16T10:00:00.000Z');
});

it('keeps the next term where it is when a pending payment is confirmed only after it was returned in full', async () => {
  const { env, first, step, expectSecond } = await partialRefundFixture(false);
  const paid = { ...first.state };
  Object.assign(first.state, { subscriptionStatus: 'pending', checkoutStatus: 'pending', paymentConfirmed: undefined });
  await env.verify(first.checkout);
  await step('april-10 partly refunded');
  await step('april-12');
  Object.assign(first.state, paid);
  await first.confirm(jan);
  // The first purchase never gave access, so the second one has given all of its own time since it was paid.
  await expectSecond(feb);
  expect(await env.subs()).toContainEqual(expect.objectContaining({ providerChargeId: 'test-first', status: 'canceled' }));
});

it.each(['memory', 'SQL-style updates'] as const)('restores the rest of a term on %s only when its refund is reversed', async (store) => {
  const env = fixture(year, store === 'memory', 'apple');
  if (store === 'SQL-style updates') {
    const update = env.db.updateMany.bind(env.db);
    vi.spyOn(env.db, 'updateMany').mockImplementation((input) => update(input.model === 'subscriptions'
      ? { ...input, data: Object.fromEntries(Object.entries(input.data).filter(([, value]) => value !== undefined)) }
      : input));
  }
  const first = await env.prepare('test-first');
  await first.confirm(jan);
  env.move(feb);
  await (await env.prepare('test-second')).confirm(feb);
  const refundedAt = '2027-04-10T10:00:00.000Z';
  env.move(refundedAt);
  await env.refund('test-first', undefined, 'REFUND', refundedAt);
  const status = async () => (await env.subs()).find(({ providerChargeId }) => providerChargeId === 'test-first')?.status;

  await env.deliver(first.event(jan, 'test-older-state'));
  await env.deliver(first.event(refundedAt, 'test-same-moment'));
  expect(await status()).toBe('canceled');
  expect(await env.read()).toMatchObject({ expiresAt: '2028-04-10T10:00:00.000Z' });

  const reversedAt = '2027-05-10T10:00:00.000Z';
  env.move(reversedAt);
  await env.deliver({ ...first.event(reversedAt, 'test-reversal'), type: 'REFUND_REVERSED' });
  await env.refund('test-first', 'test-late-refund', 'REFUND', refundedAt, refundedAt);
  expect(await env.subs()).toEqual(expect.arrayContaining([
    expect.objectContaining({ providerChargeId: 'test-first', status: 'active', currentPeriodStart: jan, currentPeriodEnd: firstEnd }),
    expect.objectContaining({ providerChargeId: 'test-second', currentPeriodStart: firstEnd, currentPeriodEnd: secondEnd })
  ]));
  expect(await env.read()).toMatchObject({ status: 'active', expiresAt: secondEnd });
});

it('dates a full refund first seen by a live read by the time its adapter reports', async () => {
  const { first, step, expectSecond } = await partialRefundFixture();
  first.state.accessRevokedAt = '2027-04-12T10:00:00.000Z';
  await step('read');
  await expectSecond(first.state.accessRevokedAt);
});

it('ends a refunded term at once when there is no other paid access', async () => {
  const env = fixture();
  await (await env.prepare('test-charge')).confirm(jan);
  env.move(feb);
  await env.refund('test-charge');
  expect(await env.read()).toMatchObject({ status: 'inactive' });
});

it('keeps an unconfigured yearly price endless, even after a term is added to the catalog', async () => {
  const env = fixture(null);
  const purchase = await env.prepare('test-charge');
  const { subscription } = await env.verify(purchase.checkout);
  expect(subscription.currentPeriodEnd).toBeUndefined();
  env.price.accessTerm = year;
  env.move(secondEnd);
  await env.billfn.syncSubscription({ subject, subscriptionId: subscription.id });
  await env.expiry();
  expect(await env.read()).toMatchObject({ status: 'active' });
  expect((await env.read())?.expiresAt).toBeUndefined();
});

it.each([
  { unit: 'year', count: 0 }, { unit: 'month', count: 1.5 }, { unit: 'day', count: 1 },
  { unit: 'year', count: Number.MAX_SAFE_INTEGER + 1 }, null
])('refuses invalid access term %o at startup', (value) => {
  const env = fixture();
  env.price.accessTerm = value as BillFnAccessTerm;
  expect(() => createBillFn(env.config)).toThrow(/accessTerm/);
});

it.each([
  { unit: 'year', count: 100 }, { unit: 'month', count: 1200 }
] as const)('accepts an access term of $count $unit at startup', (term) => {
  const env = fixture();
  env.price.accessTerm = term;
  expect(() => createBillFn(env.config)).not.toThrow();
});

it.each([
  { unit: 'year', count: 101 }, { unit: 'month', count: 1201 }
] as const)('refuses an access term of $count $unit at startup', (term) => {
  const env = fixture();
  env.price.accessTerm = term;
  expect(() => createBillFn(env.config)).toThrow(expect.objectContaining({
    code: 'BILLFN_VALIDATION_ERROR',
    message: `accessTerm on yearly/test-yearly is ${term.count} ${term.unit}s and must be at most 100 years or 1,200 months`
  }));
});

it('refuses an access term on a subscription price', () => {
  const env = fixture();
  env.monthly.accessTerm = year;
  expect(() => createBillFn(env.config)).toThrow(/accessTerm/);
});
