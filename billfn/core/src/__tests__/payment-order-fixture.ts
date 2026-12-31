import { memoryAdapter } from '@superfunctions/db/testing';
import { MemoryQueueAdapter } from '@superfunctions/queue';
import { createBillFn, createBillFnReconciliationWorker } from '../index.js';
import type {
  BillFnCatalog,
  BillFnCheckoutSession,
  BillFnConfig,
  BillFnParsedWebhookEvent,
  BillFnProviderAdapter,
  BillFnProviderOperationResult,
  BillFnQueuedJob,
  BillFnRefundAuthorizationInput,
  BillFnSubscription,
  BillFnVerifiedBillingState,
  SubscriptionStatus
} from '../types.js';

type ProviderName = 'dodo' | 'apple';

const tier = (provider: ProviderName, planKey: string, reports: number, product = `pdt_${planKey}`): BillFnCatalog['plans'][number] => ({
  productKey: 'reports',
  planKey,
  displayName: planKey,
  features: { reports: true },
  limits: { reports },
  prices: [{
    priceId: `price_${planKey}`, provider, providerProductId: product, currency: 'USD', amount: reports, kind: 'subscription', interval: 'month'
  }]
});

/** Squad sells Team's product, so that product names no single plan. */
export const catalogOf = (name: ProviderName = 'dodo'): BillFnCatalog => ({
  plans: [
    tier(name, 'basic', 10), tier(name, 'plus', 50), tier(name, 'max', 100), tier(name, 'team', 500), tier(name, 'squad', 900, 'pdt_team')
  ]
});

export const subject = { principalId: 'payment_order_user' };
export const providerSubscriptionId = 'sub_payment_order';
export const providerCheckoutId = 'checkout_payment_order';
/** The provider's own checkout reference, as the adapter reports it. */
export const fromCheckout = { checkoutReferenceId: providerCheckoutId, checkoutReferenceSource: 'provider' as const };
/** A second of the minute every order in these tests happens in. */
export const at = (second: string) => `2026-11-10T00:00:${second}Z`;

/** What the provider holds; without a plan its record names no product. */
export function state(plan?: string, subscriptionStatus: SubscriptionStatus = 'active'): BillFnVerifiedBillingState {
  return {
    subscriptionStatus,
    checkoutStatus: 'succeeded',
    providerSubscriptionId,
    autoRenew: !['canceled', 'expired', 'failed'].includes(subscriptionStatus),
    raw: { subscription_id: providerSubscriptionId, ...(plan ? { product_id: `pdt_${plan}` } : {}) }
  };
}

/** A payment of the subscription, which names no product. */
export const payment = (id: string): BillFnVerifiedBillingState => ({
  ...state(), providerChargeId: id, raw: { payment_id: id, subscription_id: providerSubscriptionId }
});

export type Subscriber = Awaited<ReturnType<typeof subscriber>>;

/**
 * A customer of Basic whose provider answers what the test sets. `verified: false` leaves the checkout open.
 * Every store and provider call can be interrupted once, to place another message in the middle of it.
 */
