import { createHash } from 'node:crypto';
import type { Adapter } from '@superfunctions/db';
import type { MetricsEmitter } from '@superfunctions/metrics';
import { resolvePlan, toIsoString } from './helpers.js';
import type {
  BillFnBillingEvent,
  BillFnCatalog,
  BillFnCheckoutSession,
  BillFnSubscription,
  BillFnVerifiedBillingState,
  BillingProviderName
} from './types.js';

const TRIAL_CONSUMED = 'subscription.trial_consumed';

type TrialDeps = {
  db: Adapter;
  namespace: string;
  catalog: BillFnCatalog;
  metrics: MetricsEmitter;
  now: () => Date;
};

type TrialStorage = {
  findBillingEvent: (db: Adapter, namespace: string, id: string) => Promise<BillFnBillingEvent | null>;
  recordBillingEvent: (deps: TrialDeps, event: BillFnBillingEvent) => Promise<void>;
  providerReportedProducts: (provider: BillingProviderName, state: BillFnVerifiedBillingState) => string[];
  isImportPending: (subscription: BillFnSubscription) => boolean;
  replacedReferencesOf: (deps: TrialDeps, subscription: BillFnSubscription) => Promise<string[]>;
};

type TrialObservation = {
  billingAccountId: string;
  provider: BillingProviderName;
  /** One verified record of the provider. */
  state: BillFnVerifiedBillingState;
  /** The checkout a webhook's own record names, also when BillFn did not trust it to link the event. */
  checkoutReferenceId?: string;
};

function trialConsumedId(account: string, family: string) {
  const digest = createHash('sha256').update(JSON.stringify([account, family])).digest('base64url');
  return `trial_consumed_${digest}`;
}

/** The provider's own checkout field goes before the metadata, which repeats what the checkout was created with. */
async function findNamedCheckout(deps: TrialDeps, { state, provider, billingAccountId, checkoutReferenceId }: TrialObservation) {
  const metadata = state.raw?.metadata;
  const hint = typeof metadata === 'object' && metadata !== null && 'billfn_checkout_session_id' in metadata
    ? metadata.billfn_checkout_session_id : undefined;
  const native = state.raw?.checkout_session_id;
  const value = [native, checkoutReferenceId, hint]
    .find((reference): reference is string => typeof reference === 'string' && reference !== '');
  // The metadata holds BillFn's own ID. An event's reference can be either, so the provider's ID goes first.
  const fields = value === native ? ['providerCheckoutId'] : value === hint ? ['checkoutSessionId'] : ['providerCheckoutId', 'checkoutSessionId'];
  for (const field of value ? fields : []) {
    const where = Object.entries({ provider, billingAccountId, [field]: value }).map(([name, value]) => ({ field: name, operator: 'eq' as const, value }));
    const found = await deps.db.findOne<BillFnCheckoutSession>({ model: 'checkoutSessions', where, namespace: deps.namespace });
    if (found?.billingAccountId === billingAccountId) return found;
  }
  return undefined;
}

async function findTrialOffer(deps: TrialDeps, storage: TrialStorage, checkout: BillFnCheckoutSession, trialShown: boolean) {
  const offer = await storage.findBillingEvent(deps.db, deps.namespace, `trial_offer_${checkout.checkoutSessionId}`).catch((error) => {
    // An unreadable history must not delay access to a purchase whose price has no trial.
    const price = resolvePlan(deps.catalog, checkout.planKey)?.prices.find((candidate) =>
      candidate.provider === checkout.provider && candidate.priceId === checkout.priceId
    );
    if (trialShown || !price || (price.trialDays ?? 0) > 0) throw error;
    deps.metrics.track('subscription.trial_offer_unavailable', { provider: checkout.provider });
    return null;
  });
  if (offer?.type !== 'checkout.trial_offered' || offer.billingAccountId !== checkout.billingAccountId) return undefined;
  const { family, providerProductId } = offer.payload;
  return typeof family === 'string' ? { family, providerProductId } : undefined;
}

/** An adapter may put a catalog price ID in `providerProductId`; one that names a price of another product proves no product. */
function showsOfferedProduct(deps: TrialDeps, storage: TrialStorage, { provider, state }: TrialObservation, offered: string) {
  if (storage.providerReportedProducts(provider, { ...state, providerProductId: undefined }).includes(offered)) return true;
  return state.providerProductId === offered && !deps.catalog.plans.some(({ prices }) => prices.some((price) =>
    price.provider === provider && price.priceId === offered && price.providerProductId !== offered));
}

