import { createHash } from 'node:crypto';
import type { Adapter } from '@superfunctions/db';
import type { MetricsEmitter } from '@superfunctions/metrics';
import { storedPriceKind } from './entitlement-source.js';
import { resolvePlan, toIsoString } from './helpers.js';
import type {
  BillFnBillingEvent,
  BillFnCatalog,
  BillFnCheckoutSession,
  BillFnSubscription,
  BillFnVerifiedBillingState,
  BillingProviderName,
  SubscriptionStatus
} from './types.js';

const TRIAL_CONSUMED = 'subscription.trial_consumed';
const CONFIRMED_TRIAL_STATUSES = ['trialing', 'active', 'grace', 'paused'] as const;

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
  getCheckoutSession: (deps: TrialDeps, id: string) => Promise<BillFnCheckoutSession | null>;
  findCheckoutSessionByProviderRef: (
    deps: TrialDeps, provider: BillingProviderName, subscriptionId?: string, chargeId?: string, checkoutId?: string
  ) => Promise<BillFnCheckoutSession | null>;
  checkoutMatchesSubscription: (checkout: BillFnCheckoutSession, subscription: BillFnSubscription) => boolean;
  checkoutMatchesVerifiedState: (deps: TrialDeps, provider: BillingProviderName, state: BillFnVerifiedBillingState, checkout: BillFnCheckoutSession) => boolean;
  providerReportedProducts: (provider: BillingProviderName, state: BillFnVerifiedBillingState) => string[];
  isImportPending: (subscription: BillFnSubscription) => boolean;
};

type TrialObservation = {
  billingAccountId: string;
  provider: BillingProviderName;
  state: BillFnVerifiedBillingState;
  subscription?: BillFnSubscription | null;
  checkoutSession?: BillFnCheckoutSession;
  verifiedTrialCheckout?: boolean;
};

export function trialCheckoutMatchesBinding(
  checkout: BillFnCheckoutSession, billingAccountId: string, provider: BillingProviderName, reference?: string
) {
  return checkout.billingAccountId === billingAccountId && checkout.provider === provider &&
    (!checkout.providerSubscriptionId || !reference || checkout.providerSubscriptionId === reference);
}

function trialConsumedId(account: string, family: string) {
  const digest = createHash('sha256').update(JSON.stringify([account, family])).digest('base64url');
  return `trial_consumed_${digest}`;
}

function confirmsTrial(status: SubscriptionStatus) {
  return CONFIRMED_TRIAL_STATUSES.some((confirmed) => confirmed === status);
}

async function offeredFamily(deps: TrialDeps, storage: TrialStorage, checkout: BillFnCheckoutSession, allowUnavailable = false) {
  const offer = await storage.findBillingEvent(deps.db, deps.namespace, `trial_offer_${checkout.checkoutSessionId}`).catch((error) => {
    if (!allowUnavailable) throw error;
    const price = resolvePlan(deps.catalog, checkout.planKey)?.prices.find((candidate) =>
      candidate.provider === checkout.provider && candidate.priceId === checkout.priceId
    );
    // An optional history lookup for a price without a catalog trial must not delay restoring access.
    if (!price || (typeof price.trialDays === 'number' && price.trialDays > 0)) throw error;
    deps.metrics.track('subscription.trial_offer_unavailable', { provider: checkout.provider });
    return null;
  });
  if (offer?.type === 'checkout.trial_offered' && offer.billingAccountId === checkout.billingAccountId &&
      typeof offer.payload.family === 'string') {
    return offer.payload.family;
  }
  return undefined;
}

function reportedFamily(
  deps: TrialDeps, storage: TrialStorage, provider: BillingProviderName, state: BillFnVerifiedBillingState
) {
  const products = storage.providerReportedProducts(provider, state);
  const families = new Set(
    deps.catalog.plans.filter((plan) => plan.prices.some((price) => price.provider === provider &&
      price.kind === 'subscription' && products.includes(price.providerProductId)))
      .map((plan) => plan.family ?? plan.planKey)
  );
  return families.size === 1 ? families.values().next().value : undefined;
}

