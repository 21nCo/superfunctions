import { expect, it } from 'vitest';
import { PRICE_KIND_METADATA_KEY } from '../entitlement-source.js';
import type { BillFnLifecycleEvent, BillFnSubscription, BillFnVerifiedBillingState } from '../types.js';
import { setupRefundTest, SUBJECT } from './refund-fixture.js';

const firstPeriodEnd = '2026-11-03T00:00:00.000Z';
const secondPeriodStart = '2026-12-01T00:00:00.000Z';
const cancellationAt = '2026-12-05T00:00:00.000Z';
const paymentAt = '2026-12-10T00:00:00.000Z';

const pro = {
  productKey: 'nucleus', planKey: 'pro', displayName: 'Pro', features: { sync: true }, limits: {},
  prices: [{
    priceId: 'price_pro_dodo_month', providerProductId: 'pdt_pro_month', provider: 'dodo',
    currency: 'USD', amount: 1200, kind: 'subscription', interval: 'month'
  }]
} as const;
const [proPrice] = pro.prices;
const basic = {
  ...pro, planKey: 'basic', displayName: 'Basic', features: {},
  prices: [{ ...proPrice, priceId: 'price_basic_month', providerProductId: 'pdt_basic_month', amount: 600 }]
};
const lifetime = {
  ...pro, planKey: 'lifetime', displayName: 'Lifetime',
  prices: [{
    ...proPrice, priceId: 'price_lifetime', providerProductId: 'pdt_lifetime', kind: 'one_time', interval: 'lifetime'
  } as const]
};

async function setup() {
  let now = '2026-11-01T00:00:00.000Z';
  const sent: BillFnLifecycleEvent[] = [];
  const env = await setupRefundTest([SUBJECT], {
    now: () => new Date(now),
    catalog: { plans: [{ ...pro, prices: [proPrice] }, basic, lifetime] },
    onEvent: (event) => { sent.push(event); }
  });
  const subscriptions = () => env.rows<BillFnSubscription>('subscriptions');
  const [original] = await subscriptions();
  if (!original) throw new Error('Expected the verified subscription');
  const send = async (
    type: string, occurredAt: string, state: BillFnVerifiedBillingState, providerEventId = `event-${type}-${occurredAt}`
  ) => {
    now = occurredAt;
    await env.deliver([{
      providerEventId, type, occurredAt, signatureVerified: true,
      providerSubscriptionId: state.providerSubscriptionId, providerChargeId: state.providerChargeId,
      raw: { type, data: state.raw }, billingState: state
    }]);
  };
  const payment = (raw: Record<string, unknown>, state: Partial<BillFnVerifiedBillingState> = {}) =>
    send('payment.succeeded', paymentAt, {
      subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: false,
      providerChargeId: original.providerChargeId, raw, ...state
    });
  const cancel = (providerSubscriptionId: string | undefined) =>
    send('subscription.cancelled', cancellationAt, {
      subscriptionStatus: 'canceled', checkoutStatus: 'succeeded', autoRenew: false, providerSubscriptionId
    });
  const readOriginal = async () => (await subscriptions()).find((row) => row.id === original.id);
  const cancellations = () => sent.filter((event) => event.type === 'subscription.canceled');
  const entitlements = async () => {
    const response = await env.billfn.getEntitlements(SUBJECT);
    if (!response.ok) throw new Error('Expected entitlements');
    return response.data.entitlements;
  };
  return { ...env, original, readOriginal, subscriptions, send, payment, cancel, cancellations, entitlements };
}

it.each<[string, Record<string, unknown>]>([
  ['no subscription field', {}],
  ['an empty subscription', { subscription_id: '', subscription_ids: [] }],
  ['several subscriptions', { subscription_ids: ['provider-sub-one', 'provider-sub-two'] }]
])('keeps renewal and sends no cancellation for a payment with %s', async (_label, raw) => {
  const env = await setup();
  await env.payment(raw);

  await env.billfn.services.events.dispatch();
  expect.soft(await env.readOriginal()).toMatchObject({ status: 'active', autoRenew: true });
  expect(env.cancellations()).toEqual([]);
});

it('keeps subscription status and renewal after a failed payment with no subscription id', async () => {
  const env = await setup();
  await env.send('payment.failed', paymentAt, {
    subscriptionStatus: 'failed', checkoutStatus: 'failed', autoRenew: false,
    providerChargeId: env.original.providerChargeId
  });

  expect(await env.readOriginal()).toMatchObject({ status: 'active', autoRenew: true });
  expect(await env.entitlements()).toMatchObject({ status: 'active' });
});

it.each([
  ['a canceled later subscription', 'pro', true],
  ['an active lower plan', 'basic', false]
] as const)('keeps Pro access past its stored period with %s', async (_label, competitorPlan, cancelCompetitor) => {
  const env = await setup();
  // A legacy row without a saved price kind still resolves its own catalog price.
  const metadata = { ...env.original.metadata };
  delete metadata[PRICE_KIND_METADATA_KEY];
  await env.db.updateMany({
    model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: env.original.id }],
    data: { metadata, currentPeriodEnd: firstPeriodEnd }
  });
  const competitor = competitorPlan === 'pro' ? proPrice : basic.prices[0]!;
  await env.send('subscription.active', secondPeriodStart, {
    subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: true,
    providerSubscriptionId: 'provider-sub-later', providerChargeId: 'provider-charge-later',
    providerProductId: competitor.providerProductId, currentPeriodStart: secondPeriodStart,
    raw: { metadata: { billfn_billing_account_id: env.original.billingAccountId } }
  });
  expect(await env.subscriptions()).toContainEqual(expect.objectContaining({
    providerSubscriptionId: 'provider-sub-later', planKey: competitorPlan, status: 'active', autoRenew: true
  }));
  if (cancelCompetitor) await env.cancel('provider-sub-later');
  expect(await env.entitlements()).toMatchObject({ planKey: 'pro', status: 'active', features: { sync: true } });

  await env.payment({});

  expect(await env.entitlements()).toMatchObject({ planKey: 'pro', status: 'active', features: { sync: true } });
});

it('delivers a real subscription cancellation once and a later charge-only payment leaves it canceled', async () => {
  const env = await setup();
  await env.cancel(env.original.providerSubscriptionId);
  await env.cancel(env.original.providerSubscriptionId);
  await env.billfn.services.events.dispatch();

  expect(await env.readOriginal()).toMatchObject({ status: 'canceled', autoRenew: false });
  expect(env.cancellations()).toHaveLength(1);
  await env.payment({});
  expect(await env.readOriginal()).toMatchObject({ status: 'canceled', autoRenew: false });
  expect(await env.entitlements()).toMatchObject({ status: 'inactive' });
});

it('applies a one-time payment that names no subscription', async () => {
  const env = await setup();
  await env.payment({}, {
    providerChargeId: 'provider-charge-lifetime', providerProductId: 'pdt_lifetime', paymentConfirmed: true,
    raw: { metadata: { billfn_billing_account_id: env.original.billingAccountId } }
  });

  expect(await env.subscriptions()).toContainEqual(expect.objectContaining({
    planKey: 'lifetime', status: 'active', autoRenew: false, providerChargeId: 'provider-charge-lifetime'
  }));
  expect(await env.entitlements()).toMatchObject({ planKey: 'lifetime', status: 'active' });
});
