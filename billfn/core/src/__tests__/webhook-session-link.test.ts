import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { MemoryQueueAdapter } from '@superfunctions/queue';
import { createBillFn, createBillFnReconciliationWorker } from '../index.js';
import { getSchema } from '../schema.js';
import { resolveDodoOwnershipEvidence } from '../service.js';
import type {
  BillFnCatalog,
  BillFnCheckoutSession,
  BillFnConfig,
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnQueuedJob,
  BillFnSubscription,
  BillFnUnlinkedWebhookEvent,
  BillFnVerifyCheckoutBindingInput,
  BillFnVerifiedBillingState
} from '../types.js';
import { looseStore } from './loose-store.js';
import { setupRefundTest } from './refund-fixture.js';

// A webhook that names a BillFn checkout session only through metadata the payer can set links to that session's
// plan and billing account only when it pays for the session's product.

const catalog: BillFnCatalog = {
  plans: [
    {
      productKey: 'nucleus',
      planKey: 'enterprise',
      displayName: 'Enterprise',
      features: { sso: true },
      limits: {},
      prices: [
        {
          priceId: 'price_enterprise_month',
          provider: 'dodo',
          providerProductId: 'pdt_enterprise_month',
          currency: 'USD',
          amount: 500,
          kind: 'subscription',
          interval: 'month'
        }
      ]
    },
    {
      productKey: 'nucleus',
      planKey: 'starter',
      displayName: 'Starter',
      features: {},
      limits: {},
      prices: [
        {
          priceId: 'price_starter_month',
          provider: 'dodo',
          providerProductId: 'pdt_starter_month',
          currency: 'USD',
          amount: 5,
          kind: 'subscription',
          interval: 'month'
        }
      ]
    }
  ]
};

const ATTACKER = { principalId: 'attacker' };

function setup(catalogOverride: BillFnCatalog = catalog) {
  let next: Partial<BillFnParsedWebhookEvent> = {};
  const provider: BillFnProviderAdapter = {
    provider: 'dodo',
    capabilities: {
      createCheckout: true,
      verifyCheckout: false,
      cancelSubscription: false,
      syncSubscription: false,
      restorePurchases: false,
      webhookIngestion: true
    },
    async createCheckout(input) {
      return {
        status: 'requires_action',
        checkoutUrl: 'https://billing.example.test/checkout',
        providerCheckoutId: `cks_${input.checkoutSessionId}`
      };
    },
    async parseWebhook() {
      return [
        {
          providerEventId: 'evt_link',
          type: 'subscription.active',
          signatureVerified: true,
          occurredAt: '2026-11-20T00:00:00.000Z',
          ...next
        } as BillFnParsedWebhookEvent
      ];
    }
  };
  const billfn = createBillFn({ db: memoryAdapter({ debug: false }), catalog: catalogOverride, providers: { dodo: provider } });
  const deliver = async (event: Partial<BillFnParsedWebhookEvent>) => {
    next = event;
    const response = await billfn.handleWebhook({ provider: 'dodo', rawBody: '{}', headers: new Headers() });
    expect(response.ok).toBe(true);
  };
  const entitlements = async () => {
    const response = await billfn.getEntitlements(ATTACKER);
    return response.ok ? response.data : null;
  };
  const openCheckout = async (planKey: string) => {
    const created = await billfn.createCheckout({ subject: ATTACKER, planKey, provider: 'dodo', interval: 'month' });
    if (!created.ok) {
      throw new Error('expected a checkout');
    }
    return created.data.checkoutSession;
  };
  return { deliver, entitlements, openCheckout };
}

/** A paid subscription event naming the session through BillFn's checkout session id. */
function paidEvent(checkoutSessionId: string, product: string, metadata: Record<string, unknown> = {}) {
  return {
    checkoutReferenceId: checkoutSessionId,
    providerSubscriptionId: 'sub_paid',
    billingState: {
      subscriptionStatus: 'active' as const,
      checkoutStatus: 'succeeded' as const,
      providerSubscriptionId: 'sub_paid',
      providerChargeId: 'pay_paid',
      currentPeriodStart: '2026-11-20T00:00:00.000Z',
      currentPeriodEnd: '2026-12-20T00:00:00.000Z',
      autoRenew: true,
      raw: { product_id: product, metadata }
    },
    raw: { data: { product_id: product, metadata } }
  };
}

describe('webhook events linked to a checkout session by its BillFn id', () => {
  it('does not activate the session plan for a payment of a product outside the catalog', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');

    await env.deliver(paidEvent(session.checkoutSessionId, 'pdt_cheap_not_in_catalog'));

    const data = await env.entitlements();
    expect(data?.subscription).toBeNull();
    expect(data?.entitlements?.status ?? 'inactive').not.toBe('active');
  });

  it('does not activate the session plan for a payment of another catalog product', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');

    await env.deliver(paidEvent(session.checkoutSessionId, 'pdt_starter_month'));

    const data = await env.entitlements();
    expect(data?.subscription?.planKey).not.toBe('enterprise');
  });

  it('does not link a payment whose metadata names another billing account', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');

    await env.deliver(
      paidEvent(session.checkoutSessionId, 'pdt_enterprise_month', { billfn_billing_account_id: 'ba_user_someone_else' })
    );

    expect((await env.entitlements())?.subscription).toBeNull();
  });

  it('activates the session plan for a payment of the session product', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');

    await env.deliver(paidEvent(session.checkoutSessionId, 'pdt_enterprise_month'));

    const data = await env.entitlements();
    expect(data?.subscription).toMatchObject({ planKey: 'enterprise', providerSubscriptionId: 'sub_paid' });
    expect(data?.entitlements?.status).toBe('active');
  });

  it('does not take a reported product whose id equals the session price id as the session product', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');

    await env.deliver(paidEvent(session.checkoutSessionId, 'price_enterprise_month'));

    const data = await env.entitlements();
    expect(data?.subscription).toBeNull();
    expect(data?.entitlements?.status ?? 'inactive').not.toBe('active');
  });

  it('does not trust a provider checkout id that came from metadata', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');

    await env.deliver({
      ...paidEvent(`cks_${session.checkoutSessionId}`, 'pdt_cheap_not_in_catalog'),
      checkoutReferenceSource: 'metadata'
    });

    expect((await env.entitlements())?.subscription).toBeNull();
  });

  it('does not take a price id from metadata as proof of paying for the session product', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');
    const forged = paidEvent(session.checkoutSessionId, 'pdt_cheap_not_in_catalog', {
      billfn_price_id: 'price_enterprise_month',
      billfn_billing_account_id: 'ba_user_attacker'
    });

    await env.deliver({ ...forged, priceId: 'price_enterprise_month', checkoutReferenceSource: 'metadata' });

    const data = await env.entitlements();
    expect(data?.subscription?.planKey).not.toBe('enterprise');
    expect(data?.entitlements?.status ?? 'inactive').not.toBe('active');
  });

  it('does not bootstrap the plan a metadata price id names for a payment of another product', async () => {
    const env = setup();
    await env.openCheckout('starter');
    const forged = paidEvent('chk_unknown_session', 'pdt_cheap_not_in_catalog', {
      billfn_price_id: 'price_enterprise_month',
      billfn_billing_account_id: 'ba_user_attacker'
    });

    await env.deliver({ ...forged, priceId: 'price_enterprise_month', checkoutReferenceSource: 'metadata' });

    expect((await env.entitlements())?.subscription?.planKey).not.toBe('enterprise');
  });

  it('trusts the provider\'s own checkout id without a product check', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');

    await env.deliver({
      ...paidEvent(`cks_${session.checkoutSessionId}`, 'pdt_any'),
      checkoutReferenceId: `cks_${session.checkoutSessionId}`,
      checkoutReferenceSource: 'provider'
    });

    expect((await env.entitlements())?.subscription).toMatchObject({ planKey: 'enterprise' });
  });

  it('trusts a stored event without a source whose raw record names the reference as the provider checkout id', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');
    const reference = `cks_${session.checkoutSessionId}`;
    const legacy = paidEvent(reference, 'pdt_any');

    await env.deliver({ ...legacy, raw: { data: { checkout_session_id: reference } } });

    expect((await env.entitlements())?.subscription).toMatchObject({ planKey: 'enterprise' });
  });

  it('checks a provider checkout id whose event does not say where it came from', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');

    // An event stored before sources were recorded, or from an adapter that does not set one.
    await env.deliver(paidEvent(`cks_${session.checkoutSessionId}`, 'pdt_cheap_not_in_catalog'));

    expect((await env.entitlements())?.subscription).toBeNull();
  });
});