async function boundCheckout(deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription) {
  const { provider, providerCheckoutId, providerSubscriptionId, providerChargeId, billingAccountId } = subscription;
  const bindings = { providerCheckoutId, providerSubscriptionId, providerChargeId };
  for (const [field, value] of Object.entries(bindings)) {
    if (!value) continue;
    const checkouts = await deps.db.findMany<BillFnCheckoutSession>({
      model: 'checkoutSessions',
      where: [
        { field: 'billingAccountId', operator: 'eq', value: billingAccountId },
        { field: 'provider', operator: 'eq', value: provider },
        { field, operator: 'eq', value }
      ],
      orderBy: [{ field: 'createdAt', direction: 'asc' }],
      namespace: deps.namespace
    });
    const matched = checkouts.find((checkout) => checkout.billingAccountId === billingAccountId &&
      checkout[field as keyof typeof bindings] === value && storage.checkoutMatchesSubscription(checkout, subscription));
    if (matched) return matched;
  }
  return undefined;
}

/** A named checkout may be a lookup hint. Only a verified reference or an independently checked match can use it. */
async function observedCheckout(deps: TrialDeps, storage: TrialStorage, observation: TrialObservation) {
  const { subscription, state, provider, billingAccountId, checkoutSession, verifiedTrialCheckout } = observation;
  const reference = state.providerSubscriptionId ?? subscription?.providerSubscriptionId;
  const compatible = (checkout: BillFnCheckoutSession) =>
    trialCheckoutMatchesBinding(checkout, billingAccountId, provider, reference) &&
    (!checkout.providerSubscriptionId || Boolean(reference));
  const bound = subscription && await boundCheckout(deps, storage, subscription);
  if (bound && compatible(bound)) return bound;
  if (checkoutSession) {
    const current = await storage.getCheckoutSession(deps, checkoutSession.checkoutSessionId);
    if (current && (current.checkoutSessionId !== checkoutSession.checkoutSessionId || !compatible(current))) return null;
    if (current && (verifiedTrialCheckout || storage.checkoutMatchesVerifiedState(deps, provider, state, current))) {
      return current;
    }
  }

  if (provider !== 'dodo') return undefined;
  const providerCheckoutId = state.raw?.checkout_session_id;
  if (typeof providerCheckoutId === 'string' && providerCheckoutId) {
    const candidate = await storage.findCheckoutSessionByProviderRef(deps, provider, undefined, undefined, providerCheckoutId);
    if (candidate?.providerCheckoutId === providerCheckoutId) return compatible(candidate) ? candidate : null;
  }
  const metadata = state.raw?.metadata;
  if (typeof metadata !== 'object' || metadata === null) return undefined;
  const hint = metadata as Record<string, unknown>;
  if (typeof hint.billfn_checkout_session_id !== 'string') return undefined;
  const candidate = await storage.getCheckoutSession(deps, hint.billfn_checkout_session_id);
  if (!candidate) return undefined;
  if (candidate.checkoutSessionId !== hint.billfn_checkout_session_id || !compatible(candidate)) return null;
  if (hint.billfn_billing_account_id === billingAccountId &&
      storage.checkoutMatchesVerifiedState(deps, provider, state, candidate)) {
    return candidate;
  }
  return undefined;
}

async function storedTrialFamily(
  deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription, allowUnavailable = false
) {
  if (storage.isImportPending(subscription)) return undefined;
  // StoreKit still controls its own introductory offers. Keep the existing shared-family eligibility read.
  if (subscription.provider === 'apple') {
    return subscription.status === 'trialing' || subscription.trialEnd
      ? resolvePlan(deps.catalog, subscription.planKey)?.family ?? subscription.planKey
      : undefined;
  }
  if (storedPriceKind(subscription) === 'one_time') return undefined;
  const checkout = await boundCheckout(deps, storage, subscription);
  const offer = checkout && await offeredFamily(deps, storage, checkout, allowUnavailable && subscription.status !== 'trialing');
  if (offer !== undefined) {
    if (confirmsTrial(subscription.status)) return offer;
    // A pre-upgrade checkout may already have ended. Its lifecycle events can still show confirmation.
    const events = await deps.db.findMany<BillFnBillingEvent>({
      model: 'billingEvents',
      where: [
        { field: 'billingAccountId', operator: 'eq', value: subscription.billingAccountId },
        { field: 'type', operator: 'in', value: CONFIRMED_TRIAL_STATUSES.map((status) => `billfn.subscription.${status}`) }
      ],
      namespace: deps.namespace
    });
    if (events.some((event) => event.billingAccountId === subscription.billingAccountId &&
      event.payload.subscriptionId === subscription.id && event.payload.provider === subscription.provider)) return offer;
  }
  if (subscription.status === 'trialing') {
    return reportedFamily(deps, storage, subscription.provider, {
      subscriptionStatus: subscription.status, checkoutStatus: 'succeeded', raw: subscription.metadata
    });
  }
  return undefined;
}