async function isTrialRecorded(deps: TrialDeps, storage: TrialStorage, account: string, family: string) {
  const used = await storage.findBillingEvent(deps.db, deps.namespace, trialConsumedId(account, family));
  return used?.type === TRIAL_CONSUMED && used.billingAccountId === account && used.payload.family === family;
}

/** Whether one of the recorded trials was proven by a record of this subscription, also under a reference it has replaced. */
async function hasRecordedTrial(
  deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription, recorded: BillFnBillingEvent[]
) {
  const trials = recorded.filter(({ payload }) => payload.provider === subscription.provider);
  if (trials.length === 0) return false;
  const replaced = await storage.replacedReferencesOf(deps, subscription);
  return trials.some(({ payload }) => (['providerSubscriptionId', 'providerChargeId'] as const).some((field) => {
    const reference = payload[field];
    return typeof reference === 'string' && (reference === subscription[field] || replaced.includes(reference));
  }));
}

export async function hasUsedTrial(deps: TrialDeps, storage: TrialStorage, account: string, family: string) {
  if (await isTrialRecorded(deps, storage, account, family)) return true;
  // A subscription the provider calls trialing blocks its present plan's family, without a lasting record.
  const subscriptions = await deps.db.findMany<BillFnSubscription>({
    model: 'subscriptions',
    where: [{ field: 'billingAccountId', operator: 'eq', value: account }],
    namespace: deps.namespace
  });
  const inTrial = subscriptions.filter((subscription) =>
    subscription.billingAccountId === account && !storage.isImportPending(subscription) &&
    (subscription.status === 'trialing' || subscription.trialEnd) &&
    (resolvePlan(deps.catalog, subscription.planKey)?.family ?? subscription.planKey) === family);
  if (inTrial.length === 0) return false;
  // After a plan change the trial is the one already recorded for the first family, so the new family is still unused.
  const recorded = (await deps.db.findMany<BillFnBillingEvent>({
    model: 'billingEvents',
    where: [
      { field: 'billingAccountId', operator: 'eq', value: account },
      { field: 'type', operator: 'eq', value: TRIAL_CONSUMED }
    ],
    namespace: deps.namespace
  })).filter((event) => event.billingAccountId === account);
  for (const subscription of inTrial) {
    if (!await hasRecordedTrial(deps, storage, subscription, recorded)) return true;
  }
  return false;
}

/**
 * Records that the account used its trial for a plan family. One provider record must show the trial, name the checkout
 * and show the product stored with that checkout's offer. A record that signals a trial without enough evidence emits a
 * metric. Local checkout and subscription bindings never supply evidence.
 */
export async function recordVerifiedTrial(deps: TrialDeps, storage: TrialStorage, observation: TrialObservation) {
  const { state, billingAccountId, provider } = observation;
  const { subscriptionStatus: status } = state;
  if (provider === 'apple' || !['trialing', 'active', 'grace', 'paused'].includes(status)) return;
  const trialDays = provider === 'dodo' && state.providerSubscriptionId ? state.raw?.trial_period_days : undefined;
  const trialShown = status === 'trialing' || (typeof trialDays === 'number' && trialDays > 0);
  const checkout = await findNamedCheckout(deps, observation);
  const offer = checkout && await findTrialOffer(deps, storage, checkout, trialShown);
  if (checkout && offer) {
    if (await isTrialRecorded(deps, storage, billingAccountId, offer.family)) return;
    if (typeof offer.providerProductId === 'string' && showsOfferedProduct(deps, storage, observation, offer.providerProductId)) {
      // The ID makes a repeated or concurrent write keep the first record.
      await storage.recordBillingEvent(deps, {
        id: trialConsumedId(billingAccountId, offer.family),
        billingAccountId,
        type: TRIAL_CONSUMED,
        payload: {
          family: offer.family, provider, checkoutSessionId: checkout.checkoutSessionId,
          providerSubscriptionId: state.providerSubscriptionId, providerChargeId: state.providerChargeId
        },
        createdAt: toIsoString(deps.now())
      });
      return;
    }
  }
  if (trialShown) deps.metrics.track('subscription.trial_origin_unknown', { provider });
}
