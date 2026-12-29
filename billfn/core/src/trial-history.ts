import { createHash } from 'node:crypto';
import type { Adapter } from '@superfunctions/db';
import type { MetricsEmitter } from '@superfunctions/metrics';
import { storedPriceKind } from './entitlement-source.js';
import { createBillFnError } from './errors.js';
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
const TRIAL_ORIGIN = 'subscription.trial_origin';
const CONFIRMED_TRIAL_STATUSES = ['trialing', 'active', 'grace', 'paused'] as const;
export const PENDING_TRIAL_ORIGIN = 'billfnPendingTrialOrigin';

type PendingTrialOrigin = { family: string; reference?: string };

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

function trialOriginId(account: string, provider: BillingProviderName, reference: string) {
  const digest = createHash('sha256').update(JSON.stringify([account, provider, reference])).digest('base64url');
  return `trial_origin_${digest}`;
}

function confirmsTrial(status: SubscriptionStatus) {
  return CONFIRMED_TRIAL_STATUSES.some((confirmed) => confirmed === status);
}

function hasDodoTrial(provider: BillingProviderName, reference: string | undefined, raw: BillFnVerifiedBillingState['raw']) {
  const duration = raw?.trial_period_days;
  return provider === 'dodo' && Boolean(reference) &&
    typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0;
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
  const exact = new Set<string>();
  const matching = new Set<string>();
  for (const plan of deps.catalog.plans) {
    const family = plan.family ?? plan.planKey;
    for (const price of plan.prices) {
      if (price.provider !== provider || price.kind !== 'subscription') continue;
      if (price.priceId === state.providerProductId) exact.add(family);
      if (products.includes(price.providerProductId)) matching.add(family);
    }
  }
  const families = exact.size > 0 ? exact : matching;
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
  if (hint.billfn_billing_account_id !== billingAccountId) return undefined;
  if (storage.checkoutMatchesVerifiedState(deps, provider, state, candidate)) return candidate;
  // A different reported product may be a later plan. A real offer on an unbound checkout
  // makes that product ambiguous until a verified observation ties the checkout to the trial.
  if (hasDodoTrial(provider, reference, state.raw) && !candidate.providerSubscriptionId && !candidate.providerChargeId &&
      await offeredFamily(deps, storage, candidate) !== undefined) return null;
  return undefined;
}

function trialReference(subscription: BillFnSubscription) {
  return subscription.providerSubscriptionId ?? subscription.providerChargeId;
}

export function pendingTrialOrigin(subscription?: BillFnSubscription | null): PendingTrialOrigin | undefined {
  const value = subscription?.metadata?.[PENDING_TRIAL_ORIGIN];
  if (!subscription || typeof value !== 'object' || value === null || !('family' in value) ||
      typeof value.family !== 'string') return undefined;
  const reference = trialReference(subscription);
  if (('reference' in value ? value.reference : undefined) === reference) return { family: value.family, reference };
  return undefined;
}

async function wasTrialConfirmed(deps: TrialDeps, subscription: BillFnSubscription) {
  if (confirmsTrial(subscription.status)) return true;
  const events = await deps.db.findMany<BillFnBillingEvent>({
    model: 'billingEvents',
    where: [
      { field: 'billingAccountId', operator: 'eq', value: subscription.billingAccountId },
      { field: 'type', operator: 'in', value: CONFIRMED_TRIAL_STATUSES.map((status) => `billfn.subscription.${status}`) }
    ],
    namespace: deps.namespace
  });
  return events.some((event) => event.billingAccountId === subscription.billingAccountId &&
    event.payload.subscriptionId === subscription.id && event.payload.provider === subscription.provider);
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
  const pending = pendingTrialOrigin(subscription);
  if (pending) return pending.family;
  const { provider, providerSubscriptionId, status, metadata } = subscription;
  const dodoTrial = hasDodoTrial(provider, providerSubscriptionId, metadata);
  const state = { subscriptionStatus: status, checkoutStatus: 'succeeded', providerSubscriptionId, raw: metadata } as const;
  const checkout = dodoTrial
    ? await observedCheckout(deps, storage, { subscription, provider, state, billingAccountId: subscription.billingAccountId })
    : await boundCheckout(deps, storage, subscription);
  if (checkout === null) return undefined;
  const offer = checkout && await offeredFamily(deps, storage, checkout, allowUnavailable && !dodoTrial && status !== 'trialing');
  // A pre-upgrade checkout may already have ended. Recognize confirmation from its own lifecycle,
  // including Dodo subscriptions from before offer events existed.
  if ((offer !== undefined || dodoTrial) && await wasTrialConfirmed(deps, subscription)) {
    const plan = checkout && resolvePlan(deps.catalog, checkout.planKey);
    return offer ?? (plan ? plan.family ?? plan.planKey : reportedFamily(deps, storage, provider, state));
  }
  if (status === 'trialing') {
    const family = reportedFamily(deps, storage, provider, state);
    if (family !== undefined || storage.providerReportedProducts(provider, state).length > 0) return family;
    // Older adapters could name a price without repeating it in raw. The stored subscription is the
    // remaining evidence from that verification. An explicitly reported unknown product does not fall back.
    const plan = resolvePlan(deps.catalog, subscription.planKey);
    return plan?.family ?? plan?.planKey;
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
    if (subscription.billingAccountId !== account || storage.isImportPending(subscription)) continue;
    const { provider } = subscription;
    const recorded = provider !== 'apple' && storedPriceKind(subscription) !== 'one_time'
      ? await readTrialOrigin(deps, storage, account, provider, trialReference(subscription))
      : undefined;
    if ((recorded ?? await storedTrialFamily(deps, storage, subscription)) === family) return true;
  }
  return false;
}

