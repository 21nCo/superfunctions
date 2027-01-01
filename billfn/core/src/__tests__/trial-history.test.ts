import { describe, expect, it, vi } from 'vitest';
import { createBillFn } from '../index.js';
import type {
  BillFnBillingEvent, BillFnCatalog, BillFnCheckoutSession, BillFnLifecycleEventRecord, BillFnParsedWebhookEvent,
  BillFnProviderAdapter, BillFnSubscription, BillFnUnlinkedWebhookEvent, BillFnVerifiedBillingState, BillingProviderName, SubscriptionStatus
} from '../types.js';
import { pauseStoreCall, rejectRead, setupRefundTest } from './refund-fixture.js';

const subject = { principalId: 'test-trial-account' };
const otherSubject = { principalId: 'test-other-account' };
const subscriptionId = 'test-provider-subscription';
const observedAt = '2026-12-01T12:00:00.000Z';
const later = '2026-12-01T13:00:00.000Z';
const older = '2026-12-01T11:00:00.000Z';
const last = '2026-12-01T14:00:00.000Z';

function observation(status: SubscriptionStatus, plan = 'basic'): BillFnVerifiedBillingState {
  return {
    subscriptionStatus: status,
    checkoutStatus: status === 'failed' || status === 'pending' ? status : 'succeeded',
    providerSubscriptionId: subscriptionId,
    raw: { product_id: `test-product-${plan}` }
  };
}

/** The provider's record with the checkout it names in its metadata. */
function naming(state: BillFnVerifiedBillingState, checkout: BillFnCheckoutSession): BillFnVerifiedBillingState {
  return { ...state, raw: { metadata: {
    billfn_checkout_session_id: checkout.checkoutSessionId, billfn_billing_account_id: checkout.billingAccountId
  }, ...state.raw } };
}

async function setup(managesTrials = true, providerName: BillingProviderName = 'dodo') {
  const { billfnConfig, db, rows, hooks } = await setupRefundTest([]);
  const base = billfnConfig.providers!.dodo!;
  const catalog: BillFnCatalog = {
    plans: ['basic', 'team'].map((planKey) => ({
      planKey, family: `test-family-${planKey}`, productKey: 'test-product', displayName: planKey, features: {}, limits: {},
      prices: [{
        provider: providerName, priceId: `test-price-${planKey}`, providerProductId: `test-product-${planKey}`,
        currency: 'USD', amount: 10, kind: 'subscription', interval: 'month', trialDays: 7
      }]
    }))
  };
  let event: BillFnParsedWebhookEvent;
  let verify = async () => observation('active');
  let synced = observation('active');
  let restored = observation('active');
  const createCheckout = vi.fn(base.createCheckout!);
  const track = vi.fn();
  const provider: BillFnProviderAdapter = {
    ...base,
    provider: providerName,
    capabilities: { ...base.capabilities, restorePurchases: true, syncSubscription: true, changeSubscription: true },
    createCheckout,
    async changeSubscription() { return { operationStatus: 'applied', billingState: synced }; },
    // As at Dodo, the record a checkout started repeats the metadata BillFn created that checkout with.
    verifyCheckout: async ({ checkoutSession }) => naming(await verify(), checkoutSession),
    async fetchSubscription() { return synced; },
    async restorePurchases() { return [restored]; },
    async parseWebhook() { return [event]; }
  };
  const server = (checkoutTrialOverride = managesTrials, plans = catalog.plans) => createBillFn({
    ...billfnConfig,
    catalog: { plans },
    metrics: { track },
    onEvent: async () => {},
    providers: { [providerName]: { ...provider, capabilities: { ...provider.capabilities, checkoutTrialOverride } } },
    now: () => new Date(observedAt)
  });
  const billfn = server();
  return {
    server, billfn, catalog, db, hooks, createCheckout, track,
    setVerification(next: () => Promise<BillFnVerifiedBillingState>) { verify = next; },
    setSync(state: BillFnVerifiedBillingState) { synced = state; },
    setRestore(state: BillFnVerifiedBillingState) { restored = state; },
    async checkout(planKey = 'basic', instance = billfn, account = subject) {
      const result = await instance.createCheckout({ subject: account, planKey, provider: providerName, interval: 'month' });
      if (!result.ok) throw new Error('expected checkout');
      return result.data;
    },
    verify(checkout: BillFnCheckoutSession, instance = billfn) {
      return instance.verifyCheckout({ subject, checkoutSessionId: checkout.checkoutSessionId });
    },
    restore(instance = billfn, planKey = 'basic', purchaseReference = subscriptionId) {
      return instance.restorePurchases({ subject, provider: providerName, planKey, purchaseReference });
    },
    async deliver(state: BillFnVerifiedBillingState, occurredAt: string, instance = billfn, checkoutReferenceId?: string,
      checkoutReferenceSource: 'provider' | 'metadata' = 'provider', type = 'subscription.updated') {
      event = { providerEventId: `test-event-${occurredAt}`, type, signatureVerified: true,
        occurredAt, billingState: state, raw: {},
        ...(checkoutReferenceId ? { checkoutReferenceId, checkoutReferenceSource } : {}) };
      expect((await instance.handleWebhook({ provider: providerName, rawBody: '{}', headers: new Headers() })).ok).toBe(true);
    },
    async sync(state: BillFnVerifiedBillingState) {
      synced = state;
      const [subscription] = await rows<BillFnSubscription>('subscriptions');
      if (!subscription) throw new Error('expected stored subscription');
      expect((await billfn.syncSubscription({ subject, subscriptionId: subscription.id })).ok).toBe(true);
    },
    lifecycleEvents: () => rows<BillFnLifecycleEventRecord>('lifecycleEvents'),
    checkouts: () => rows<BillFnCheckoutSession>('checkoutSessions'),
    unlinked: () => rows<BillFnUnlinkedWebhookEvent>('unlinkedWebhookEvents'),
    subscriptions: () => rows<BillFnSubscription>('subscriptions'),
    async seedStoredSubscription(patch: Partial<BillFnSubscription>) {
      const [subscription] = await rows<BillFnSubscription>('subscriptions');
      if (!subscription) throw new Error('expected stored subscription');
      await db.update({
        model: 'subscriptions', namespace: 'billfn',
        where: [{ field: 'id', operator: 'eq', value: subscription.id }],
        data: { ...patch, ...(patch.metadata && { metadata: { ...subscription.metadata, ...patch.metadata } }) }
      });
    },
    async consumed() {
      return (await rows<BillFnBillingEvent>('billingEvents')).filter((event) => event.type === 'subscription.trial_consumed');
    }
  };
}