describe('event prices named outside the provider record', () => {
  it('does not bootstrap a plan through a price id another provider shares', async () => {
    // An Apple price listed first shares its id with the Dodo enterprise price.
    const shared: BillFnCatalog = {
      plans: [
        {
          ...catalog.plans[1]!,
          prices: [{ ...catalog.plans[1]!.prices[0]!, priceId: 'monthly', provider: 'apple', providerProductId: 'apple.starter' }]
        },
        { ...catalog.plans[0]!, prices: [{ ...catalog.plans[0]!.prices[0]!, priceId: 'monthly' }] }
      ]
    };
    const env = setup(shared);
    await env.openCheckout('enterprise').catch(() => undefined);
    const forged = paidEvent('chk_unknown_session', 'pdt_cheap_not_in_catalog', { billfn_billing_account_id: 'ba_user_attacker' });

    await env.deliver({ ...forged, priceId: 'monthly', checkoutReferenceSource: 'metadata' });

    expect((await env.entitlements())?.subscription?.planKey).not.toBe('enterprise');
  });

  it('resolves a one-time payment by the product in its cart when the price hint is not that product\'s', async () => {
    const env = setup();
    await env.openCheckout('starter');
    const cart = {
      checkoutReferenceId: 'chk_unknown_session',
      checkoutReferenceSource: 'metadata' as const,
      priceId: 'price_enterprise_month',
      providerChargeId: 'pay_cart',
      billingState: {
        subscriptionStatus: 'active' as const,
        checkoutStatus: 'succeeded' as const,
        providerChargeId: 'pay_cart',
        autoRenew: false,
        raw: { subscription_id: null, product_cart: [{ product_id: 'pdt_starter_month', quantity: 1 }], metadata: { billfn_billing_account_id: 'ba_user_attacker' } }
      },
      raw: {}
    };

    await env.deliver(cart);

    const data = await env.entitlements();
    expect(data?.subscription?.planKey).toBe('starter');
  });

  it('does not bootstrap a plan through a product id given as the price hint', async () => {
    const env = setup();
    await env.openCheckout('starter');
    const forged = paidEvent('chk_unknown_session', 'pdt_cheap_not_in_catalog', { billfn_billing_account_id: 'ba_user_attacker' });

    await env.deliver({ ...forged, priceId: 'pdt_enterprise_month', checkoutReferenceSource: 'metadata' });

    expect((await env.entitlements())?.subscription?.planKey).not.toBe('enterprise');
  });

  it('resolves a cart product by product id only, never as another plan\'s price id', async () => {
    // The enterprise price id equals the id of the product the cart holds.
    const colliding: BillFnCatalog = {
      plans: [
        { ...catalog.plans[0]!, prices: [{ ...catalog.plans[0]!.prices[0]!, priceId: 'pdt_starter_month' }] },
        catalog.plans[1]!
      ]
    };
    const env = setup(colliding);
    await env.openCheckout('starter');

    await env.deliver({
      providerChargeId: 'pay_cart_collide',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerChargeId: 'pay_cart_collide',
        autoRenew: false,
        raw: { subscription_id: null, product_cart: [{ product_id: 'pdt_starter_month' }], metadata: { billfn_billing_account_id: 'ba_user_attacker' } }
      },
      raw: {}
    });

    expect((await env.entitlements())?.subscription?.planKey).toBe('starter');
  });

  it('selects the price with the hinted id that sells the reported product when the id repeats across plans', async () => {
    // Two apps of one provider reuse a price id for different products (as an Apple multi-app catalog can).
    const reused: BillFnCatalog = {
      plans: [
        { ...catalog.plans[1]!, prices: [{ ...catalog.plans[1]!.prices[0]!, priceId: 'shared_monthly', providerProductId: 'pdt_app_one' }] },
        { ...catalog.plans[0]!, prices: [{ ...catalog.plans[0]!.prices[0]!, priceId: 'shared_monthly', providerProductId: 'pdt_app_two' }] },
        // The reported product is sold in another plan too, so the product alone cannot choose the plan.
        { ...catalog.plans[1]!, planKey: 'team', prices: [{ ...catalog.plans[1]!.prices[0]!, priceId: 'team_monthly', providerProductId: 'pdt_app_two' }] }
      ]
    };
    const env = setup(reused);
    await env.openCheckout('starter');
    const event = paidEvent('chk_unknown_session', 'pdt_app_two', { billfn_billing_account_id: 'ba_user_attacker' });

    await env.deliver({ ...event, priceId: 'shared_monthly', checkoutReferenceSource: 'metadata' });

    expect((await env.entitlements())?.subscription?.planKey).toBe('enterprise');
  });

  it('does not let a one-time cart item choose the plan of a payment that also starts a subscription', async () => {
    const env = setup();
    await env.openCheckout('enterprise');

    await env.deliver({
      // As the Dodo adapter maps it: a subscription payment names no product from its cart.
      priceId: undefined,
      providerSubscriptionId: 'sub_mixed',
      providerChargeId: 'pay_mixed',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerSubscriptionId: 'sub_mixed',
        providerChargeId: 'pay_mixed',
        autoRenew: true,
        raw: {
          subscription_id: 'sub_mixed',
          product_cart: [{ product_id: 'pdt_starter_month', quantity: 1 }],
          metadata: { billfn_billing_account_id: 'ba_user_attacker' }
        }
      },
      raw: {}
    });

    expect((await env.entitlements())?.subscription?.planKey).not.toBe('starter');
  });

  it('takes an adapter providerProductId that names the catalog price itself as that price', async () => {
    const env = setup();
    const session = await env.openCheckout('enterprise');
    const event = paidEvent(session.checkoutSessionId, 'pdt_enterprise_month');

    await env.deliver({
      ...event,
      checkoutReferenceSource: 'metadata',
      billingState: { ...event.billingState, providerProductId: 'price_enterprise_month', raw: { metadata: {} } }
    });

    expect((await env.entitlements())?.subscription).toMatchObject({ planKey: 'enterprise' });
  });

  it('does not let a cart item choose the plan of a payment flagged multi-subscription', async () => {
    const env = setup();
    await env.openCheckout('enterprise');

    await env.deliver({
      providerChargeId: 'pay_multi',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerChargeId: 'pay_multi',
        autoRenew: false,
        raw: {
          is_multi_subscription: true,
          product_cart: [{ product_id: 'pdt_cheap_not_in_catalog' }, { product_id: 'pdt_starter_month' }],
          metadata: { billfn_billing_account_id: 'ba_user_attacker' }
        }
      },
      raw: {}
    });

    expect((await env.entitlements())?.subscription?.planKey).not.toBe('starter');
  });

  it('ignores the cart price hint a pre-upgrade event stored for a subscription payment', async () => {
    const env = setup();
    await env.openCheckout('enterprise');

    // Parsed before cart items stopped naming a subscription payment's product: the hint is the cart's item.
    await env.deliver({
      priceId: 'pdt_starter_month',
      providerChargeId: 'pay_stored',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerChargeId: 'pay_stored',
        autoRenew: false,
        raw: {
          is_multi_subscription: true,
          product_cart: [{ product_id: 'pdt_starter_month' }],
          metadata: { billfn_billing_account_id: 'ba_user_attacker' }
        }
      },
      raw: {}
    });

    expect((await env.entitlements())?.subscription?.planKey).not.toBe('starter');
  });

  it.each([null, []])('keeps the price hint of a subscription event whose record has the cart %j', async (productCart) => {
    const env = setup();
    await env.openCheckout('starter');

    await env.deliver({
      priceId: 'price_enterprise_month',
      providerSubscriptionId: 'sub_other_adapter',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerSubscriptionId: 'sub_other_adapter',
        autoRenew: true,
        raw: { product_cart: productCart, metadata: { billfn_billing_account_id: 'ba_user_attacker' } }
      },
      raw: {}
    });

    expect((await env.entitlements())?.subscription?.planKey).toBe('enterprise');
  });

  it('does not read the cart of a Dodo payment that does not say whether it charges a subscription', async () => {
    const env = setup();
    await env.openCheckout('enterprise');

    await env.deliver({
      providerChargeId: 'pay_unclassified',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerChargeId: 'pay_unclassified',
        autoRenew: false,
        raw: { product_cart: [{ product_id: 'pdt_starter_month' }], metadata: { billfn_billing_account_id: 'ba_user_attacker' } }
      },
      raw: {}
    });

    expect((await env.entitlements())?.subscription?.planKey).not.toBe('starter');
  });

  it('ignores a stored cart hint of a Dodo payment that does not say whether it charges a subscription', async () => {
    const env = setup();
    await env.openCheckout('enterprise');

    await env.deliver({
      priceId: 'price_starter_month',
      providerChargeId: 'pay_unclassified_stored',
      billingState: {
        subscriptionStatus: 'active',
        checkoutStatus: 'succeeded',
        providerChargeId: 'pay_unclassified_stored',
        autoRenew: false,
        raw: { product_cart: [{ product_id: 'pdt_cheap_not_in_catalog' }], metadata: { billfn_billing_account_id: 'ba_user_attacker' } }
      },
      raw: {}
    });

    expect((await env.entitlements())?.subscription?.planKey).not.toBe('starter');
  });
});