export async function hasUsedTrial(deps: TrialDeps, storage: TrialStorage, account: string, family: string) {
  const used = await storage.findBillingEvent(deps.db, deps.namespace, trialConsumedId(account, family));
  if (used?.type === TRIAL_CONSUMED && used.billingAccountId === account && used.payload.family === family) return true;

  // A rollout can start with an already-confirmed subscription, before any consumption events were written.
  const legacy = await deps.db.findMany<BillFnSubscription>({
    model: 'subscriptions',
    where: [{ field: 'billingAccountId', operator: 'eq', value: account }],
    namespace: deps.namespace
  });
  for (const subscription of legacy) {
    if (subscription.billingAccountId === account && await storedTrialFamily(deps, storage, subscription) === family) return true;
  }
  return false;
}

async function recordTrialFamily(
  deps: TrialDeps, storage: TrialStorage, account: string, family: string, provider: BillingProviderName, reference?: string
) {
  const id = trialConsumedId(account, family);
  if (await storage.findBillingEvent(deps.db, deps.namespace, id)) return;
  await storage.recordBillingEvent(deps, {
    id, billingAccountId: account, type: TRIAL_CONSUMED,
    payload: { family, provider, ...(reference ? { reference } : {}) }, createdAt: toIsoString(deps.now())
  });
}

export async function preserveStoredTrial(deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription) {
  if (subscription.provider === 'apple') return;
  const family = await storedTrialFamily(deps, storage, subscription, true);
  if (family !== undefined) {
    await recordTrialFamily(deps, storage, subscription.billingAccountId, family, subscription.provider, subscription.providerSubscriptionId);
  }
}

export async function recordVerifiedTrial(deps: TrialDeps, storage: TrialStorage, observation: TrialObservation) {
  const { billingAccountId, provider, state, subscription } = observation;
  if (provider === 'apple' || !confirmsTrial(state.subscriptionStatus) ||
      (subscription && storedPriceKind(subscription) === 'one_time')) return;
  if (subscription && (subscription.provider !== provider || subscription.billingAccountId !== billingAccountId ||
      (subscription.providerSubscriptionId && state.providerSubscriptionId &&
       subscription.providerSubscriptionId !== state.providerSubscriptionId))) return;
  const reference = state.providerSubscriptionId ?? subscription?.providerSubscriptionId ??
    state.providerChargeId ?? subscription?.providerChargeId;
  const duration = state.raw?.trial_period_days;
  const dodoTrial = provider === 'dodo' && Boolean(state.providerSubscriptionId) &&
    typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0;
  const checkout = await observedCheckout(deps, storage, observation);
  if (checkout === null) return;
  const plan = checkout && dodoTrial ? resolvePlan(deps.catalog, checkout.planKey) : undefined;
  const origin = (checkout && await offeredFamily(deps, storage, checkout, !dodoTrial && state.subscriptionStatus !== 'trialing')) ??
    (plan && (plan.family ?? plan.planKey));
  if (origin !== undefined) {
    await recordTrialFamily(deps, storage, billingAccountId, origin, provider, reference);
    return;
  }
  if (!dodoTrial && state.subscriptionStatus !== 'trialing') return;

  // The provider can repeat trial evidence after a plan change. Keep its first known family when
  // the subscription has no original checkout family to use.
  if (reference) {
    const recorded = await deps.db.findMany<BillFnBillingEvent>({
      model: 'billingEvents',
      where: [{ field: 'billingAccountId', operator: 'eq', value: billingAccountId }, { field: 'type', operator: 'eq', value: TRIAL_CONSUMED }],
      namespace: deps.namespace
    });
    if (recorded.some((event) => event.billingAccountId === billingAccountId &&
      event.payload.provider === provider && event.payload.reference === reference)) return;
  }
  const family = reportedFamily(deps, storage, provider, state);
  if (family !== undefined) {
    await recordTrialFamily(deps, storage, billingAccountId, family, provider, reference);
  } else if (dodoTrial) {
    deps.metrics.track('subscription.trial_origin_unknown', { provider });
  }
}