function bind(env: Awaited<ReturnType<typeof setup>>, checkout: BillFnCheckoutSession, data: Partial<BillFnCheckoutSession>) {
  return env.db.update({
    model: 'checkoutSessions', namespace: 'billfn',
    where: [{ field: 'checkoutSessionId', operator: 'eq', value: checkout.checkoutSessionId }], data
  });
}

function failTrialOnce(env: Awaited<ReturnType<typeof setup>>) {
  let failures = 0;
  env.hooks.beforeCreate = (args) => {
    if (args.data?.type === 'subscription.trial_consumed' && failures++ === 0) throw new Error('test trial history write failure');
  };
}

describe('verified checkout trial history', () => {
  it.each([
    ['active', 'canceled'], ['grace', 'expired'], ['paused', 'failed'], ['trialing', 'pending']
  ] as const)('keeps a confirmed %s trial after %s', async (confirmed, ended) => {
    const env = await setup();
    const first = await env.checkout();
    expect(first.trialApplied).toBe(true);
    env.setVerification(async () => observation(confirmed));
    expect((await env.verify(first.checkoutSession)).ok).toBe(true);
    await env.deliver(observation(ended), later);
    expect(await env.subscriptions()).toMatchObject([{ status: ended }]);
    expect((await env.checkout()).trialApplied).toBe(false);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('still offers a trial after a failed first payment and expiry', async () => {
    const env = await setup();
    const first = await env.checkout();
    env.setVerification(async () => ({ ...observation('failed'), raw: { trial_period_days: 7 } }));
    expect((await env.verify(first.checkoutSession)).ok).toBe(true);
    expect((await env.checkout()).trialApplied).toBe(true);
    await env.deliver({ ...observation('expired'), raw: { trial_period_days: 7 } }, later);
    expect((await env.checkout()).trialApplied).toBe(true);
    expect(await env.consumed()).toEqual([]);
  });

  it('completes a failed checkout when a verified retry creates a replacement subscription', async () => {
    const env = await setup();
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => observation('failed'));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    const replacement = 'test-retried-subscription';
    await env.deliver({ ...observation('active'), providerSubscriptionId: replacement }, later,
      env.billfn, checkoutSession.providerCheckoutId);
    expect(await env.checkouts()).toMatchObject([{ status: 'succeeded', providerSubscriptionId: replacement }]);
    expect(await env.lifecycleEvents()).toContainEqual(expect.objectContaining({ type: 'checkout.completed' }));
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout()).trialApplied).toBe(false);
  });

  it('keeps the original family when a trialing subscription changes plan', async () => {
    const env = await setup();
    const first = await env.checkout();
    env.setVerification(async () => observation('trialing'));
    await env.verify(first.checkoutSession);
    await env.deliver(observation('trialing', 'team'), later);
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'team', status: 'trialing' }]);
    expect((await env.checkout()).trialApplied).toBe(false);
    expect((await env.checkout('team')).trialApplied).toBe(true);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('records a late trial for a retired product without moving the subscription', async () => {
    const env = await setup();
    const first = await env.checkout();
    env.setVerification(async () => observation('failed'));
    await env.verify(first.checkoutSession);
    await env.deliver(observation('canceled'), later);
    const before = await env.subscriptions();
    const retired = env.server(true, env.catalog.plans.filter((plan) => plan.planKey !== 'basic'));
    await env.deliver(naming(observation('trialing'), first.checkoutSession), older, retired);
    expect(await env.subscriptions()).toEqual(before);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('records the trial of an open checkout whose price left the catalog when the delivery fails', async () => {
    const env = await setup();
    const { checkoutSession } = await env.checkout();
    const retired = env.server(true, env.catalog.plans.filter((plan) => plan.planKey !== 'basic'));
    await expect(env.deliver(observation('active'), later, retired, checkoutSession.providerCheckoutId))
      .rejects.toThrow('Plan not found: basic');
    expect(await env.subscriptions()).toEqual([]);
    expect(await env.checkouts()).toMatchObject([{ status: 'requires_action' }]);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it.each([
    ['its own account', 1], ['another account', 0]
  ] as const)('gives the record of a purchase whose price left the catalog to the trial history for a checkout of %s', async (owner, count) => {
    const env = await setup();
    const own = (await env.checkout()).checkoutSession;
    const named = count ? own : (await env.checkout('basic', env.billfn, otherSubject)).checkoutSession;
    const state = naming(observation('active'), named);
    const retired = env.server(true, env.catalog.plans.filter((plan) => plan.planKey !== 'basic'));
    await env.deliver({ ...state, raw: { ...state.raw, metadata: {
      billfn_checkout_session_id: named.checkoutSessionId, billfn_billing_account_id: own.billingAccountId
    } } }, later, retired, named.checkoutSessionId, 'metadata');
    expect(await env.subscriptions()).toEqual([]);
    expect(await env.unlinked()).toMatchObject([{ status: 'unlinked', reason: 'price_not_found' }]);
    expect(await env.consumed()).toHaveLength(count);
  });

  it('saves a stored pause and keeps its event until its trial can be written', async () => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    const retired = env.server(true, env.catalog.plans.filter((plan) => plan.planKey !== 'basic'));
    await env.deliver(observation('paused'), last, retired, checkoutSession.checkoutSessionId, 'metadata');
    expect(await env.unlinked()).toMatchObject([{ status: 'unlinked' }]);
    expect(await env.consumed()).toEqual([]);
    failTrialOnce(env);
    env.setRestore(observation('active'));
    await expect(env.restore()).rejects.toThrow('test trial history write failure');
    expect(await env.subscriptions()).toMatchObject([{ status: 'paused' }]);
    expect(await env.unlinked()).toMatchObject([{ status: 'unlinked', error: 'test trial history write failure' }]);
    expect((await env.restore()).ok).toBe(true);
    expect(await env.subscriptions()).toMatchObject([{ status: 'paused' }]);
    expect(await env.unlinked()).not.toMatchObject([{ status: 'unlinked' }]);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it.each(['known', 'new'] as const)('saves a delivered pause of a %s subscription and refuses it until its trial can be written', async (row) => {
    const env = await setup();
    const { checkoutSession } = await env.checkout();
    if (row === 'known') {
      env.setVerification(async () => observation('failed'));
      expect((await env.verify(checkoutSession)).ok).toBe(true);
    }
    failTrialOnce(env);
    const deliver = () => env.deliver(naming(observation('paused'), checkoutSession), later);
    await expect(deliver()).rejects.toThrow('test trial history write failure');
    expect(await env.subscriptions()).toMatchObject([{ status: 'paused' }]);
    await deliver();
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('saves a verified pause and fails the verification until its trial can be written', async () => {
    const env = await setup();
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => observation('paused'));
    failTrialOnce(env);
    await expect(env.verify(checkoutSession)).rejects.toThrow('test trial history write failure');
    expect(await env.subscriptions()).toMatchObject([{ status: 'paused' }]);
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('records the trial of a late renewal when the price of a scheduled change left the catalog', async () => {
    const env = await setup();
    const { checkoutSession } = await env.checkout();
    env.setRestore(observation('pending', 'team'));
    expect((await env.restore(env.billfn, 'team')).ok).toBe(true);
    const before = await env.subscriptions();
    await env.db.create({ model: 'subscriptionChangeRequests', namespace: 'billfn', data: {
      id: 'test-change-request', subscriptionId: before[0]?.id, billingAccountId: checkoutSession.billingAccountId,
      provider: 'dodo', currentPriceId: 'test-price-team', targetPriceId: 'test-price-basic', effectiveAt: 'next_renewal',
      status: 'applied', createdAt: observedAt, updatedAt: observedAt
    } });
    const retired = env.server(true, env.catalog.plans.filter((plan) => plan.planKey !== 'basic'));
    await expect(env.deliver(naming(observation('active'), checkoutSession), older, retired, undefined, undefined, 'subscription.renewed'))
      .rejects.toThrow('No configured price found for test-price-basic');
    expect(await env.subscriptions()).toEqual(before);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('applies the newer plan of an older paused event although its trial could not be written', async () => {
    const env = await setup();
    const own = (await env.checkout('basic', env.server(false))).checkoutSession;
    env.setVerification(async () => observation('active'));
    expect((await env.verify(own)).ok).toBe(true);
    const { checkoutSession } = await env.checkout('team');
    await env.deliver({ ...observation('canceled'), raw: {} }, last);
    failTrialOnce(env);
    const deliver = () => env.deliver(naming(observation('paused', 'team'), checkoutSession), later);
    await expect(deliver()).rejects.toThrow('test trial history write failure');
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'team', status: 'canceled' }]);
    await deliver();
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-team' } }]);
  });

  it('delivers an older paused event again when its trial could not be written', async () => {
    const env = await setup();
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => observation('failed'));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    await env.deliver(observation('canceled'), last);
    failTrialOnce(env);
    const deliver = () => env.deliver(naming(observation('paused'), checkoutSession), later);
    await expect(deliver()).rejects.toThrow('test trial history write failure');
    await deliver();
    expect(await env.subscriptions()).toMatchObject([{ status: 'canceled' }]);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('records a superseded live trial read without moving the subscription', async () => {
    const env = await setup();
    const first = await env.checkout();
    env.setVerification(async () => observation('failed'));
    await env.verify(first.checkoutSession);
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    env.setVerification(async () => {
      reading.resolve();
      await release.promise;
      return observation('trialing');
    });
    const verification = env.verify(first.checkoutSession);
    let before: BillFnSubscription[];
    try {
      await reading.promise;
      await env.deliver(observation('canceled'), later);
      before = await env.subscriptions();
    } finally {
      release.resolve();
      await verification;
    }
    expect(await env.subscriptions()).toEqual(before);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it.each([
    ['a Dodo trial whose checkout has no offer', 'dodo', true, { ...observation('active'), raw: { product_id: 'test-product-basic', trial_period_days: 7 } }],
    ['a Dodo trial without a checkout', 'dodo', false, { ...observation('active'), raw: { product_id: 'test-product-basic', trial_period_days: 7 } }],
    ['a trialing state whose checkout has no offer', 'stripe', true, observation('trialing')],
    ['a trialing state without a checkout', 'stripe', false, observation('trialing')]
  ] as const)('writes only a metric for %s', async (_case, name, hasCheckout, state) => {
    const env = await setup(false, name);
    if (hasCheckout) {
      const { checkoutSession, trialApplied } = await env.checkout();
      expect(trialApplied).toBe(false);
      env.setVerification(async () => state);
      expect((await env.verify(checkoutSession)).ok).toBe(true);
    } else {
      env.setRestore(state);
      expect((await env.restore()).ok).toBe(true);
    }
    expect(env.track).toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: name });
    await env.deliver({ ...state, subscriptionStatus: 'canceled' }, later);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout('basic', env.server(true))).trialApplied).toBe(true);
  });

  it('waits for the product before recording a trial without emitting a metric for the payment', async () => {
    const env = await setup();
    const { checkoutSession } = await env.checkout();
    const payment = naming({ ...observation('active'), raw: { checkout_session_id: checkoutSession.providerCheckoutId } }, checkoutSession);
    await env.deliver(payment, observedAt, env.billfn, checkoutSession.providerCheckoutId);
    expect(await env.subscriptions()).toMatchObject([{ status: 'active', providerSubscriptionId: subscriptionId }]);
    expect(await env.consumed()).toEqual([]);
    expect(env.track).not.toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: 'dodo' });

    await env.deliver(naming(observation('active'), checkoutSession), later);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it.each([
    { scenario: 'unbound checkout' },
    { scenario: 'unmatched charge', unmatchedCharge: true },
    { scenario: 'retired price', retired: true },
    { scenario: 'family-only offer and current price', familyOnly: true },
    { scenario: 'family-only offer and retired price', familyOnly: true, retired: true }
  ])('checks a late verified Dodo offer with $scenario', async ({ unmatchedCharge, retired, familyOnly }) => {
    const env = await setup();
    if (unmatchedCharge) {
      const createCheckout = env.createCheckout.getMockImplementation()!;
      env.createCheckout.mockImplementation(async (input) => ({
        ...await createCheckout(input), providerChargeId: 'test-checkout-charge'
      }));
    }
    const { checkoutSession } = await env.checkout();
    if (unmatchedCharge) expect(checkoutSession.providerChargeId).toBe('test-checkout-charge');
    if (familyOnly) {
      await env.db.update({
        model: 'billingEvents', namespace: 'billfn',
        where: [{ field: 'id', operator: 'eq', value: `trial_offer_${checkoutSession.checkoutSessionId}` }],
        data: { payload: { family: 'test-family-basic' } }
      });
    }
    env.setRestore(observation('pending', 'team'));
    expect((await env.restore(env.billfn, 'team')).ok).toBe(true);
    const dodoTrial = (plan: string): BillFnVerifiedBillingState => ({ ...observation('active', plan), raw: {
      product_id: `test-product-${plan}`, trial_period_days: 7,
      metadata: {
        billfn_checkout_session_id: checkoutSession.checkoutSessionId,
        billfn_billing_account_id: checkoutSession.billingAccountId
      }
    } });
    await env.deliver(dodoTrial('team'), later);
    const before = await env.subscriptions();
    expect(before).toMatchObject([{ planKey: 'team', status: 'active' }]);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout('team')).trialApplied).toBe(true);

    const delivery = retired ? env.server(true, env.catalog.plans.filter((plan) => plan.planKey === 'team')) : env.billfn;
    env.track.mockClear();
    await env.deliver(dodoTrial('basic'), older, delivery);
    expect(await env.subscriptions()).toEqual(before);
    const unverifiable = Boolean(familyOnly);
    if (unverifiable) {
      expect(await env.consumed()).toEqual([]);
      expect(env.track).toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: 'dodo' });
    } else {
      expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    }
    expect((await env.checkout('basic')).trialApplied).toBe(unverifiable);
    expect((await env.checkout('team')).trialApplied).toBe(true);
  });

  it('records a confirmed checkout when a custom adapter identifies it by a charge', async () => {
    const env = await setup(true, 'stripe');
    const started = await env.checkout();
    env.setVerification(async () => ({
      ...observation('active'), providerSubscriptionId: undefined, providerChargeId: 'test-first-charge'
    }));
    expect((await env.verify(started.checkoutSession)).ok).toBe(true);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('uses provider evidence even when stored checkout metadata claims a trial', async () => {
    const env = await setup(false);
    const started = await env.billfn.createCheckout({
      subject, planKey: 'basic', provider: 'dodo', metadata: { trialApplied: true, trial_period_days: 7 }
    });
    if (!started.ok) throw new Error('expected checkout');
    expect((await env.verify(started.data.checkoutSession)).ok).toBe(true);
    expect((await env.checkout('basic', env.server(true))).trialApplied).toBe(true);
    expect(await env.consumed()).toEqual([]);
  });

  it.each([
    ['ignores', 'another account'], ['ignores', 'another provider'], ['records the trial of', 'another subscription']
  ] as const)(
    '%s a checkout of %s that the restored record names', async (outcome, mismatch) => {
      const env = await setup();
      await env.checkout(); // Ensure the restoring account exists.
      const candidate = (await env.checkout('team', env.billfn, mismatch === 'another account' ? otherSubject : subject)).checkoutSession;
      if (mismatch !== 'another account') {
        await env.db.update({
          model: 'checkoutSessions', namespace: 'billfn',
          where: [{ field: 'checkoutSessionId', operator: 'eq', value: candidate.checkoutSessionId }],
          data: mismatch === 'another provider' ? { provider: 'stripe' } : { providerSubscriptionId: 'test-other-subscription' }
        });
      }
      env.setRestore({ ...observation('active', 'team'), raw: {
        product_id: 'test-product-team', trial_period_days: 7,
        metadata: { billfn_checkout_session_id: candidate.checkoutSessionId, billfn_billing_account_id: candidate.billingAccountId }
      } });
      expect((await env.restore(env.billfn, 'team')).ok).toBe(true);
      expect((await env.restore(env.billfn, 'team')).ok).toBe(true);
      expect(await env.consumed()).toMatchObject(outcome === 'ignores' ? [] : [{ payload: { family: 'test-family-team' } }]);
    }
  );

  it.each([
    ['basic', 'subscription'], ['team', 'subscription'], ['basic', 'charge'], ['team', 'charge']
  ] as const)('checks the verified %s product before completing a named Team checkout by %s', async (plan, reference) => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout('team');
    const state = naming(observation('active', plan), checkoutSession);
    env.setRestore(reference === 'charge'
      ? { ...state, providerSubscriptionId: undefined, providerChargeId: 'test-first-charge' }
      : state);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await env.restore(env.billfn, 'team', checkoutSession.checkoutSessionId)).ok).toBe(true);
    }
    const [restored] = await env.subscriptions();
    const matched = plan === 'team';
    expect(restored?.providerCheckoutId).toBe(matched ? checkoutSession.providerCheckoutId : undefined);
    expect(await env.checkouts()).toMatchObject([{ status: matched ? 'succeeded' : 'requires_action' }]);
    expect((await env.lifecycleEvents()).filter(({ type }) => type === 'checkout.completed')).toHaveLength(matched ? 1 : 0);
    expect(await env.consumed()).toMatchObject(matched ? [{ payload: { family: 'test-family-team' } }] : []);
    expect((await env.checkout('team')).trialApplied).toBe(!matched);
  });

  it('uses a checkout reference supplied by the verified Dodo subscription', async () => {
    const env = await setup();
    const { checkoutSession } = await env.checkout();
    const state = observation('active');
    env.setRestore({ ...state, raw: { ...state.raw, checkout_session_id: checkoutSession.providerCheckoutId } });
    expect((await env.restore(env.billfn, 'basic', checkoutSession.checkoutSessionId)).ok).toBe(true);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it.each([
    ['dodo', 'subscription', true], ['stripe', 'subscription', true], ['stripe', 'charge', true],
    ['dodo', 'subscription', false], ['stripe', 'subscription', false], ['stripe', 'charge', false]
  ] as const)('completes a failed %s checkout on restore after a first attempt by %s only when the record names it: %s', async (name, reference, named) => {
    const env = await setup(true, name);
    const { checkoutSession } = await env.checkout();
    const bought = (status: SubscriptionStatus, id: string) => ({ ...observation(status),
      ...(reference === 'charge' ? { providerSubscriptionId: undefined, providerChargeId: id } : { providerSubscriptionId: id }) });
    env.setVerification(async () => bought('failed', 'test-first-attempt'));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    const paid = bought('active', 'test-second-attempt');
    env.setRestore(named ? { ...paid, raw: { ...paid.raw, checkout_session_id: checkoutSession.providerCheckoutId } } : paid);
    expect((await env.restore(env.billfn, 'basic', checkoutSession.providerCheckoutId)).ok).toBe(true);
    expect(await env.checkouts()).toMatchObject([{ status: named ? 'succeeded' : 'failed' }]);
    expect((await env.lifecycleEvents()).filter(({ type }) => type === 'checkout.completed')).toHaveLength(named ? 1 : 0);
    expect(await env.consumed()).toHaveLength(named ? 1 : 0);
  });

  it('completes a matching one-time checkout on restore without recording a trial', async () => {
    const env = await setup(false, 'stripe');
    const [basic] = env.catalog.plans;
    const [price] = basic.prices;
    const oneTime = env.server(false, [{ ...basic, prices: [{ ...price, kind: 'one_time', trialDays: undefined }] }]);
    const { checkoutSession } = await env.checkout('basic', oneTime);
    const charge = 'test-one-time-charge';
    env.setRestore({ ...observation('active'), providerSubscriptionId: undefined, providerChargeId: charge });
    expect((await env.restore(oneTime, 'basic', checkoutSession.checkoutSessionId)).ok).toBe(true);
    expect(await env.checkouts()).toMatchObject([{ status: 'succeeded', providerChargeId: charge }]);
    expect(await env.lifecycleEvents()).toContainEqual(expect.objectContaining({ type: 'checkout.completed' }));

    env.setRestore({ ...observation('active'), providerSubscriptionId: undefined, providerChargeId: 'test-other-one-time-charge' });
    expect((await env.restore(oneTime, 'basic', checkoutSession.checkoutSessionId)).ok).toBe(true);
    expect(await env.checkouts()).toMatchObject([{ status: 'succeeded', providerChargeId: charge }]);
    expect(await env.consumed()).toEqual([]);
  });

  it.each([
    ['is retired', 'other'], ['now has another product', 'next']
  ])('recognizes a late trial in a custom adapter by the product stored with the offer when its price %s', async (change, foreign) => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    env.setRestore(observation('pending', 'team'));
    expect((await env.restore(env.billfn, 'team')).ok).toBe(true);
    await env.deliver(observation('canceled', 'team'), later);
    const before = await env.subscriptions();
    const [basic, team] = env.catalog.plans;
    const next = { ...basic, prices: basic.prices.map((price) => ({ ...price, providerProductId: 'test-product-next' })) };
    const changed = env.server(true, change === 'is retired' ? [team] : [next, team]);
    const hint = checkoutSession.checkoutSessionId;
    await env.deliver(observation('trialing', foreign), '2026-12-01T10:00:00.000Z', changed, hint, 'metadata');
    expect(await env.consumed()).toEqual([]);
    await env.deliver({ ...observation('trialing'), providerProductId: 'test-product-basic', raw: {} }, older, changed, hint, 'metadata');
    expect(await env.subscriptions()).toEqual(before);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout()).trialApplied).toBe(false);
    expect((await env.checkout('team')).trialApplied).toBe(true);
  });

  it.each(['dodo', 'stripe'] as const)('records the trial of a failed checkout once another %s subscription names it in its metadata', async (name) => {
    const env = await setup(true, name);
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => observation('failed'));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    expect(await env.consumed()).toEqual([]);
    const other = { ...observation('active'), providerSubscriptionId: 'test-other-subscription' };
    await env.deliver(other, later, env.billfn, checkoutSession.checkoutSessionId, 'metadata');
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    await env.deliver(other, last, env.billfn, checkoutSession.providerCheckoutId);
    expect(await env.consumed()).toHaveLength(1);
    expect((await env.checkout()).trialApplied).toBe(false);
  });

  it.each([
    ['charge', { providerSubscriptionId: undefined, providerChargeId: 'test-first-charge' }, { providerChargeId: 'test-second-charge' }],
    ['subscription', {}, { providerSubscriptionId: 'test-second-subscription' }]
  ])('keeps the family of a trial when the provider replaces its %s reference', async (_kind, first, second) => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => ({ ...observation('trialing'), ...first }));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    await env.sync({ ...observation('trialing', 'team'), ...first, ...second });
    await env.deliver({ ...observation('active', 'team'), ...first, ...second }, later);
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'team', status: 'active', ...second }]);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout()).trialApplied).toBe(false);
    expect((await env.checkout('team')).trialApplied).toBe(true);
  });

  it.each([
    ['charge', { providerSubscriptionId: undefined, providerChargeId: 'test-first-charge' }, { providerChargeId: 'test-second-charge' }],
    ['subscription', {}, { providerSubscriptionId: 'test-second-subscription' }]
  ])('records the offered trial once when its %s reference was replaced before', async (_kind, first, second) => {
    const env = await setup(true, 'stripe');
    env.createCheckout.mockImplementation(async () => ({ status: 'requires_action' }));
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => ({ ...observation('pending'), ...first }));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    await env.sync({ ...observation('pending'), ...first, ...second });
    expect(await env.consumed()).toEqual([]);
    for (const occurredAt of [later, '2026-12-01T14:00:00.000Z']) {
      await env.deliver(naming({ ...observation('active'), ...first, ...second }, checkoutSession), occurredAt);
    }
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout()).trialApplied).toBe(false);
    expect((await env.checkout('team')).trialApplied).toBe(true);
  });

  it.each(['active', 'trialing'] as const)('does not apply a %s state while the offer of its checkout cannot be read', async (status) => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => observation('failed'));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    // A trial the record itself shows is at stake even after the catalog price lost its trial.
    const instance = status === 'active' ? env.billfn : env.server(true, env.catalog.plans.map((plan) =>
      ({ ...plan, prices: plan.prices.map((price) => ({ ...price, trialDays: undefined })) })));
    env.hooks.afterFindOne = (args) => {
      if (args.model === 'billingEvents' && JSON.stringify(args.where).includes('trial_offer_')) throw new Error('test offer read failure');
    };
    const state = naming(observation(status), checkoutSession);
    await expect(env.deliver(state, later, instance)).rejects.toThrow('test offer read failure');
    expect(await env.subscriptions()).toMatchObject([{ status: 'failed' }]);
    expect(await env.consumed()).toEqual([]);
    env.hooks.afterFindOne = undefined;
    await env.deliver(state, later, instance);
    expect(await env.subscriptions()).toMatchObject([{ status }]);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it.each([['applies', 'without'], ['does not apply', 'with']] as const)(
    '%s an active state of a price %s a trial while billing events cannot be read', async (outcome) => {
      const applies = outcome === 'applies';
      const env = await setup(false, 'stripe');
      const instance = env.server(false, env.catalog.plans.map((plan) =>
        ({ ...plan, prices: plan.prices.map((price) => ({ ...price, trialDays: applies ? undefined : 7 })) })));
      const { checkoutSession } = await env.checkout('basic', instance);
      env.setVerification(async () => observation('failed'));
      expect((await env.verify(checkoutSession, instance)).ok).toBe(true);
      const failure = new Error('test history read failure');
      rejectRead(env, 'billingEvents', failure);
      const delivery = env.deliver(observation('active'), later, instance, checkoutSession.checkoutSessionId, 'metadata');
      if (applies) await delivery;
      else await expect(delivery).rejects.toThrow(failure.message);
      env.hooks.afterFindOne = undefined;
      expect(await env.subscriptions()).toMatchObject([{ status: applies ? 'active' : 'failed' }]);
      expect(await env.consumed()).toEqual([]);
    }
  );

  it('records the offer of a checkout that the event of a new subscription names', async () => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    await bind(env, checkoutSession, { status: 'failed', providerSubscriptionId: 'test-other-subscription' });
    await env.deliver(observation('active'), older, env.billfn, checkoutSession.checkoutSessionId, 'metadata');
    expect(await env.subscriptions()).toMatchObject([{ providerSubscriptionId: subscriptionId, status: 'active' }]);
    expect(await env.checkouts()).toMatchObject([{ providerSubscriptionId: subscriptionId }]);
    await env.deliver(observation('active'), later);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout()).trialApplied).toBe(false);
  });

  it('does not count the offer of a checkout that only BillFn bound to a subscription', async () => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    env.setRestore(observation('active'));
    expect((await env.restore(env.billfn, 'basic', checkoutSession.checkoutSessionId)).ok).toBe(true);
    // BillFn wrote both references because the caller named the checkout. No record of the provider names it.
    expect(await env.checkouts()).toMatchObject([{ status: 'succeeded', providerSubscriptionId: subscriptionId }]);
    expect(await env.subscriptions()).toMatchObject([{ providerCheckoutId: checkoutSession.providerCheckoutId }]);
    await env.deliver(observation('trialing'), later);
    expect(env.track).toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: 'stripe' });
    await env.sync(observation('active'));
    await env.deliver(observation('active'), last);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
  });

  it.each([true, false])('replays a stored webhook whose checkout reference was dropped, also named by its own record: %s', async (named) => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    const retired = env.server(true, env.catalog.plans.filter((plan) => plan.planKey !== 'basic'));
    const state = observation('trialing');
    await env.deliver(named ? naming(state, checkoutSession) : state, older, retired, checkoutSession.checkoutSessionId, 'metadata');
    expect(await env.subscriptions()).toEqual([]);
    env.setRestore(observation('pending', 'team'));
    expect((await env.restore(retired, 'team')).ok).toBe(true);
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'team', status: 'pending' }]);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('does not count a trial of a subscription created from metadata when its checkout offered another product', async () => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    const state = observation('trialing', 'team');
    await env.deliver({ ...state, raw: { ...state.raw, metadata: { billfn_billing_account_id: checkoutSession.billingAccountId } } },
      later, env.billfn, checkoutSession.checkoutSessionId, 'metadata');
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'team', status: 'trialing' }]);
    expect(await env.checkouts()).toMatchObject([{ status: 'requires_action' }]);
    expect(await env.consumed()).toEqual([]);
    expect(env.track).toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: 'stripe' });
  });

  it('writes one consumption event when separate processes confirm the same trial concurrently', async () => {
    const env = await setup();
    const first = await env.checkout();
    env.setVerification(async () => observation('failed'));
    await env.verify(first.checkoutSession);
    env.setVerification(async () => observation('active'));
    const gate = pauseStoreCall((args) => args.model === 'billingEvents' && args.data?.type === 'subscription.trial_consumed');
    env.hooks.beforeCreate = gate.hook;
    await gate.around(() => env.verify(first.checkoutSession), async () => {
      expect((await env.verify(first.checkoutSession, env.server())).ok).toBe(true);
    });
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });
});

