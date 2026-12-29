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

type TrialReference = { kind: 'providerSubscriptionId' | 'providerChargeId'; id: string };
type PendingTrialOrigin = { reference?: TrialReference } & ({ family: string } | { planKey: string });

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

function trialOriginId(account: string, provider: BillingProviderName, reference: TrialReference) {
  const digest = createHash('sha256').update(JSON.stringify([account, provider, reference.kind, reference.id])).digest('base64url');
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

async function findTrialOffer(deps: TrialDeps, storage: TrialStorage, checkout: BillFnCheckoutSession, allowUnavailable = false) {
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
    const { family, providerProductId } = offer.payload;
    return { family, providerProductId: typeof providerProductId === 'string' ? providerProductId : undefined };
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
  if (!hasDodoTrial(provider, reference, state.raw) || candidate.providerSubscriptionId) return undefined;
  const offer = await findTrialOffer(deps, storage, candidate);
  if (!offer) return undefined;
  // Only unreleased builds wrote offers without a product. If the catalog check
  // above cannot verify one, the offer cannot establish the trial family.
  if (offer.providerProductId === undefined) {
    deps.metrics.track('subscription.trial_origin_unknown', { provider });
    return null;
  }
  // Compare the original product even after its price leaves the catalog. A checkout's
  // unmatched charge ID does not tie it to the later product on a subscription read.
  if (storage.providerReportedProducts(provider, state).includes(offer.providerProductId)) return candidate;
  return null;
}

function trialReference(references: Pick<BillFnSubscription, TrialReference['kind']>): TrialReference | undefined {
  if (references.providerSubscriptionId) return { kind: 'providerSubscriptionId', id: references.providerSubscriptionId };
  if (references.providerChargeId) return { kind: 'providerChargeId', id: references.providerChargeId };
  return undefined;
}

export function pendingTrialOrigin(subscription?: BillFnSubscription | null): PendingTrialOrigin | undefined {
  const value = subscription?.metadata?.[PENDING_TRIAL_ORIGIN];
  if (!subscription || typeof value !== 'object' || value === null) return undefined;
  const saved = 'reference' in value ? value.reference : undefined;
  let reference: TrialReference | undefined;
  if (saved === undefined) {
    if (trialReference(subscription)) return undefined;
  } else {
    if (typeof saved !== 'object' || saved === null || !('kind' in saved) ||
        (saved.kind !== 'providerSubscriptionId' && saved.kind !== 'providerChargeId') ||
        !('id' in saved) || typeof saved.id !== 'string' || !saved.id || saved.id !== subscription[saved.kind]) return undefined;
    reference = { kind: saved.kind, id: saved.id };
  }
  if ('family' in value && typeof value.family === 'string') return { family: value.family, reference };
  if ('planKey' in value && typeof value.planKey === 'string') return { planKey: value.planKey, reference };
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
  if (pending && 'family' in pending) return pending.family;
  const { provider, providerSubscriptionId, metadata } = subscription;
  const status = pending ? 'trialing' : subscription.status;
  const dodoTrial = hasDodoTrial(provider, providerSubscriptionId, metadata);
  const state = { subscriptionStatus: status, checkoutStatus: 'succeeded', providerSubscriptionId, raw: metadata } as const;
  const checkout = dodoTrial
    ? await observedCheckout(deps, storage, { subscription, provider, state, billingAccountId: subscription.billingAccountId })
    : await boundCheckout(deps, storage, subscription);
  if (checkout === null) return undefined;
  const offer = checkout && await findTrialOffer(deps, storage, checkout, allowUnavailable && !dodoTrial && status !== 'trialing');
  const family = offer?.family;
  if (status === 'trialing' && provider !== 'dodo') {
    // The stored selection belongs to this trialing state. Merged raw product fields
    // may have been left by a different observation.
    const plan = resolvePlan(deps.catalog, pending?.planKey ?? subscription.planKey);
    return family ?? plan?.family ?? plan?.planKey;
  }
  // A pre-upgrade checkout may already have ended. Recognize confirmation from its own lifecycle,
  // including Dodo subscriptions from before offer events existed.
  if ((family !== undefined || dodoTrial) && await wasTrialConfirmed(deps, subscription)) {
    const plan = checkout && resolvePlan(deps.catalog, checkout.planKey);
    return family ?? (plan ? plan.family ?? plan.planKey : reportedFamily(deps, storage, provider, state));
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
  deps: TrialDeps, storage: TrialStorage, account: string, provider: BillingProviderName, reference?: TrialReference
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
  deps: TrialDeps, storage: TrialStorage, account: string, family: string, provider: BillingProviderName, reference?: TrialReference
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
  await recordTrialConsumption(deps, storage, account, origin, provider, reference.id);
}

export async function preserveStoredTrial(
  deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription, onWrite: (origin: PendingTrialOrigin) => void
) {
  if (subscription.provider === 'apple' || storedPriceKind(subscription) === 'one_time') return;
  const pending = pendingTrialOrigin(subscription);
  const reference = trialReference(subscription);
  if (!pending && subscription.provider !== 'dodo' && subscription.status === 'trialing') {
    // A required transition may land even if reading the checkout or its offer fails.
    // Keep the verified selection so the next read can check the offer before using it.
    onWrite({ planKey: subscription.planKey, reference });
  }
  const family = await storedTrialFamily(deps, storage, subscription, true);
  if (family !== undefined) {
    onWrite({ family, reference });
    await recordTrialFamily(deps, storage, subscription.billingAccountId, family, subscription.provider, reference);
  }
}

export async function recordVerifiedTrial(deps: TrialDeps, storage: TrialStorage, observation: TrialObservation) {
  const { billingAccountId, provider, state, subscription } = observation;
  if (provider === 'apple' || (subscription && storedPriceKind(subscription) === 'one_time')) return;
  if (subscription && (subscription.provider !== provider || subscription.billingAccountId !== billingAccountId ||
      (subscription.providerSubscriptionId && state.providerSubscriptionId &&
       subscription.providerSubscriptionId !== state.providerSubscriptionId))) return;
  const reference = trialReference({
    providerSubscriptionId: state.providerSubscriptionId ?? subscription?.providerSubscriptionId,
    providerChargeId: state.providerChargeId ?? subscription?.providerChargeId
  });
  if (subscription?.providerChargeId && !subscription.providerSubscriptionId && reference?.kind === 'providerSubscriptionId') {
    // A verified read or mutation of this row can supply the new subscription ID without repeating its original charge.
    const origin = await readTrialOrigin(deps, storage, billingAccountId, provider, {
      kind: 'providerChargeId', id: subscription.providerChargeId
    });
    if (origin !== undefined) {
      await recordTrialFamily(deps, storage, billingAccountId, origin, provider, reference);
      return;
    }
  }
  if (!confirmsTrial(state.subscriptionStatus)) return;
  const dodoTrial = hasDodoTrial(provider, state.providerSubscriptionId, state.raw);
  const checkout = await observedCheckout(deps, storage, observation);
  if (checkout === null) return;
  const plan = checkout && dodoTrial ? resolvePlan(deps.catalog, checkout.planKey) : undefined;
  const offer = checkout && await findTrialOffer(deps, storage, checkout, !dodoTrial && state.subscriptionStatus !== 'trialing');
  const origin = offer?.family ?? plan?.family ?? plan?.planKey;
  if (origin === undefined && !dodoTrial && state.subscriptionStatus !== 'trialing') return;

  const family = origin ?? reportedFamily(deps, storage, provider, state);
  if (family !== undefined) {
    await recordTrialFamily(deps, storage, billingAccountId, family, provider, reference);
  } else {
    const recorded = await readTrialOrigin(deps, storage, billingAccountId, provider, reference);
    if (recorded !== undefined && reference) {
      // An interrupted write may have stored the origin before the account-family event.
      await recordTrialConsumption(deps, storage, billingAccountId, recorded, provider, reference.id);
    } else {
      deps.metrics.track('subscription.trial_origin_unknown', { provider });
    }
  }
}