describe('product carts of other providers', () => {
  it('does not read a non-Dodo record\'s product_cart as the product paid for', async () => {
    const polarCatalog: BillFnCatalog = {
      plans: catalog.plans.map((plan) => ({
        ...plan,
        prices: plan.prices.map((price) => ({ ...price, provider: 'polar' as const, priceId: `${price.priceId}_polar` }))
      }))
    };
    const polar: BillFnProviderAdapter = {
      provider: 'polar',
      capabilities: {
        createCheckout: false,
        verifyCheckout: false,
        cancelSubscription: false,
        syncSubscription: false,
        restorePurchases: false,
        webhookIngestion: true
      },
      async parseWebhook() {
        return [
          {
            providerEventId: 'evt_polar',
            type: 'order.paid',
            signatureVerified: true,
            occurredAt: '2026-11-20T00:00:00.000Z',
            // The adapter names the main purchase of a one-time order; its record lists only an add-on in a cart.
            priceId: 'price_enterprise_month_polar',
            providerChargeId: 'order_polar',
            billingState: {
              subscriptionStatus: 'active',
              checkoutStatus: 'succeeded',
              providerChargeId: 'order_polar',
              autoRenew: false,
              raw: { subscription_id: null, product_cart: [{ product_id: 'pdt_starter_month' }], metadata: { billfn_billing_account_id: 'ba_user_attacker' } }
            },
            raw: {}
          }
        ];
      }
    };
    const billfn = createBillFn({ db: memoryAdapter({ debug: false }), catalog: polarCatalog, providers: { polar } });
    await billfn.quotaProvider.recordUsage({ ...ATTACKER, bytes: 0 });

    const handled = await billfn.handleWebhook({ provider: 'polar', rawBody: '{}', headers: new Headers() });

    expect(handled.ok).toBe(true);
    const entitlements = await billfn.getEntitlements(ATTACKER);
    expect(entitlements.ok && entitlements.data.subscription?.planKey).toBe('enterprise');
  });
});