describe('trials that one provider record does not prove', () => {
  it('does not count an abandoned checkout that a restore names for a subscription with its own checkout', async () => {
    const env = await setup(true, 'stripe');
    const own = (await env.checkout('basic', env.server(false))).checkoutSession;
    env.setVerification(async () => naming(observation('active'), own));
    expect((await env.verify(own)).ok).toBe(true);
    const abandoned = await env.checkout();
    expect(abandoned.trialApplied).toBe(true);
    env.setRestore(naming(observation('active'), own));
    expect((await env.restore(env.billfn, 'basic', abandoned.checkoutSession.checkoutSessionId)).ok).toBe(true);
    await env.deliver(naming(observation('active'), own), later);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
  });

  it('does not count a trial for the new plan when reading its history fails during a plan change', async () => {
    const env = await setup(false, 'stripe');
    env.setRestore({ ...observation('active'), raw: {} });
    expect((await env.restore()).ok).toBe(true);
    await env.seedStoredSubscription({ status: 'trialing' });
    env.setSync(observation('trialing', 'team'));
    let failures = 0;
    env.hooks.afterFindMany = (args) => {
      if (args.model === 'checkoutSessions' && args.orderBy && failures++ === 0) throw new Error('test trial checkout read failure');
    };
    const upgraded = env.server(true);
    expect((await upgraded.changeSubscription({ subject, targetPriceId: 'test-price-team' })).ok).toBe(true);
    env.hooks.afterFindMany = undefined;
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'team', status: 'trialing' }]);
    await env.deliver(observation('active', 'team'), later, upgraded);
    expect(await env.consumed()).not.toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ family: 'test-family-team' }) }));
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(true);
  });

  it('does not count an offer of another product after writing its history failed once', async () => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    const [basic, team] = env.catalog.plans;
    const changed = env.server(true, [
      { ...basic, prices: basic.prices.map((price) => ({ ...price, providerProductId: 'test-product-next' })) }, team
    ]);
    let failures = 0;
    env.hooks.beforeCreate = (args) => {
      if (args.model === 'billingEvents' && failures++ === 0) throw new Error('test trial history write failure');
    };
    const state = naming(observation('active', 'next'), checkoutSession);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await env.deliver(state, later, changed, checkoutSession.providerCheckoutId).catch(() => undefined);
    }
    env.hooks.beforeCreate = undefined;
    await env.deliver(state, last, changed, checkoutSession.providerCheckoutId);
    expect(await env.subscriptions()).toMatchObject([{ status: 'active' }]);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
  });

  it('does not match a replaced subscription reference with the charge of another checkout', async () => {
    const env = await setup(true, 'stripe');
    env.setRestore(observation('pending'));
    expect((await env.restore()).ok).toBe(true);
    const replaced = { ...observation('pending'), providerSubscriptionId: 'test-second-subscription' };
    await env.sync(replaced);
    const other = (await env.checkout()).checkoutSession;
    await bind(env, other, { providerChargeId: subscriptionId });
    await env.deliver({ ...replaced, subscriptionStatus: 'active', checkoutStatus: 'succeeded' }, later);
    expect(await env.subscriptions()).toMatchObject([{ status: 'active', providerSubscriptionId: 'test-second-subscription' }]);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
  });

  it('does not count an offer that kept no product once its price is retired', async () => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => naming(observation('failed'), checkoutSession));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    await env.db.update({
      model: 'billingEvents', namespace: 'billfn',
      where: [{ field: 'id', operator: 'eq', value: `trial_offer_${checkoutSession.checkoutSessionId}` }],
      data: { payload: { family: 'test-family-basic' } }
    });
    await env.deliver(observation('canceled'), later);
    await env.deliver(naming(observation('trialing'), checkoutSession), older, env.server(true, env.catalog.plans.slice(1)));
    expect(await env.consumed()).toEqual([]);
    expect(env.track).toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: 'stripe' });
    expect((await env.checkout()).trialApplied).toBe(true);
  });

  it('does not count the offer of a checkout that verifies as another product', async () => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    const [basic, team] = env.catalog.plans;
    const changed = env.server(true, [
      { ...basic, prices: basic.prices.map((price) => ({ ...price, providerProductId: 'test-product-next' })) }, team
    ]);
    env.setVerification(async () => naming(observation('active', 'next'), checkoutSession));
    expect((await env.verify(checkoutSession, changed)).ok).toBe(true);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
  });

  it.each([true, false])('does not take a price ID that equals the offered product for that product, raw product given: %s', async (raw) => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    const [basic, team] = env.catalog.plans;
    const changed = env.server(true, [
      basic, { ...team, prices: team.prices.map((price) => ({ ...price, priceId: 'test-product-basic' })) }
    ]);
    await env.deliver({
      ...observation('active'), providerProductId: 'test-product-basic', raw: raw ? { product_id: 'test-product-basic' } : {}
    }, later, changed, checkoutSession.providerCheckoutId);
    expect(await env.subscriptions()).toHaveLength(1);
    expect(await env.consumed()).toHaveLength(raw ? 1 : 0);
  });

  it('does not count the stored plan when a trial without an offer names a retired product', async () => {
    const env = await setup(false, 'stripe');
    expect((await env.restore()).ok).toBe(true);
    await env.deliver(observation('trialing', 'retired'), later);
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'basic', status: 'trialing' }]);
    await env.deliver(observation('canceled', 'retired'), last);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout('basic', env.server(true))).trialApplied).toBe(true);
  });

  it('records nothing for either account when a record names a checkout of another account', async () => {
    const env = await setup(true, 'stripe');
    const own = (await env.checkout('basic', env.server(false))).checkoutSession;
    env.setVerification(async () => naming(observation('active'), own));
    expect((await env.verify(own)).ok).toBe(true);
    const foreign = (await env.checkout('basic', env.billfn, otherSubject)).checkoutSession;
    expect(foreign.billingAccountId).not.toBe(own.billingAccountId);
    await env.deliver(naming(observation('active'), foreign), later, env.billfn, foreign.checkoutSessionId, 'metadata');
    await env.deliver(observation('active'), last, env.billfn, foreign.providerCheckoutId);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
    expect((await env.checkout('basic', env.billfn, otherSubject)).trialApplied).toBe(true);
  });
});

