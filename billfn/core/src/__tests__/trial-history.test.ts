import { describe, expect, it, vi } from 'vitest';
import { createBillFn } from '../index.js';
import type {
  BillFnBillingEvent, BillFnCatalog, BillFnCheckoutSession, BillFnLifecycleEventRecord, BillFnParsedWebhookEvent,
  BillFnProviderAdapter, BillFnSubscription, BillFnVerifiedBillingState, BillingProviderName, SubscriptionStatus
} from '../types.js';
import { pauseStoreCall, rejectRead, setupRefundTest } from './refund-fixture.js';

const subject = { principalId: 'test-trial-account' };
const otherSubject = { principalId: 'test-other-account' };
const subscriptionId = 'test-provider-subscription';
const observedAt = '2026-12-01T12:00:00.000Z';
const later = '2026-12-01T13:00:00.000Z';
const older = '2026-12-01T11:00:00.000Z';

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
  return { ...state, raw: { ...state.raw, metadata: {
    billfn_checkout_session_id: checkout.checkoutSessionId, billfn_billing_account_id: checkout.billingAccountId
  } } };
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
    verifyCheckout: () => verify(),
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
      checkoutReferenceSource: 'provider' | 'metadata' = 'provider') {
      event = { providerEventId: `test-event-${occurredAt}`, type: 'subscription.updated', signatureVerified: true,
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
    await env.deliver(observation('trialing'), older, retired);
    expect(await env.subscriptions()).toEqual(before);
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

  it('uses the original verified checkout for an older Dodo subscription after it changes plan', async () => {
    const env = await setup(false);
    const first = await env.checkout();
    expect(first.trialApplied).toBe(false);
    expect(env.createCheckout.mock.lastCall?.[0]).not.toHaveProperty('applyTrial');
    await env.verify(first.checkoutSession);
    await env.deliver(observation('active', 'team'), later);
    const upgraded = env.server(true);
    env.setRestore({ ...observation('active', 'team'), raw: { product_id: 'test-product-team', trial_period_days: 7 } });
    expect((await env.restore(upgraded, 'team')).ok).toBe(true);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout('basic', upgraded)).trialApplied).toBe(false);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(true);
  });

  it('recognizes a stored pre-upgrade Dodo trial at checkout before another provider read', async () => {
    const env = await setup(false);
    const first = await env.checkout();
    await env.verify(first.checkoutSession);
    await env.deliver(observation('active', 'team'), later);
    await env.seedStoredSubscription({ metadata: { trial_period_days: 7 } });
    expect(await env.consumed()).toEqual([]);
    const upgraded = env.server(true);
    expect((await env.checkout('basic', upgraded)).trialApplied).toBe(false);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(true);
  });

  it.each(['active', 'failed'] as const)('checks historical Dodo confirmation after %s becomes expired', async (status) => {
    const env = await setup(false);
    const first = await env.checkout();
    env.setVerification(async () => observation(status));
    expect((await env.verify(first.checkoutSession)).ok).toBe(true);
    await env.deliver(observation('expired'), later);
    await env.seedStoredSubscription({ metadata: { trial_period_days: 7 } });
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout('basic', env.server(true))).trialApplied).toBe(status === 'failed');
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
    const unverifiable = Boolean(familyOnly && retired);
    if (unverifiable) {
      expect(await env.consumed()).toEqual([]);
      expect(env.track).toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: 'dodo' });
    } else {
      expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    }
    expect((await env.checkout('basic')).trialApplied).toBe(unverifiable);
    expect((await env.checkout('team')).trialApplied).toBe(true);
  });

  it('uses a verified product for a custom adapter trial with no recorded offer', async () => {
    const env = await setup(false, 'stripe');
    const first = await env.checkout();
    expect(first.trialApplied).toBe(false);
    expect(env.createCheckout.mock.lastCall?.[0]).not.toHaveProperty('applyTrial');
    env.setVerification(async () => observation('trialing'));
    await env.verify(first.checkoutSession);
    await env.deliver(observation('trialing', 'team'), later);
    const upgraded = env.server(true);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(true);
    await env.deliver(observation('active', 'team'), '2026-12-01T14:00:00.000Z', upgraded);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(true);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it('recognizes the exact price identifier a custom adapter supplies in providerProductId', async () => {
    const env = await setup(false, 'stripe');
    env.setRestore({ ...observation('trialing'), providerProductId: 'test-price-basic', raw: {} });
    expect((await env.restore()).ok).toBe(true);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout('basic', env.server(true))).trialApplied).toBe(false);
  });

  it('preserves a legacy trialing subscription whose adapter did not repeat its price in raw', async () => {
    const env = await setup(false, 'stripe');
    env.setRestore({ ...observation('active'), raw: {} });
    expect((await env.restore()).ok).toBe(true);
    await env.seedStoredSubscription({ status: 'trialing' });
    const upgraded = env.server(true);
    expect((await env.checkout('basic', upgraded)).trialApplied).toBe(false);
    await env.deliver(observation('active', 'team'), later, upgraded);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(true);
  });

  it('uses the verified legacy trial selection over an older checkout that had no offer', async () => {
    const env = await setup(false, 'stripe');
    const first = await env.checkout();
    env.setVerification(async () => observation('active'));
    expect((await env.verify(first.checkoutSession)).ok).toBe(true);
    await env.seedStoredSubscription({ status: 'trialing', planKey: 'team', priceId: 'test-price-team' });
    const upgraded = env.server(true);
    expect((await env.checkout('basic', upgraded)).trialApplied).toBe(true);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(false);
    await env.deliver(observation('canceled', 'team'), later, upgraded);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-team' } }]);
  });

  it.each(['read', 'write'])('recovers a verified legacy trial after a history %s failure during cancellation', async (failure) => {
    const env = await setup(false, 'stripe');
    const { checkoutSession } = await env.checkout();
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    await env.seedStoredSubscription({ status: 'trialing' });
    if (failure === 'read') {
      env.hooks.afterFindMany = (args) => {
        if (args.model === 'checkoutSessions' && args.orderBy) throw new Error('test trial checkout read failure');
      };
    } else {
      env.hooks.beforeCreate = (args) => {
        if (args.model === 'billingEvents' && args.data?.type === 'subscription.trial_origin') {
          throw new Error('test trial origin write failure');
        }
      };
    }
    const upgraded = env.server(true);
    await env.deliver(observation('canceled'), later, upgraded);
    expect(await env.subscriptions()).toMatchObject([{ status: 'canceled' }]);
    expect(await env.consumed()).toEqual([]);

    env.hooks.beforeCreate = undefined;
    env.hooks.afterFindMany = undefined;
    expect((await env.checkout('basic', upgraded)).trialApplied).toBe(false);
    await env.deliver(observation('expired'), '2026-12-01T14:00:00.000Z', upgraded);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it.each(['trialing', 'active'] as const)('keeps the charge trial when a %s observation adds the subscription ID', async (status) => {
    const env = await setup(false, 'stripe');
    const providerChargeId = 'test-first-charge';
    env.setRestore({ ...observation('trialing'), providerSubscriptionId: undefined, providerChargeId });
    expect((await env.restore()).ok).toBe(true);
    await env.deliver({ ...observation(status, 'team'), providerChargeId }, later);
    expect(await env.subscriptions()).toMatchObject([{ providerSubscriptionId: subscriptionId, planKey: 'team' }]);
    await env.deliver(observation('trialing', 'team'), older);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    const upgraded = env.server(true);
    expect((await env.checkout('basic', upgraded)).trialApplied).toBe(false);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(true);
  });

  it.each([undefined, 'test-new-charge'])('keeps the original charge trial when a sync reports charge %s', async (providerChargeId) => {
    const env = await setup(false, 'stripe');
    const firstCharge = 'test-first-charge';
    env.setRestore({ ...observation('trialing'), providerSubscriptionId: undefined, providerChargeId: firstCharge });
    const restored = await env.restore();
    if (!restored.ok) throw new Error('expected restored trial');
    env.setSync({ ...observation('active', 'team'), providerChargeId });
    const synced = await env.billfn.syncSubscription({ subject, subscriptionId: restored.data.subscription.id });
    expect(synced.ok).toBe(true);
    expect(await env.subscriptions()).toMatchObject([{
      planKey: 'team', providerSubscriptionId: subscriptionId, providerChargeId: providerChargeId ?? firstCharge
    }]);
    await env.deliver(observation('trialing', 'team'), older);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout('team', env.server(true))).trialApplied).toBe(true);
  });

  it('records separate trials for a charge and an unrelated subscription with the same ID', async () => {
    const env = await setup(false, 'stripe');
    env.setRestore({ ...observation('trialing'), providerSubscriptionId: undefined, providerChargeId: subscriptionId });
    expect((await env.restore()).ok).toBe(true);
    env.setRestore(observation('trialing', 'team'));
    expect((await env.restore(env.billfn, 'team')).ok).toBe(true);
    expect(await env.subscriptions()).toHaveLength(2);
    expect(await env.consumed()).toEqual(expect.arrayContaining(['basic', 'team'].map((plan) =>
      expect.objectContaining({ payload: expect.objectContaining({ family: `test-family-${plan}` }) })
    )));
  });

  it('retains the origin of each provider subscription that used the same family trial', async () => {
    const env = await setup();
    const second = 'test-second-provider-subscription';
    for (const reference of [subscriptionId, second]) {
      env.setRestore({ ...observation('active'), providerSubscriptionId: reference,
        raw: { product_id: 'test-product-basic', trial_period_days: 7 } });
      expect((await env.restore(env.billfn, 'basic', reference)).ok).toBe(true);
    }
    const team = { ...observation('active', 'team'), providerSubscriptionId: second };
    await env.deliver({ ...team, raw: { ...team.raw, trial_period_days: 7 } }, later);
    expect(await env.subscriptions()).toContainEqual(expect.objectContaining({ providerSubscriptionId: second, planKey: 'team' }));
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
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

  it.each(['test-product-basic', 'test-retired-product'])('attributes an older Dodo trial only when it recognizes %s', async (product) => {
    const env = await setup();
    env.setRestore({ ...observation('active'), raw: { product_id: product, trial_period_days: 7 } });
    expect((await env.restore()).ok).toBe(true);
    const recognized = product === 'test-product-basic';
    expect((await env.checkout()).trialApplied).toBe(!recognized);
    expect(await env.consumed()).toHaveLength(recognized ? 1 : 0);
    if (!recognized) {
      expect(env.track).toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: 'dodo' });
    }
  });

  it.each(['another account', 'another provider', 'another subscription'] as const)(
    'ignores a restore checkout that belongs to %s', async (mismatch) => {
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
      // The verified Dodo record points at the checkout. Its original binding remains authoritative.
      env.setRestore({ ...observation('active', 'team'), raw: {
        product_id: 'test-product-team', trial_period_days: 7,
        metadata: { billfn_checkout_session_id: candidate.checkoutSessionId, billfn_billing_account_id: candidate.billingAccountId }
      } });
      expect((await env.restore(env.billfn, 'team')).ok).toBe(true);
      expect((await env.restore(env.billfn, 'team')).ok).toBe(true);
      expect(await env.consumed()).toEqual([]);
    }
  );

  it.each([
    ['basic', 'subscription'], ['team', 'subscription'], ['basic', 'charge'], ['team', 'charge']
  ] as const)('checks the verified %s product before completing a named Team checkout by %s', async (plan, reference) => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout('team');
    const state = observation('active', plan);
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

  it.each(['dodo', 'stripe'] as const)('needs the %s record to name a failed checkout before another subscription can use it', async (name) => {
    const env = await setup(true, name);
    const { checkoutSession } = await env.checkout();
    env.setVerification(async () => observation('failed'));
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    const other = { ...observation('active'), providerSubscriptionId: 'test-other-subscription' };
    await env.deliver(other, later, env.billfn, checkoutSession.checkoutSessionId, 'metadata');
    expect(env.track).toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: name });
    // The checkout now holds the other subscription's ID because BillFn wrote it there. That still proves nothing.
    await env.deliver(other, '2026-12-01T14:00:00.000Z');
    env.setVerification(async () => other);
    expect((await env.verify(checkoutSession)).ok).toBe(true);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
    await env.deliver(other, '2026-12-01T15:00:00.000Z', env.billfn, checkoutSession.providerCheckoutId);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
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
    await env.sync({ ...observation('pending', 'team'), ...first, ...second });
    expect(await env.consumed()).toEqual([]);
    for (const occurredAt of [later, '2026-12-01T14:00:00.000Z']) {
      await env.deliver({ ...observation('active', 'team'), ...first, ...second }, occurredAt);
    }
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    expect((await env.checkout()).trialApplied).toBe(false);
    expect((await env.checkout('team')).trialApplied).toBe(true);
  });

  it('keeps the family of a trial without an offer when the provider replaces its charge', async () => {
    const env = await setup(false, 'stripe');
    const charge = (providerChargeId: string, plan?: string) =>
      ({ ...observation('trialing', plan), providerSubscriptionId: undefined, providerChargeId });
    env.setRestore(charge('test-first-charge'));
    expect((await env.restore()).ok).toBe(true);
    await env.sync(charge('test-second-charge', 'team'));
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'team', providerChargeId: 'test-second-charge' }]);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
    const upgraded = env.server(true);
    expect((await env.checkout('basic', upgraded)).trialApplied).toBe(false);
    expect((await env.checkout('team', upgraded)).trialApplied).toBe(true);
  });

  it.each([
    ['an active state of a price with a trial', 'active', 7], ['a trialing state of a price without one', 'trialing', undefined]
  ] as const)('does not apply %s while the owner of its checkout cannot be read', async (_state, status, trialDays) => {
    const env = await setup(Boolean(trialDays), 'stripe');
    const instance = env.server(Boolean(trialDays), env.catalog.plans.map((plan) =>
      ({ ...plan, prices: plan.prices.map((price) => ({ ...price, trialDays })) })));
    const { checkoutSession } = await env.checkout('basic', instance);
    env.setVerification(async () => observation('failed'));
    expect((await env.verify(checkoutSession, instance)).ok).toBe(true);
    env.hooks.afterFindOne = (args) => {
      if (args.model === 'billingEvents' && JSON.stringify(args.where).includes('trial_unproven_')) throw new Error('test owner read failure');
    };
    await expect(env.deliver(observation(status), later, instance)).rejects.toThrow('test owner read failure');
    expect(await env.subscriptions()).toMatchObject([{ status: 'failed' }]);
    expect(await env.consumed()).toEqual([]);
    env.hooks.afterFindOne = undefined;
    await env.deliver(observation(status), later, instance);
    expect(await env.subscriptions()).toMatchObject([{ status }]);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
  });

  it.each([
    ['applies', 'without', 'billingEvents'], ['applies', 'without', 'checkoutSessions'],
    ['applies', 'without', 'replacedProviderReferences'],
    ['does not apply', 'with', 'checkoutSessions'], ['does not apply', 'with', 'replacedProviderReferences']
  ] as const)('%s an active state of a price %s a trial while %s cannot be read', async (outcome, _trial, model) => {
    const applies = outcome === 'applies';
    const env = await setup(false, 'stripe');
    const instance = env.server(false, env.catalog.plans.map((plan) =>
      ({ ...plan, prices: plan.prices.map((price) => ({ ...price, trialDays: applies ? undefined : 7 })) })));
    const { checkoutSession } = await env.checkout('basic', instance);
    env.setVerification(async () => observation('failed'));
    expect((await env.verify(checkoutSession, instance)).ok).toBe(true);
    const failure = new Error('test history read failure');
    if (model === 'billingEvents') rejectRead(env, model, failure);
    else {
      env.hooks.afterFindMany = (args) => {
        if (args.model === model && (model !== 'checkoutSessions' || args.orderBy)) throw failure;
      };
    }
    const delivery = env.deliver(observation('active'), later, instance, checkoutSession.checkoutSessionId, 'metadata');
    if (applies) await delivery;
    else await expect(delivery).rejects.toThrow(failure.message);
    env.hooks.afterFindOne = undefined;
    env.hooks.afterFindMany = undefined;
    expect(await env.subscriptions()).toMatchObject([{ status: applies ? 'active' : 'failed' }]);
    expect(await env.consumed()).toEqual([]);
  });

  it('does not count the offer of a checkout that BillFn binds to a new subscription without proof', async () => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    await env.db.update({
      model: 'checkoutSessions', namespace: 'billfn',
      where: [{ field: 'checkoutSessionId', operator: 'eq', value: checkoutSession.checkoutSessionId }],
      data: { status: 'failed', providerSubscriptionId: 'test-other-subscription' }
    });
    await env.deliver(observation('active'), older, env.billfn, checkoutSession.checkoutSessionId, 'metadata');
    expect(await env.subscriptions()).toMatchObject([{ providerSubscriptionId: subscriptionId, status: 'active' }]);
    expect(await env.checkouts()).toMatchObject([{ providerSubscriptionId: subscriptionId }]);
    expect(env.track).toHaveBeenCalledWith('billfn.subscription.trial_origin_unknown', { provider: 'stripe' });
    await env.deliver(observation('active'), later);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
  });

  it('counts the offer of a stored webhook whose checkout reference was dropped, once its subscription is known', async () => {
    const env = await setup(true, 'stripe');
    const { checkoutSession } = await env.checkout();
    const retired = env.server(true, env.catalog.plans.filter((plan) => plan.planKey !== 'basic'));
    await env.deliver(observation('trialing'), older, retired, checkoutSession.checkoutSessionId, 'metadata');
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

  it('completes a trial whose origin was written without its consumption event', async () => {
    const env = await setup(false, 'stripe');
    env.setRestore(observation('trialing'));
    env.hooks.beforeCreate = (args) => {
      if (args.model === 'billingEvents' && args.data?.type === 'subscription.trial_consumed') throw new Error('test consumption write failure');
    };
    await expect(env.restore()).rejects.toThrow('test consumption write failure');
    env.hooks.beforeCreate = undefined;
    expect(await env.consumed()).toEqual([]);
    // The next read names no product, so only the recorded origin tells the family.
    await env.deliver({ ...observation('trialing'), raw: {} }, later);
    expect(await env.consumed()).toMatchObject([{ payload: { family: 'test-family-basic' } }]);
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
  const last = '2026-12-01T14:00:00.000Z';
  const bind = (env: Awaited<ReturnType<typeof setup>>, checkout: BillFnCheckoutSession, data: Partial<BillFnCheckoutSession>) =>
    env.db.update({
      model: 'checkoutSessions', namespace: 'billfn',
      where: [{ field: 'checkoutSessionId', operator: 'eq', value: checkout.checkoutSessionId }], data
    });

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

  it('does not count the stored plan when a trial without an offer names a retired product', async () => {
    const env = await setup(false, 'stripe');
    expect((await env.restore()).ok).toBe(true);
    await env.deliver(observation('trialing', 'retired'), later);
    expect(await env.subscriptions()).toMatchObject([{ planKey: 'basic', status: 'trialing' }]);
    await env.deliver(observation('canceled', 'retired'), last);
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout('basic', env.server(true))).trialApplied).toBe(true);
  });

  // In each of these the provider's record names a checkout that already belongs to another purchase, in its metadata only.
  it.each([
    ['a row known only by its charge', { status: 'failed', providerChargeId: 'test-first-charge' }, false],
    ['another subscription', { status: 'failed', providerSubscriptionId: 'test-other-subscription' }, false],
    ['another subscription, after a failed history write', { status: 'failed', providerSubscriptionId: 'test-other-subscription' }, true]
  ] as const)('does not count the offer of a checkout that belongs to %s', async (_owner, owner, failsOnce) => {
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
    let failures = 0;
    if (failsOnce) {
      env.hooks.beforeCreate = (args) => {
        if (args.model === 'billingEvents' && failures++ === 0) throw new Error('test trial history write failure');
      };
    }
    // A failed state is applied even if its history cannot be written.
    for (const [status, occurredAt] of [[failsOnce ? 'failed' : 'active', later], ['active', last]] as const) {
      const state = naming({ ...observation(status), providerChargeId: 'test-second-charge' }, checkoutSession);
      await env.deliver(state, occurredAt, env.billfn, checkoutSession.checkoutSessionId, 'metadata');
    }
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
  });

  it('does not count a second checkout that a subscription with its own checkout names', async () => {
    const env = await setup(true, 'stripe');
    const own = (await env.checkout('basic', env.server(false))).checkoutSession;
    env.setVerification(async () => naming(observation('active'), own));
    expect((await env.verify(own)).ok).toBe(true);
    const second = (await env.checkout()).checkoutSession;
    await bind(env, second, { status: 'failed', providerSubscriptionId: 'test-other-subscription' });
    for (const occurredAt of [later, last]) {
      await env.deliver(naming(observation('active'), second), occurredAt, env.billfn, second.checkoutSessionId, 'metadata');
    }
    expect(await env.consumed()).toEqual([]);
    expect((await env.checkout()).trialApplied).toBe(true);
  });
});