async function readTrialOrigin(
  deps: TrialDeps, storage: TrialStorage, account: string, provider: BillingProviderName, reference?: string
) {
  if (!reference) return undefined;
  const event = await storage.findBillingEvent(deps.db, deps.namespace, trialOriginId(account, provider, reference));
  if (event?.type === TRIAL_ORIGIN && event.billingAccountId === account && typeof event.payload.family === 'string') {
    return event.payload.family;
  }
  return undefined;
}

async function recordTrialConsumption(
  deps: TrialDeps, storage: TrialStorage, account: string, family: string, provider: BillingProviderName, reference?: string
) {
  const id = trialConsumedId(account, family);
  if (await storage.findBillingEvent(deps.db, deps.namespace, id)) return;
  await storage.recordBillingEvent(deps, {
    id, billingAccountId: account, type: TRIAL_CONSUMED,
    payload: { family, provider, ...(reference ? { reference } : {}) }, createdAt: toIsoString(deps.now())
  });
}

async function recordTrialFamily(
  deps: TrialDeps, storage: TrialStorage, account: string, family: string, provider: BillingProviderName, reference?: string
) {
  if (!reference) return recordTrialConsumption(deps, storage, account, family, provider);
  let origin = await readTrialOrigin(deps, storage, account, provider, reference);
  if (origin === undefined) {
    // Each provider reference keeps its first family, including when the account already used a trial
    // in that family. Read the winner in case concurrent observations used different products.
    await storage.recordBillingEvent(deps, {
      id: trialOriginId(account, provider, reference), billingAccountId: account, type: TRIAL_ORIGIN,
      payload: { family }, createdAt: toIsoString(deps.now())
    });
    origin = await readTrialOrigin(deps, storage, account, provider, reference);
    if (origin === undefined) {
      throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'The recorded trial origin could not be read' });
    }
  }
  await recordTrialConsumption(deps, storage, account, origin, provider, reference);
}

export async function preserveStoredTrial(
  deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription, onWrite: (origin: PendingTrialOrigin) => void
) {
  if (subscription.provider === 'apple') return;
  const family = await storedTrialFamily(deps, storage, subscription, true);
  if (family !== undefined) {
    const reference = trialReference(subscription);
    onWrite({ family, ...(reference ? { reference } : {}) });
    await recordTrialFamily(deps, storage, subscription.billingAccountId, family, subscription.provider, reference);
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
  const dodoTrial = hasDodoTrial(provider, state.providerSubscriptionId, state.raw);
  const checkout = await observedCheckout(deps, storage, observation);
  if (checkout === null) return;
  const plan = checkout && dodoTrial ? resolvePlan(deps.catalog, checkout.planKey) : undefined;
  const origin = (checkout && await offeredFamily(deps, storage, checkout, !dodoTrial && state.subscriptionStatus !== 'trialing')) ??
    (plan && (plan.family ?? plan.planKey));
  if (origin === undefined && !dodoTrial && state.subscriptionStatus !== 'trialing') return;

  let chargeOrigin: string | undefined;
  if (subscription && !subscription.providerSubscriptionId && state.providerSubscriptionId &&
      state.providerChargeId && state.providerChargeId === subscription.providerChargeId) {
    chargeOrigin = await readTrialOrigin(deps, storage, billingAccountId, provider, state.providerChargeId);
  }

  const family = chargeOrigin ?? origin ?? reportedFamily(deps, storage, provider, state);
  if (family !== undefined) {
    await recordTrialFamily(deps, storage, billingAccountId, family, provider, reference);
  } else {
    const recorded = await readTrialOrigin(deps, storage, billingAccountId, provider, reference);
    if (recorded !== undefined) {
      // An interrupted write may have stored the origin before the account-family event.
      await recordTrialConsumption(deps, storage, billingAccountId, recorded, provider, reference);
    } else {
      deps.metrics.track('subscription.trial_origin_unknown', { provider });
    }
  }
}
