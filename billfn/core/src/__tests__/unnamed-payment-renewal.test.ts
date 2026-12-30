import { expect, it } from 'vitest';
import { PRICE_KIND_METADATA_KEY } from '../entitlement-source.js';
import type { BillFnCheckoutSession, BillFnLifecycleEvent, BillFnSubscription, BillFnVerifiedBillingState } from '../types.js';
import { createBillFn } from '../index.js';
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
    type: string, occurredAt: string, state: BillFnVerifiedBillingState, checkoutReferenceId?: string, deliver = env.deliver
  ) => {
    now = occurredAt;
    await deliver([{
      providerEventId: `event-${type}-${occurredAt}`, type, occurredAt, signatureVerified: true, checkoutReferenceId,
      providerSubscriptionId: state.providerSubscriptionId, providerChargeId: state.providerChargeId,
      raw: { type, data: state.raw }, billingState: state
    }]);
  };
  const patchOriginal = (data: Partial<BillFnSubscription>) => env.db.updateMany({
    model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: original.id }], data
  });
  const payment = (raw: Record<string, unknown>, state: Partial<BillFnVerifiedBillingState> = {}, type = 'payment.succeeded') =>
    send(type, paymentAt, {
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
  return { ...env, original, patchOriginal, readOriginal, subscriptions, send, payment, cancel, cancellations, entitlements };
}

it.each<[string, Record<string, unknown>, string?]>([
  ['no subscription field', {}],
  ['an empty subscription', { subscription_id: '', subscription_ids: [] }],
  ['several subscriptions', { subscription_ids: ['provider-sub-one', 'provider-sub-two'] }],
  ['a Payment payload and an unfamiliar event type', { payload_type: 'Payment' }, 'checkout.completed'],
  ['a legacy payload and no event type', {}, 'unknown']
])('keeps renewal and sends no cancellation for a payment with %s', async (_label, raw, type) => {
  const env = await setup();
  await env.payment(raw, {}, type);

  await env.billfn.services.events.dispatch();
  expect.soft(await env.readOriginal()).toMatchObject({ status: 'active', autoRenew: true });
  expect(env.cancellations()).toEqual([]);
});

it.each([
  ['a canceled later subscription', 'pro', true],
  ['an active lower plan', 'basic', false]
] as const)('keeps Pro access past its stored period with %s', async (_label, competitorPlan, cancelCompetitor) => {
  const env = await setup();
  // A legacy row without a saved price kind still resolves its own catalog price.
  const metadata = { ...env.original.metadata };
  delete metadata[PRICE_KIND_METADATA_KEY];
  await env.patchOriginal({ metadata, currentPeriodEnd: firstPeriodEnd });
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

it('delivers a cancellation that names its subscription once, also after a payment that names none', async () => {
  const env = await setup();
  await env.payment({});
  const cancellation = {
    subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: false,
    providerSubscriptionId: env.original.providerSubscriptionId
  } as const;
  await env.send('subscription.updated', '2026-12-11T00:00:00.000Z', cancellation);
  await env.send('subscription.cancelled', '2026-12-12T00:00:00.000Z', { ...cancellation, subscriptionStatus: 'canceled' });

  await env.billfn.services.events.dispatch();
  expect(await env.readOriginal()).toMatchObject({ status: 'canceled', autoRenew: false });
  expect(env.cancellations()).toEqual([
    expect.objectContaining({ data: expect.objectContaining({ status: 'active', autoRenew: false }) })
  ]);
});

it.each([
  ['a subscription event without a subscription id', 'subscription.updated', 'active'],
  ['a payment whose money went back', 'payment.succeeded', 'canceled']
] as const)('still turns renewal off and reports the cancellation for %s', async (_label, type, subscriptionStatus) => {
  const env = await setup();
  await env.payment({}, { subscriptionStatus }, type);

  await env.billfn.services.events.dispatch();
  expect(await env.readOriginal()).toMatchObject({ status: subscriptionStatus, autoRenew: false });
  expect(env.cancellations()).toHaveLength(1);
});

it('still turns renewal off and reports it once for the same event of another provider', async () => {
  const env = await setup();
  const stripePrice = { ...proPrice, provider: 'stripe' as const };
  await env.patchOriginal({ provider: 'stripe' });
  const billfn = createBillFn({
    ...env.billfnConfig,
    catalog: { plans: [{ ...pro, prices: [stripePrice] }] },
    providers: {
      stripe: {
        ...env.billfnConfig.providers.dodo!, provider: 'stripe',
        parseWebhook: async () => [{
          providerEventId: 'event-stripe', type: 'payment.succeeded', occurredAt: paymentAt, signatureVerified: true,
          providerChargeId: env.original.providerChargeId, raw: {},
          billingState: {
            subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: false,
            providerChargeId: env.original.providerChargeId
          }
        }]
      }
    }
  });
  const deliver = () => billfn.handleWebhook({ provider: 'stripe', headers: new Headers(), rawBody: '{}' });
  expect(await deliver()).toMatchObject({ ok: true });
  expect(await deliver()).toMatchObject({ ok: true });

  await billfn.services.events.dispatch();
  expect(await env.readOriginal()).toMatchObject({ provider: 'stripe', status: 'active', autoRenew: false });
  expect(env.cancellations()).toHaveLength(1);
});

it('refunds the paid charge after a later declined payment on the same checkout', async () => {
  const env = await setup();
  const [checkout] = await env.rows<BillFnCheckoutSession>('checkoutSessions');
  await env.send('payment.failed', paymentAt, {
    subscriptionStatus: 'failed', checkoutStatus: 'failed', autoRenew: false, providerChargeId: 'test-declined-payment'
  }, checkout?.checkoutSessionId);

  expect(await env.readOriginal()).toEqual(env.original);
  expect(await env.billfn.refundCharge({ subject: SUBJECT, mode: 'full' })).toMatchObject({ ok: true });
  expect(await env.refunds()).toEqual([expect.objectContaining({ providerChargeId: env.charge })]);
});

it('does not tie an unrelated payment of the same account to an ended subscription', async () => {
  const env = await setup();
  await env.cancel(env.original.providerSubscriptionId);
  const ended = await env.readOriginal();
  await env.payment({ metadata: { billfn_billing_account_id: env.original.billingAccountId } }, {
    providerChargeId: 'test-unrelated-payment', providerProductId: 'pdt_lifetime'
  });

  expect(await env.readOriginal()).toEqual(ended);
});

it('does not tie a payment that names a checkout only in its metadata to a subscription of a retired price', async () => {
  const env = await setup();
  const [checkout] = await env.rows<BillFnCheckoutSession>('checkoutSessions');
  await env.patchOriginal({ priceId: 'price_retired', providerChargeId: null as never });
  const retired = await env.readOriginal();
  await env.send('payment.succeeded', paymentAt, {
    subscriptionStatus: 'active', checkoutStatus: 'succeeded', autoRenew: false,
    providerChargeId: 'test-unrelated-payment', providerProductId: proPrice.providerProductId
  }, checkout?.checkoutSessionId, env.deliverRetried);

  expect(await env.readOriginal()).toEqual(retired);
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