describe('checkout product record', () => {
  const SOLD = 'pdt_enterprise_month';
  const CURRENT = 'pdt_enterprise_month_v2';
  const STARTER = 'pdt_starter_month';
  const CHECKOUT_PRICE = 'price_enterprise_month';

  async function openProductCheckout(
    checkoutCatalog: BillFnCatalog,
    options: {
      metadata?: Record<string, string>;
      extraInput?: Record<string, unknown>;
      queue?: BillFnConfig['queue'];
      planKey?: string;
      metrics?: BillFnConfig['metrics'];
    } = {}
  ) {
    const { metadata, extraInput, queue, planKey = 'enterprise', metrics } = options;
    const env = await setupRefundTest([], { catalog: checkoutCatalog, queue, metrics });
    const created = await env.billfn.createCheckout({
      subject: ATTACKER, planKey, provider: 'dodo', interval: 'month', metadata, ...extraInput
    });
    if (!created.ok) throw new Error('expected a checkout');
    const { checkoutSessionId, billingAccountId } = created.data.checkoutSession;
    const pay = async (
      product?: string,
      state: Partial<BillFnVerifiedBillingState> = {},
      withAccount = false,
      notice: Partial<Pick<BillFnParsedWebhookEvent, 'type' | 'providerEventId' | 'occurredAt' | 'raw'>> = {}
    ) => {
      const paymentMetadata = withAccount ? { billfn_billing_account_id: billingAccountId } : {};
      const event = paidEvent(checkoutSessionId, product ?? '', paymentMetadata);
      const raw = product ? event.billingState.raw : { metadata: paymentMetadata };
      const billingState = { ...event.billingState, raw, ...state };
      await env.deliver([{
        ...event,
        billingState,
        raw: { data: billingState.raw },
        providerEventId: 'evt_checkout_payment',
        type: 'subscription.active',
        signatureVerified: true,
        occurredAt: '2026-11-20T00:00:00.000Z',
        checkoutReferenceSource: 'metadata',
        ...notice
      }]);
      return env.rows<BillFnSubscription>('subscriptions');
    };
    const patchSession = (data: Record<string, unknown>) => env.db.updateMany({
      model: 'checkoutSessions', namespace: 'billfn',
      where: [{ field: 'checkoutSessionId', operator: 'eq', value: checkoutSessionId }], data
    });
    const session = async () => (await env.rows<BillFnCheckoutSession>('checkoutSessions'))[0];
    return { ...env, pay, patchSession, session };
  }

  async function openThenMovePrice(metadata?: Record<string, string>, extraInput: Record<string, unknown> = {}) {
    const moving = structuredClone(catalog);
    const env = await openProductCheckout(moving, { metadata, extraInput });
    moving.plans[0]!.prices[0]!.providerProductId = CURRENT;
    /** Gives another plan's price the sold product's id as its price id. */
    const collidePriceId = () => {
      moving.plans[1]!.prices[0]!.priceId = SOLD;
    };
    return { ...env, collidePriceId };
  }

  it('resolves a delayed first binding with the recorded checkout product and account', async () => {
    const env = await openThenMovePrice();
    const session = (await env.session())!;
    const adapter = env.billfnConfig.providers.dodo!;
    const verifyCheckoutBinding = vi.fn(async () => true);
    const deps = { db: env.db, namespace: 'billfn', catalog: env.billfnConfig.catalog, providers: {
      dodo: { ...adapter, verifyCheckoutBinding }
    } };
    const event = paidEvent(session.checkoutSessionId, SOLD, { billfn_billing_account_id: 'ba_user_another' });
    const input = { provider: 'dodo' as const, checkoutReferenceId: event.checkoutReferenceId, state: event.billingState };

    await expect(resolveDodoOwnershipEvidence(deps, { ...input, billingAccountId: 'ba_user_another' })).resolves.toBeNull();
    await expect(resolveDodoOwnershipEvidence(deps, { ...input, selection: { planKey: 'starter', priceId: CHECKOUT_PRICE } })).resolves.toBeNull();
    expect(verifyCheckoutBinding).not.toHaveBeenCalled();
    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toMatchObject({
      kind: 'checkout', billingAccount: { id: session.billingAccountId }, checkoutSession: { checkoutSessionId: session.checkoutSessionId }
    });
    expect(verifyCheckoutBinding).toHaveBeenCalledExactlyOnceWith({
      providerCheckoutId: session.providerCheckoutId, providerProductId: SOLD, kind: 'subscription',
      providerSubscriptionId: 'sub_paid', providerChargeId: 'pay_paid'
    });
    expect(await env.rows('subscriptions')).toEqual([]);
    expect(await env.session()).toEqual(session);
  });

  it('requires an exact native checkout ID even when the database ignores case', async () => {
    const env = await openProductCheckout(catalog);
    const session = (await env.session())!;
    const nativeCheckoutId = session.providerCheckoutId!;
    const mismatchedCheckoutId = nativeCheckoutId.toUpperCase();
    const verifyCheckoutBinding = vi.fn(async () => true);
    const deps = { db: looseStore(env.db, ['providerCheckoutId']), namespace: 'billfn', catalog, providers: {
      dodo: { ...env.billfnConfig.providers.dodo!, verifyCheckoutBinding }
    } };
    const { billingState } = paidEvent(session.checkoutSessionId, SOLD);
    const input = { provider: 'dodo' as const, state: {
      ...billingState, raw: { ...billingState.raw, checkout_session_id: mismatchedCheckoutId }
    } };

    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toBeNull();
    expect(verifyCheckoutBinding).not.toHaveBeenCalled();
  });

  it('verifies a legacy checkout using its exact recorded subscription and sold product', async () => {
    const env = await openThenMovePrice();
    await env.patchSession({ providerCheckoutId: null, providerSubscriptionId: 'sub_paid' });
    const session = (await env.session())!;
    const verifyCheckoutBinding = vi.fn(async () => true);
    const deps = { db: env.db, namespace: 'billfn', catalog: env.billfnConfig.catalog, providers: {
      dodo: { ...env.billfnConfig.providers.dodo!, verifyCheckoutBinding }
    } };
    const { billingState } = paidEvent(session.checkoutSessionId, SOLD);
    const input = { provider: 'dodo' as const, state: { ...billingState, providerChargeId: undefined } };

    await expect(resolveDodoOwnershipEvidence(deps, { ...input, billingAccountId: 'ba_user_another' })).resolves.toBeNull();
    await expect(resolveDodoOwnershipEvidence(deps, {
      ...input, checkoutReferenceId: session.checkoutSessionId, state: { ...input.state, providerSubscriptionId: 'sub_other' }
    })).resolves.toBeNull();
    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toMatchObject({
      kind: 'checkout', billingAccount: { id: session.billingAccountId }, checkoutSession: { checkoutSessionId: session.checkoutSessionId }
    });
    expect(verifyCheckoutBinding).toHaveBeenCalledExactlyOnceWith({
      recordedProviderSubscriptionId: 'sub_paid', providerProductId: SOLD, kind: 'subscription',
      providerSubscriptionId: 'sub_paid', providerChargeId: undefined
    });

    await env.patchSession({ status: 'succeeded' });
    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toBeNull();
    expect(verifyCheckoutBinding).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'as its checkout ID', stored: { providerCheckoutId: 'pay_paid' }, reference: { providerCheckoutId: 'pay_paid' } },
    {
      name: 'beside its recorded subscription, for a later charge',
      stored: { providerCheckoutId: 'pay_first', providerSubscriptionId: 'sub_paid' }, reference: { providerCheckoutId: 'pay_first' }
    },
    {
      name: 'only as its recorded subscription',
      stored: { providerCheckoutId: null, providerSubscriptionId: 'sub_paid' }, reference: { recordedProviderSubscriptionId: 'sub_paid' }
    }
  ])('finds a payment-link checkout stored $name, with or without a native session ID', async ({ stored, reference }) => {
    const env = await openThenMovePrice();
    await env.patchSession(stored);
    const session = (await env.session())!;
    const verifyCheckoutBinding = vi.fn(async () => true);
    const deps = { db: env.db, namespace: 'billfn', catalog: env.billfnConfig.catalog, providers: {
      dodo: { ...env.billfnConfig.providers.dodo!, verifyCheckoutBinding }
    } };
    const { billingState } = paidEvent(session.checkoutSessionId, SOLD);
    const native = { ...billingState, raw: { ...billingState.raw, checkout_session_id: 'cks_native' } };

    await expect(resolveDodoOwnershipEvidence(deps, { provider: 'dodo', state: native, billingAccountId: 'ba_user_another' })).resolves.toBeNull();
    expect(verifyCheckoutBinding).not.toHaveBeenCalled();
    for (const state of [native, billingState]) {
      await expect(resolveDodoOwnershipEvidence(deps, { provider: 'dodo', state })).resolves.toMatchObject({
        kind: 'checkout', billingAccount: { id: session.billingAccountId }, checkoutSession: { checkoutSessionId: session.checkoutSessionId }
      });
      expect(verifyCheckoutBinding).toHaveBeenLastCalledWith({
        ...reference, providerProductId: SOLD, kind: 'subscription', providerSubscriptionId: 'sub_paid', providerChargeId: 'pay_paid'
      });
    }
    verifyCheckoutBinding.mockResolvedValue(false);
    await expect(resolveDodoOwnershipEvidence(deps, { provider: 'dodo', state: native })).resolves.toBeNull();
  });

  it('does not use a checkout stored under another session, or a metadata hint, for a native session ID', async () => {
    const env = await openProductCheckout(catalog);
    const session = (await env.session())!;
    const verifyCheckoutBinding = vi.fn(async () => true);
    const deps = { db: env.db, namespace: 'billfn', catalog, providers: {
      dodo: { ...env.billfnConfig.providers.dodo!, verifyCheckoutBinding }
    } };
    const { billingState } = paidEvent(session.checkoutSessionId, SOLD, { billfn_checkout_session_id: session.checkoutSessionId });
    const state = { ...billingState, raw: { ...billingState.raw, checkout_session_id: 'cks_native' } };

    await expect(resolveDodoOwnershipEvidence(deps, { provider: 'dodo', state })).resolves.toBeNull();
    await env.patchSession({ providerSubscriptionId: 'sub_paid', providerChargeId: 'pay_paid' });
    await expect(resolveDodoOwnershipEvidence(deps, { provider: 'dodo', state })).resolves.toBeNull();
    expect(verifyCheckoutBinding).not.toHaveBeenCalled();
  });

  it('finds the checkout by the ID Dodo named for a notice that carries neither a checkout ID nor a hint', async () => {
    const env = await openProductCheckout(catalog);
    const session = (await env.session())!;
    const verifyCheckoutBinding = vi.fn(async () => true);
    const resolve = (state: Partial<BillFnVerifiedBillingState>, checkoutReferenceId?: string) => resolveDodoOwnershipEvidence({
      db: env.db, namespace: 'billfn', catalog, providers: { dodo: { ...env.billfnConfig.providers.dodo!, verifyCheckoutBinding } }
    }, { provider: 'dodo', checkoutReferenceId, state: { ...paidEvent('', SOLD).billingState, ...state } });
    const paymentProviderCheckoutId = session.providerCheckoutId!;

    await expect(resolve({ paymentProviderCheckoutId })).resolves.toMatchObject({
      kind: 'checkout', billingAccount: { id: session.billingAccountId }, checkoutSession: { checkoutSessionId: session.checkoutSessionId }
    });
    expect(verifyCheckoutBinding).toHaveBeenCalledExactlyOnceWith({
      providerCheckoutId: paymentProviderCheckoutId, providerProductId: SOLD, kind: 'subscription',
      providerSubscriptionId: 'sub_paid', providerChargeId: 'pay_paid'
    });
    // The ID only finds the checkout. Dodo still has to confirm it.
    verifyCheckoutBinding.mockResolvedValue(false);
    await expect(resolve({ paymentProviderCheckoutId })).resolves.toBeNull();

    // A notice that names another checkout than Dodo did contradicts it, whichever of the two BillFn recorded.
    verifyCheckoutBinding.mockClear().mockResolvedValue(true);
    for (const [named, verified] of [[paymentProviderCheckoutId, 'cks_other'], ['cks_other', paymentProviderCheckoutId]]) {
      await expect(resolve({
        raw: { checkout_session_id: named }, paymentProviderCheckoutId: verified
      }, session.checkoutSessionId)).resolves.toBeNull();
    }
    expect(verifyCheckoutBinding).not.toHaveBeenCalled();
  });

  it('finds the checkout a restored subscription names in its record when the purchase reference names none', async () => {
    const env = await openThenMovePrice();
    const session = (await env.session())!;
    const verifyCheckoutBinding = vi.fn(async () => true);
    const deps = { db: env.db, namespace: 'billfn', catalog: env.billfnConfig.catalog, providers: {
      dodo: { ...env.billfnConfig.providers.dodo!, verifyCheckoutBinding }
    } };
    const { billingState } = paidEvent('', SOLD, { billfn_checkout_session_id: session.checkoutSessionId });
    // A restore passes its purchase reference, here the subscription ID, as the checkout reference.
    const input = { provider: 'dodo' as const, checkoutReferenceId: 'sub_paid', state: { ...billingState, providerChargeId: undefined } };

    await expect(resolveDodoOwnershipEvidence(deps, { ...input, billingAccountId: 'ba_user_another' })).resolves.toBeNull();
    expect(verifyCheckoutBinding).not.toHaveBeenCalled();
    await expect(resolveDodoOwnershipEvidence(deps, { ...input, billingAccountId: session.billingAccountId })).resolves.toMatchObject({
      kind: 'checkout', billingAccount: { id: session.billingAccountId }, checkoutSession: { checkoutSessionId: session.checkoutSessionId }
    });
    expect(verifyCheckoutBinding).toHaveBeenCalledExactlyOnceWith({
      providerCheckoutId: session.providerCheckoutId, providerProductId: SOLD, kind: 'subscription',
      providerSubscriptionId: 'sub_paid', providerChargeId: undefined
    });
    verifyCheckoutBinding.mockResolvedValue(false);
    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toBeNull();
  });

  it('keeps the owner of a charge-only binding when a later state adds its subscription', async () => {
    const env = await openProductCheckout(catalog);
    const [bound] = await env.pay(SOLD, { providerSubscriptionId: undefined });
    const patchBinding = (data: Record<string, unknown>) => env.db.updateMany({
      model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: bound!.id }], data
    });
    await patchBinding({ providerSubscriptionId: null, providerChargeId: 'pay_paid' });
    const verifyCheckoutBinding = vi.fn(async () => true);
    const deps = { db: env.db, namespace: 'billfn', catalog, providers: {
      dodo: { ...env.billfnConfig.providers.dodo!, verifyCheckoutBinding }
    } };
    const input = { provider: 'dodo' as const, state: paidEvent('', SOLD).billingState };

    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toMatchObject({
      kind: 'existing_owner', billingAccount: { id: bound!.billingAccountId }, subscription: { id: bound!.id }
    });
    await expect(resolveDodoOwnershipEvidence(deps, { ...input, billingAccountId: 'ba_user_another' })).resolves.toBeNull();

    // Another row that holds the subscription, or another subscription on this row, contradicts the state.
    const other = { ...bound!, id: 'bsub_other', providerSubscriptionId: 'sub_paid', providerChargeId: 'pay_other' };
    await env.db.create({ model: 'subscriptions', namespace: 'billfn', data: other });
    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toBeNull();
    await env.db.deleteMany({ model: 'subscriptions', namespace: 'billfn', where: [{ field: 'id', operator: 'eq', value: other.id }] });
    await patchBinding({ providerSubscriptionId: 'sub_other' });
    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toBeNull();
    expect(verifyCheckoutBinding).not.toHaveBeenCalled();
  });

  it('requires provider proof for a metadata reference and keeps existing-owner renewals separate', async () => {
    const env = await openProductCheckout(catalog);
    const session = (await env.session())!;
    const adapter = env.billfnConfig.providers.dodo!;
    const verifyCheckoutBinding = vi.fn(async () => false);
    const deps = { db: env.db, namespace: 'billfn', catalog, providers: { dodo: { ...adapter, verifyCheckoutBinding } } };
    const event = paidEvent(session.checkoutSessionId, SOLD, { billfn_checkout_session_id: session.checkoutSessionId });
    const input = { provider: 'dodo' as const, state: event.billingState };

    await expect(resolveDodoOwnershipEvidence(deps, input)).resolves.toBeNull();
    expect(verifyCheckoutBinding).toHaveBeenCalledTimes(1);
    expect(await env.rows('subscriptions')).toEqual([]);

    // Use the existing webhook path to link the reference. The new resolver is still dormant on that path.
    await env.pay(SOLD);
    const renewal = { ...input, state: { ...input.state, providerChargeId: 'pay_renewal' } };
    await expect(resolveDodoOwnershipEvidence(deps, renewal)).resolves.toMatchObject({
      kind: 'existing_owner', billingAccount: { id: session.billingAccountId }, subscription: { providerSubscriptionId: 'sub_paid' }
    });
    expect(verifyCheckoutBinding).toHaveBeenCalledTimes(1);
  });

  async function nativeRenewalProof(storedChargeId?: string) {
    const env = await openProductCheckout(catalog);
    await env.patchSession({ providerCheckoutId: 'cks_native', providerChargeId: storedChargeId ?? null });
    const session = (await env.session())!;
    const adapter = env.billfnConfig.providers.dodo!;
    const capabilities = { ...adapter.capabilities, checkoutBindingProofPayment: !storedChargeId };
    const verifyCheckoutBinding = vi.fn(async ({ includeProofPayment }: BillFnVerifyCheckoutBindingInput) =>
      includeProofPayment ? { providerChargeId: 'pay_original' } : true
    );
    const deps = { db: env.db, namespace: 'billfn', catalog, providers: { dodo: { ...adapter, capabilities, verifyCheckoutBinding } } };
    const state = { ...paidEvent(session.checkoutSessionId, SOLD).billingState, raw: { checkout_session_id: 'cks_native' } };
    return { ...env, session, resolve: () => resolveDodoOwnershipEvidence(deps, { provider: 'dodo', state }) };
  }

  it.each(['providerChargeId', 'providerCheckoutId'] as const)(
    'rejects a payment learned from a native checkout when another checkout stores it as %s',
    async (field) => {
      const { db, session, resolve } = await nativeRenewalProof();
      await db.create({ model: 'checkoutSessions', namespace: 'billfn', data: {
        ...session, id: 'checkout_other', checkoutSessionId: 'checkout_other', billingAccountId: 'ba_other',
        providerCheckoutId: 'cks_other', [field]: 'pay_original'
      } });
      await expect(resolve()).resolves.toBeNull();
    }
  );

  it('rejects a payment learned from a native checkout when another subscription holds it', async () => {
    const { db, session, resolve } = await nativeRenewalProof();
    await db.create({ model: 'subscriptions', namespace: 'billfn', data: {
      id: 'bsub_other', billingAccountId: 'ba_other', planKey: session.planKey, priceId: session.priceId,
      provider: 'dodo', providerSubscriptionId: 'sub_other', providerChargeId: 'pay_original',
      status: 'active', autoRenew: true, createdAt: session.createdAt, updatedAt: session.updatedAt
    } satisfies BillFnSubscription });
    await expect(resolve()).resolves.toBeNull();
  });

  it('accepts an uncontested payment learned from a native checkout for a later renewal', async () => {
    const { resolve, session } = await nativeRenewalProof();
    await expect(resolve()).resolves.toMatchObject({ kind: 'checkout', billingAccount: { id: session.billingAccountId } });
  });

  it.each([
    { source: 'stored on the checkout', storedChargeId: 'pay_original' },
    { source: 'learned from the provider', storedChargeId: undefined }
  ])('rejects a retired payment $source', async ({ storedChargeId }) => {
    const { db, session, resolve } = await nativeRenewalProof(storedChargeId);
    await db.create({ model: 'replacedProviderReferences', namespace: 'billfn', data: {
      id: 'rpr_original', provider: 'dodo', providerReference: 'pay_original', subscriptionId: 'bsub_old',
      billingAccountId: session.billingAccountId, replacedAt: session.updatedAt,
      createdAt: session.updatedAt, updatedAt: session.updatedAt
    } });
    await expect(resolve()).resolves.toBeNull();
  });

  it('propagates a failed read for other checkouts that hold the verified payment', async () => {
    const { hooks, resolve } = await nativeRenewalProof();
    const failure = new Error('checkout lookup failed');
    hooks.afterFindMany = ({ model, where }) => {
      if (model === 'checkoutSessions' && where?.some(({ value }) => value === 'pay_original')) throw failure;
    };
    await expect(resolve()).rejects.toBe(failure);
  });

  it('stores the sold product in its own optional column', () => {
    const table = getSchema().schemas.find(({ modelName }) => modelName === 'checkoutSessions');
    expect(table?.fields.providerProductId).toEqual({ type: 'string', required: false });
  });

  it('links a payment of the recorded product after the price changes', async () => {
    const env = await openThenMovePrice();

    expect(await env.pay(SOLD)).toEqual([
      expect.objectContaining({
        planKey: 'enterprise',
        priceId: 'price_enterprise_month',
        providerSubscriptionId: 'sub_paid',
        currentPeriodStart: '2026-11-20T00:00:00.000Z',
        currentPeriodEnd: '2026-12-20T00:00:00.000Z'
      })
    ]);
    expect(await env.session()).toMatchObject({ providerProductId: SOLD, status: 'succeeded' });
  });

  it('requires the recorded product after the price changes', async () => {
    const env = await openThenMovePrice();

    expect(await env.pay(CURRENT)).toEqual([]);
    expect(await env.session()).toMatchObject({ providerProductId: SOLD, status: 'requires_action' });
  });

  it('does not take an adapter value naming another catalog price as the sold product', async () => {
    const env = await openThenMovePrice();
    env.collidePriceId();

    // The adapter reports the starter price by its id; the record names no product.
    expect(await env.pay(SOLD, { providerProductId: SOLD, raw: { metadata: {} } })).toEqual([]);
    const session = await env.session();
    expect(session).toMatchObject({ providerProductId: SOLD, status: 'requires_action' });
    expect(session?.providerSubscriptionId ?? null).toBeNull();
  });

  it('requires the notice product when only the adapter matches a previous catalog product', async () => {
    const env = await openThenMovePrice();

    expect(await env.pay(undefined, { providerProductId: SOLD })).toEqual([]);
    expect(await env.session()).toMatchObject({ providerProductId: SOLD, status: 'requires_action' });
  });

  it('requires the checkout plan when the notice also resolves a catalog price', async () => {
    const env = await openThenMovePrice();
    env.collidePriceId();

    expect(await env.pay(SOLD, { providerProductId: SOLD })).toEqual([]);
    expect(await env.session()).toMatchObject({ providerProductId: SOLD, status: 'requires_action' });
  });

  type CheckoutProductCase = {
    name: string;
    rawProduct?: string;
    adapterProduct?: string;
    catalogChange?: 'reassignment' | 'replacement' | 'price removal';
    oldCheckout?: true;
    linked: boolean;
  };

  const productCases: CheckoutProductCase[] = [
    { name: 'requires the recorded product in the notice after reassignment', rawProduct: STARTER, catalogChange: 'reassignment', linked: false },
    { name: 'requires the recorded product for adapter confirmation after reassignment', adapterProduct: STARTER, catalogChange: 'reassignment', linked: false },
    { name: 'checks the notice product against the price on an old checkout', rawProduct: STARTER, oldCheckout: true, linked: false },
    { name: 'checks the adapter product against the price on an old checkout', adapterProduct: STARTER, oldCheckout: true, linked: false },
    { name: 'requires a matching price for the notice product on an old checkout', rawProduct: 'pdt_other', oldCheckout: true, linked: false },
    { name: 'uses the current price for the notice product on an old checkout', rawProduct: STARTER, oldCheckout: true, catalogChange: 'reassignment', linked: true },
    { name: 'uses the current price for the adapter product on an old checkout', adapterProduct: STARTER, oldCheckout: true, catalogChange: 'reassignment', linked: true },
    { name: 'uses the notice product when the adapter names the checkout price', rawProduct: STARTER, adapterProduct: CHECKOUT_PRICE, linked: false },
    { name: 'accepts the adapter checkout price when the notice has no product', adapterProduct: CHECKOUT_PRICE, linked: true },
    { name: 'accepts the adapter product when the checkout price still sells it', adapterProduct: SOLD, catalogChange: 'price removal', linked: true },
    { name: 'links when the notice names the recorded product', rawProduct: SOLD, linked: true },
    { name: 'links when the adapter and price name the recorded product', adapterProduct: SOLD, linked: true },
    { name: 'links when the notice names the recorded product after replacement', rawProduct: SOLD, catalogChange: 'replacement', linked: true },
    { name: 'links when the notice names the current product on an old checkout', rawProduct: SOLD, oldCheckout: true, linked: true }
  ];

  describe.each([false, true])('notice includes billing account %s', (withAccount) => {
    it.each(productCases)('$name', async ({ rawProduct, adapterProduct, catalogChange, oldCheckout, linked }) => {
      const checkoutCatalog = structuredClone(catalog);
      const [enterprise, starter] = checkoutCatalog.plans;
      const checkoutPrice = enterprise!.prices[0]!;
      const starterPrice = starter!.prices[0]!;
      if (catalogChange === 'price removal') starterPrice.priceId = SOLD;

      const queue = new MemoryQueueAdapter<BillFnQueuedJob>();
      const env = await openProductCheckout(checkoutCatalog, { queue });
      if (oldCheckout) await env.patchSession({ providerProductId: null });

      expect(await env.pay(rawProduct, { providerProductId: adapterProduct }, withAccount)).toEqual([]);
      switch (catalogChange) {
        case 'reassignment':
          checkoutPrice.providerProductId = STARTER;
          starterPrice.providerProductId = 'pdt_starter_month_v2';
          break;
        case 'replacement':
          checkoutPrice.providerProductId = CURRENT;
          break;
        case 'price removal':
          starter!.prices = [];
          break;
      }
      const job = await createBillFnReconciliationWorker(env.billfnConfig).runNext();
      expect(job?.status).toBe('succeeded');

      const session = await env.session();
      expect(session?.providerSubscriptionId ?? null).toBe(linked ? 'sub_paid' : null);
      expect(session?.status).toBe(linked ? 'succeeded' : 'requires_action');
      if (!withAccount) {
        const subscriptions = await env.rows<BillFnSubscription>('subscriptions');
        expect(subscriptions.map(({ planKey }) => planKey)).toEqual(linked ? ['enterprise'] : []);
        expect(await env.rows('unlinkedWebhookEvents')).toHaveLength(linked ? 0 : 1);
      }
    });
  });

  const catalogAgreementCases = [
    {
      name: 'keeps both notices waiting when the catalog plan differs and no account is named',
      catalogChange: 'another plan', withAccount: false, linked: false, expectedPlan: undefined, paymentFirst: false
    },
    {
      name: 'uses the named account when the checkout plan differs',
      catalogChange: 'another plan', withAccount: true, linked: false, expectedPlan: 'enterprise', paymentFirst: false
    },
    {
      name: 'keeps the checkout plan when another price sells its product',
      catalogChange: 'same plan', withAccount: false, linked: true, expectedPlan: 'starter', paymentFirst: false
    },
    {
      name: 'keeps the checkout plan when its recorded product leaves the catalog',
      catalogChange: 'removed', withAccount: false, linked: true, expectedPlan: 'starter', paymentFirst: false
    }
  ];

  it.each([
    ...catalogAgreementCases,
    ...catalogAgreementCases.filter(({ linked }) => linked).map((testCase) => ({
      ...testCase, name: `${testCase.name} (payment first)`, paymentFirst: true
    }))
  ])('$name', async ({ catalogChange, withAccount, linked, expectedPlan, paymentFirst }) => {
    const checkoutCatalog = structuredClone(catalog);
    const [enterprise, starter] = checkoutCatalog.plans;
    const soldPrice = starter!.prices[0]!;
    const queue = new MemoryQueueAdapter<BillFnQueuedJob>();
    const env = await openProductCheckout(checkoutCatalog, { planKey: 'starter', queue });
    const worker = createBillFnReconciliationWorker(env.billfnConfig);
    soldPrice.providerProductId = 'pdt_starter_month_v2';
    if (catalogChange === 'another plan') enterprise!.prices[0]!.providerProductId = STARTER;
    if (catalogChange === 'same plan') {
      starter!.prices.push({ ...soldPrice, priceId: 'price_starter_current', providerProductId: STARTER });
    }

    const waiting: string[] = [];
    const noticeTypes = ['subscription.active', 'payment.succeeded'];
    if (paymentFirst) noticeTypes.reverse();
    for (const [index, type] of noticeTypes.entries()) {
      const notice = {
        type, providerEventId: `evt_checkout_${index}`, occurredAt: `2026-11-20T00:0${index}:00.000Z`
      };
      await env.pay(STARTER, {}, withAccount, notice);
      expect(await worker.runNext()).toMatchObject({ status: 'succeeded' });
      const session = await env.session();
      expect.soft(session?.providerSubscriptionId ?? null).toBe(linked ? 'sub_paid' : null);
      expect.soft(session?.status).toBe(linked ? 'succeeded' : 'requires_action');
      const subscriptions = await env.rows<BillFnSubscription>('subscriptions');
      expect.soft(subscriptions.map(({ planKey }) => planKey)).toEqual(expectedPlan ? [expectedPlan] : []);
      if (expectedPlan) {
        expect.soft(subscriptions[0]?.metadata?.billfnProviderEventOccurredAt).toBe(notice.occurredAt);
      } else {
        waiting.push(notice.providerEventId);
      }
      const retained = await env.rows<BillFnUnlinkedWebhookEvent>('unlinkedWebhookEvents');
      expect.soft(retained.map(({ providerEventId, status }) => ({ providerEventId, status })))
        .toEqual(waiting.map((providerEventId) => ({ providerEventId, status: 'unlinked' })));
    }
  });

  it('tracks a waiting payment when the billing state omits the recorded product', async () => {
    const moving = structuredClone(catalog);
    const track = vi.fn();
    const env = await openProductCheckout(moving, { metrics: { track } });
    moving.plans[0]!.prices[0]!.providerProductId = CURRENT;

    expect(await env.pay(undefined, { providerProductId: CHECKOUT_PRICE }, false, {
      type: 'payment.succeeded',
      raw: { data: { product_id: SOLD } }
    })).toEqual([]);

    expect(await env.session()).toMatchObject({ status: 'requires_action' });
    expect(await env.rows('unlinkedWebhookEvents')).toEqual([
      expect.objectContaining({ providerEventId: 'evt_checkout_payment', status: 'unlinked' })
    ]);
    expect(track).toHaveBeenCalledWith('billfn.webhook.checkout_reference.dropped', {
      provider: 'dodo',
      providerEventId: 'evt_checkout_payment'
    });
  });

  it.each([undefined, ''])('requires product evidence on an old checkout (%j)', async (product) => {
    const checkoutCatalog = structuredClone(catalog);
    const env = await openProductCheckout(checkoutCatalog);
    await env.patchSession({ providerProductId: null });
    Object.assign(checkoutCatalog.plans[0]!.prices[0]!, { providerProductId: product });

    expect(await env.pay(undefined, { providerProductId: product })).toEqual([]);
    expect(await env.session()).toMatchObject({ status: 'requires_action' });
  });

  it('records the product the provider sells when the price moves while the checkout opens', async () => {
    const moving = structuredClone(catalog);
    const env = await setupRefundTest([], { catalog: moving });
    const open = vi.spyOn(env.billfnConfig.providers.dodo!, 'createCheckout');
    env.hooks.afterCreate = ({ model }) => {
      if (model === 'checkoutSessions') moving.plans[0]!.prices[0]!.providerProductId = CURRENT;
    };

    await env.billfn.createCheckout({ subject: ATTACKER, planKey: 'enterprise', provider: 'dodo', interval: 'month' });

    expect(moving.plans[0]!.prices[0]!.providerProductId).toBe(CURRENT);
    expect(open.mock.calls.map(([{ price }]) => price.providerProductId)).toEqual([SOLD]);
    expect(await env.rows<BillFnCheckoutSession>('checkoutSessions')).toEqual([
      expect.objectContaining({ providerProductId: SOLD })
    ]);
  });

  it.each(['refuses', 'approves'])('asks the hook about a price with inherited fields and %s it', async (decision) => {
    // A price class: every field, including the eligibility tag, is a getter on the prototype.
    const fields = { ...catalog.plans[0]!.prices[0]!, eligibility: 'first-purchase' };
    const prototype = Object.defineProperties({}, Object.fromEntries(
      Object.entries(fields).map(([name, value]) => [name, { get: () => value }])
    ));
    const plan = { ...catalog.plans[0]!, prices: [Object.create(prototype) as typeof fields] };
    const isPriceEligible = vi.fn(() => decision === 'approves');
    const env = await setupRefundTest([], { catalog: { plans: [plan] }, checkout: { isPriceEligible } });
    const open = vi.spyOn(env.billfnConfig.providers.dodo!, 'createCheckout');

    const checkout = env.billfn.createCheckout({
      subject: ATTACKER, planKey: 'enterprise', provider: 'dodo', priceId: 'price_enterprise_month'
    });

    if (decision === 'approves') {
      await expect(checkout).resolves.toMatchObject({ ok: true });
    } else {
      await expect(checkout).rejects.toMatchObject({ code: 'BILLFN_PRICE_NOT_ELIGIBLE' });
    }
    expect(isPriceEligible).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ planKey: 'enterprise', price: expect.objectContaining(fields) })
    );
    const sold = decision === 'approves' ? [SOLD] : [];
    expect(open.mock.calls.map(([{ price }]) => price.providerProductId)).toEqual(sold);
    const sessions = await env.rows<BillFnCheckoutSession>('checkoutSessions');
    expect(sessions.map(({ providerProductId }) => providerProductId)).toEqual(sold);
  });

  it('does not link a payment of a product the caller named when opening the checkout', async () => {
    const forged = { providerProductId: 'pdt_cheap_not_in_catalog' };
    const env = await openThenMovePrice(forged, forged);

    expect(await env.session()).toMatchObject({ providerProductId: SOLD, metadata: forged });
    expect(await env.pay('pdt_cheap_not_in_catalog')).toEqual([]);
  });

  it.each([null, undefined])('does not take metadata of a session without a recorded product (%s) as that product', async (stored) => {
    const env = await openThenMovePrice({ providerProductId: SOLD });
    await env.patchSession({ providerProductId: stored });

    expect((await env.session())?.providerProductId ?? null).toBeNull();
    expect(await env.pay(SOLD)).toEqual([]);
  });
});