describe('a checkout named by the ID the provider gave it', () => {
  it.each(['event', 'record'] as const)('is found by the %s although a checkout of another account has that ID in BillFn', async (source) => {
    const env = await setup(true, 'stripe');
    const own = (await env.checkout()).checkoutSession;
    env.setVerification(async () => observation('failed'));
    expect((await env.verify(own)).ok).toBe(true);
    const foreign = (await env.checkout('basic', env.billfn, otherSubject)).checkoutSession;
    const native = 'test-native-checkout';
    await bind(env, own, { providerCheckoutId: native });
    await bind(env, foreign, { checkoutSessionId: native });
    const state = observation('active');
    if (source === 'event') await env.deliver(state, later, env.billfn, native);
    else await env.deliver({ ...state, raw: { ...state.raw, checkout_session_id: native } }, later);
    expect(await env.consumed()).toMatchObject([
      { billingAccountId: own.billingAccountId, payload: { checkoutSessionId: own.checkoutSessionId } }
    ]);
  });
});

// The provider's record names, in its metadata, a checkout that already belongs to another purchase.
describe('trials that one provider record proves by the checkout it names', () => {
  it('records one trial when the first payment fails and the customer pays again through the same link', async () => {
    const env = await setup();
    const { checkoutSession, trialApplied } = await env.checkout();
    expect(trialApplied).toBe(true);
    const buy = (status: SubscriptionStatus, providerSubscriptionId: string, occurredAt: string) => env.deliver(
      naming({ ...observation(status), providerSubscriptionId }, checkoutSession), occurredAt,
      env.billfn, checkoutSession.checkoutSessionId, 'metadata'
    );
    await buy('failed', 'test-first-purchase', older);
    expect(await env.consumed()).toEqual([]);
    await buy('active', 'test-second-purchase', later);
    await buy('active', 'test-second-purchase', last);
    await buy('canceled', 'test-second-purchase', '2026-12-01T15:00:00.000Z');
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout()).trialApplied).toBe(false);
    expect((await env.checkout('team')).trialApplied).toBe(true);
  });

  it('records the trial of a second purchase through the same link that is first seen paused', async () => {
    const env = await setup();
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => observation('failed'));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    const before = await env.subscriptions();
    await env.deliver({ ...observation('paused'), providerSubscriptionId: 'test-second-purchase' }, later,
      env.billfn, checkoutSession.checkoutSessionId, 'metadata');
    expect(await env.subscriptions()).toEqual(before);
    expect(await env.consumed()).toMatchObject([{ payload: { providerSubscriptionId: 'test-second-purchase' } }]);
  });

  it.each([
    ['a row known only by its charge', { status: 'failed', providerChargeId: 'test-first-charge' }, false],
    ['another subscription', { status: 'failed', providerSubscriptionId: 'test-other-subscription' }, false],
    ['another subscription, after a failed history write', { status: 'failed', providerSubscriptionId: 'test-other-subscription' }, true]
  ] as const)('records the offer of a checkout that belongs to %s', async (_owner, owner, failsOnce) => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    if ('providerChargeId' in owner) {
      env.setVerification(async () => ({
        ...observation('failed'), providerSubscriptionId: undefined, providerChargeId: owner.providerChargeId
      }));
      expect((await env.verify(checkoutSession)).ok).toBe(true);
    } else {
      await bind(env, checkoutSession, owner);
    }
    if (failsOnce) failTrialOnce(env);
    const deliver = (status: SubscriptionStatus, occurredAt: string) => env.deliver(
      naming({ ...observation(status), providerChargeId: 'test-second-charge' }, checkoutSession), occurredAt,
      env.billfn, checkoutSession.checkoutSessionId, 'metadata'
    );
    await deliver(failsOnce ? 'failed' : 'active', later);
    // The event whose history cannot be written is refused, so the provider delivers it again.
    if (failsOnce) await expect(deliver('active', last)).rejects.toThrow('test trial history write failure');
    await deliver('active', last);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout()).trialApplied).toBe(false);
  });

  it('records the offer of a second checkout that a subscription with its own checkout names', async () => {
    const env = await setup(true, 'stripe');
    const own = (await env.checkout('basic', env.server(false))).checkoutSession;
    env.setVerification(async () => naming(observation('active'), own));
    expect((await env.verify(own)).ok).toBe(true);
    const second = (await env.checkout()).checkoutSession;
    await bind(env, second, { status: 'failed', providerSubscriptionId: 'test-other-subscription' });
    for (const occurredAt of [later, last]) {
      await env.deliver(naming(observation('active'), second), occurredAt, env.billfn, second.checkoutSessionId, 'metadata');
    }
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout()).trialApplied).toBe(false);
  });
});