export async function subscriber(
  queued = false, verified = true, onEvent?: BillFnConfig['onEvent'], catalog?: BillFnCatalog, name: ProviderName = 'dodo'
) {
  catalog ??= catalogOf(name);
  const db = memoryAdapter({ debug: false });
  // The adapter runs one transaction at a time, so a message placed inside another's write would wait for it forever.
  db.capabilities = { ...db.capabilities, transactions: { ...db.capabilities.transactions, supported: false } };
  const updateMany = db.updateMany.bind(db);
  let interruptWrite: (() => Promise<unknown>) | undefined;
  db.updateMany = async (args) => {
    if (args.model === 'subscriptions' && interruptWrite) {
      const interrupt = interruptWrite;
      interruptWrite = undefined;
      await interrupt();
    }
    return updateMany(args);
  };
  const approvals: BillFnRefundAuthorizationInput[] = [];
  let events = 0;

  const operate = async () => ({ operationStatus: 'applied' as const, billingState: await env.operation() });
  const provider: BillFnProviderAdapter = {
    provider: name,
    capabilities: {
      createCheckout: true, verifyCheckout: true, cancelSubscription: true, syncSubscription: true, restorePurchases: true,
      webhookIngestion: true, importSubscription: true, refundCharge: true
    },
    createCheckout: async () => ({ status: 'requires_action', checkoutUrl: 'https://billing.example.test/checkout', providerCheckoutId }),
    verifyCheckout: () => env.verify(),
    restorePurchases: async () => [await env.verify()],
    importSubscription: () => env.verify(),
    async fetchSubscription() {
      env.reads += 1;
      await env.beforeRead?.();
      const live = env.live;
      if (live instanceof Error) throw live;
      return live;
    },
    cancelSubscription: operate,
    resumeSubscription: operate,
    refundCharge: operate,
    changeSubscription: () => env.change(),
    parseWebhook: async ({ rawBody }) => JSON.parse(rawBody) as BillFnParsedWebhookEvent[]
  };
  const config: BillFnConfig = {
    db,
    catalog,
    providers: { [name]: provider },
    now: () => new Date(env.now),
    auth: { resolveSubject: () => subject },
    refunds: { authorize: (input) => { approvals.push(input); return true; } },
    ...(queued ? { queue: new MemoryQueueAdapter<BillFnQueuedJob>() } : {}),
    ...(onEvent ? { onEvent } : {})
  };
  const billfn = createBillFn(config);
  const worker = queued ? createBillFnReconciliationWorker(config) : undefined;
  const post = (path: string, body: unknown) => billfn.router.handle(new Request(`https://billfn.example.test/billfn${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }));
  const stored = async () => (await db.findMany<BillFnSubscription>({ model: 'subscriptions', namespace: 'billfn', where: [] }))[0]!;
  const event = (
    billingState: BillFnVerifiedBillingState, occurredAt: string, type: string, extra: Partial<BillFnParsedWebhookEvent> = {}
  ): BillFnParsedWebhookEvent => ({
    providerEventId: `evt_payment_order_${events += 1}`, type, signatureVerified: true, occurredAt,
    providerSubscriptionId: billingState.providerSubscriptionId, providerChargeId: billingState.providerChargeId,
    billingState, raw: { type, data: billingState.raw ?? {} }, ...extra
  });

  const env = {
    db, billfn, approvals, worker, stored,
    now: '2026-11-01T00:00:00.000Z',
    reads: 0,
    live: state('basic') as BillFnVerifiedBillingState | Error,
    beforeRead: undefined as (() => Promise<void>) | undefined,
    /** Answers a verification, a restore and an import. */
    verify: async (): Promise<BillFnVerifiedBillingState> => ({ ...state('basic'), providerChargeId: 'pay_first' }),
    /** Answers a cancel, a resume and a refund. */
    operation: async (): Promise<BillFnVerifiedBillingState | undefined> => state(),
    change: async (): Promise<BillFnProviderOperationResult> => ({ operationStatus: 'requires_action' }),
    beforeWrite(interrupt: () => Promise<unknown>) { interruptWrite = interrupt; },
    async deliver(billingState: BillFnVerifiedBillingState, occurredAt: string, type = 'subscription.updated', extra?: Partial<BillFnParsedWebhookEvent>) {
      const response = await post(`/webhooks/${name}`, [event(billingState, occurredAt, type, extra)]);
      if (!response.ok) throw new Error(`delivery failed: ${await response.text()}`);
      await worker?.runNext();
    },
    /** A delivery of one plan message; every call sends the same event again. */
    planDelivery(live: BillFnVerifiedBillingState, occurredAt: string) {
      const sent = event(live, occurredAt, 'subscription.plan_changed');
      return (billingState = live) => post(`/webhooks/${name}`, [{ ...sent, billingState }]);
    },
    pay: (id: string, occurredAt: string, extra?: Partial<BillFnParsedWebhookEvent>) => env.deliver(payment(id), occurredAt, 'payment.succeeded', extra),
    ask: (plan: string) => billfn.changeSubscription({ subject, targetPriceId: `price_${plan}` }),
    async verifyCheckout() {
      return billfn.verifyCheckout({ subject, checkoutSessionId });
    },
    async mutate(call: 'cancel' | 'resume' | 'refund') {
      if (call === 'cancel') return billfn.cancelSubscription({ subject });
      return call === 'resume' ? billfn.resumeSubscription({ subject }) : billfn.refundCharge({ subject });
    },
    refundThroughRouter: (providerChargeId?: string) => post('/subscriptions/refund', { providerChargeId }),
    sync: async () => billfn.syncSubscription({ subject, subscriptionId: (await stored()).id }),
    verifyBy: {
      'a repeated verification': () => env.verifyCheckout(),
      'a restore': () => billfn.restorePurchases({ subject, planKey: 'basic', provider: name, purchaseReference: providerCheckoutId }),
      'a repeated import': async () => billfn.services.subscriptions.import({
        billingAccountId: (await stored()).billingAccountId, planKey: 'basic', provider: name, providerSubscriptionId,
        operator: { id: 'operator_payment_order' }
      })
    },
    checkout: async () => (await db.findMany<BillFnCheckoutSession>({ model: 'checkoutSessions', namespace: 'billfn', where: [] }))[0]!,
    async requests() {
      return (await db.findMany<{ targetPriceId: string; status: string }>({ model: 'subscriptionChangeRequests', namespace: 'billfn', where: [] }))
        .map(({ targetPriceId, status }) => `${targetPriceId} ${status}`);
    },
    /** What the customer has: the stored subscription and the access it gives. */
    async customer() {
      const { priceId, status, providerChargeId } = await stored();
      const read = await billfn.getEntitlements(subject);
      const entitlements = read.ok ? read.data.entitlements : null;
      return { priceId, status, providerChargeId, plan: entitlements?.planKey, access: entitlements?.status };
    }
  };

  const created = await billfn.createCheckout({ subject, planKey: 'basic', provider: name, interval: 'month' });
  if (!created.ok) throw new Error('expected a checkout');
  const { checkoutSessionId } = created.data.checkoutSession;
  if (verified) await env.verifyCheckout();
  return env;
}