describe('a stored subscription in a trial', () => {
  it.each([{ status: 'trialing' }, { trialEnd: later }] as const)('blocks a further trial for its present plan without a lasting record: %j', async (stored) => {
    const env = await setup(false, 'stripe');
    expect((await env.restore()).ok).toBe(true);
    await env.seedStoredSubscription(stored);
    const upgraded = env.server(true);
    expect((await env.checkout('basic', upgraded)).trialApplied).toBe(false);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(true);
    await env.seedStoredSubscription({ planKey: 'team', priceId: 'test-price-team' });
    expect((await env.checkout('basic', upgraded)).trialApplied).toBe(true);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(false);
    expect(await env.consumed()).toEqual([]);
  });

  it.each([
    ['keeps its references', {}, {}],
    ['gets another subscription reference', {}, { providerSubscriptionId: 'test-second-subscription' }],
    ['gets another charge reference', { providerSubscriptionId: undefined, providerChargeId: 'test-first-charge' }, { providerChargeId: 'test-second-charge' }]
  ])('does not use up the family of a new plan when its own trial is recorded for the first and it %s', async (_case, first, second) => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => ({ ...observation('trialing'), ...first }));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    await env.sync({ ...observation('trialing', 'team'), ...first, ...second });
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'team', status: 'trialing', ...second }]);
    expect((await env.checkout()).trialApplied).toBe(false);
    expect((await env.checkout('team')).trialApplied).toBe(true);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('still blocks its plan when the recorded trial belongs to another subscription', async () => {
    const env = await setup(true, 'stripe');
    const first = await env.checkout();
    env.setVerification(async () => observation('active'));
    expect((await env.verify(first.checkoutSession)).ok).toBe(true);
    const second = await env.checkout('team', env.server(false));
    env.setVerification(async () => ({ ...observation('trialing', 'team'), providerSubscriptionId: 'test-other-subscription' }));
    expect((await env.verify(second.checkoutSession)).ok).toBe(true);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout('team')).trialApplied).toBe(false);
  });
});
