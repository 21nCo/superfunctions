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
const TRIAL_UNPROVEN = 'checkout.trial_unproven';
const CONFIRMED_TRIAL_STATUSES = ['trialing', 'active', 'grace', 'paused'] as const;
export const PENDING_TRIAL_ORIGIN = 'billfnPendingTrialOrigin';

type PendingTrialOrigin = { family: string } | { planKey: string };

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
  findCheckoutSessionByProviderRef: (
    deps: TrialDeps, provider: BillingProviderName, subscriptionId?: string, chargeId?: string, checkoutId?: string
  ) => Promise<BillFnCheckoutSession | null>;
  replacedReferencesOf: (deps: TrialDeps, subscription: BillFnSubscription) => Promise<string[]>;
  checkoutMatchesVerifiedState: (deps: TrialDeps, provider: BillingProviderName, state: BillFnVerifiedBillingState, checkout: BillFnCheckoutSession) => Promise<boolean>;
  providerReportedProducts: (provider: BillingProviderName, state: BillFnVerifiedBillingState) => string[];
  isImportPending: (subscription: BillFnSubscription) => boolean;
};

type TrialObservation = {
  /** The BillFn row the state belongs to: as it was before the state is written, or as it was created. */
  subscription: BillFnSubscription;
  state: BillFnVerifiedBillingState;
  checkoutSession?: BillFnCheckoutSession;
  /** The checkout a webhook refers to, also when the reference was not trusted to link the event. */
  checkoutReferenceId?: string;
  /** `named`: the provider's own record names the checkout. `read`: the adapter was asked for this checkout. */
  evidence?: 'named' | 'read';
  /** The caller writes this state to `checkoutSession` next, which binds it to the subscription. */
  bindsCheckout?: boolean;
};

/** `checkout` proves which trial the subscription got. `unproven` is one it refers to that proves nothing. */
type TrialCheckout = { checkout?: BillFnCheckoutSession; unproven?: BillFnCheckoutSession };

function trialConsumedId(account: string, family: string) {
  const digest = createHash('sha256').update(JSON.stringify([account, family])).digest('base64url');
  return `trial_consumed_${digest}`;
}

function confirmsTrial(status: SubscriptionStatus) {
  return CONFIRMED_TRIAL_STATUSES.some((confirmed) => confirmed === status);
}

function hasDodoTrial(provider: BillingProviderName, reference: string | undefined, raw: BillFnVerifiedBillingState['raw']) {
  const duration = raw?.trial_period_days;
  return provider === 'dodo' && Boolean(reference) &&
    typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0;
}

/** An optional history lookup for a checkout or subscription whose price has no catalog trial must not delay restoring access. */
function offersNoTrial(deps: TrialDeps, purchase: Pick<BillFnSubscription, 'planKey' | 'provider' | 'priceId'>) {
  const price = resolvePlan(deps.catalog, purchase.planKey)?.prices.find((candidate) =>
    candidate.provider === purchase.provider && candidate.priceId === purchase.priceId
  );
  return Boolean(price) && !(typeof price?.trialDays === 'number' && price.trialDays > 0);
}

async function findTrialOffer(deps: TrialDeps, storage: TrialStorage, checkout: BillFnCheckoutSession, allowUnavailable = false) {
  const offer = await storage.findBillingEvent(deps.db, deps.namespace, `trial_offer_${checkout.checkoutSessionId}`).catch((error) => {
    if (!allowUnavailable || !offersNoTrial(deps, checkout)) throw error;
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

/**
 * The subscription a checkout belongs to. Before BillFn binds a checkout to a subscription without proof, it records
 * whose checkout it was, so that its own write never becomes the proof. `undefined`: that record could not be read and
 * no trial is at stake, so the checkout proves nothing.
 */
async function checkoutOwner(deps: TrialDeps, storage: TrialStorage, checkout: BillFnCheckoutSession, allowUnavailable: boolean) {
  const event = await storage.findBillingEvent(deps.db, deps.namespace, `trial_unproven_${checkout.checkoutSessionId}`).catch((error) => {
    if (!allowUnavailable || !offersNoTrial(deps, checkout)) throw error;
    return undefined;
  });
  if (event === undefined) return undefined;
  if (event?.type !== TRIAL_UNPROVEN) return { reference: checkout.providerSubscriptionId, contested: false };
  const { providerSubscriptionId } = event.payload;
  return { reference: typeof providerSubscriptionId === 'string' ? providerSubscriptionId : undefined, contested: true };
}

/**
 * The checkout that belongs to the row by a reference it holds, or held before the provider replaced it. `null`: the
 * lookup failed and no trial is at stake.
 */
async function boundCheckout(
  deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription, allowUnavailable: boolean
) {
  const { provider, billingAccountId, providerCheckoutId, providerSubscriptionId, providerChargeId } = subscription;
  const unavailable = (error: unknown) => {
    if (!allowUnavailable || !offersNoTrial(deps, subscription)) throw error;
    return null;
  };
  const replaced = await storage.replacedReferencesOf(deps, subscription).catch(unavailable);
  if (!replaced) return null;
  const bindings = {
    providerCheckoutId: [providerCheckoutId],
    providerSubscriptionId: [providerSubscriptionId, ...replaced],
    providerChargeId: [providerChargeId, ...replaced]
  };
  for (const [field, references] of Object.entries(bindings)) {
    const values = references.filter((value): value is string => Boolean(value));
    if (values.length === 0) continue;
    const checkouts = await deps.db.findMany<BillFnCheckoutSession>({
      model: 'checkoutSessions',
      where: [
        { field: 'billingAccountId', operator: 'eq', value: billingAccountId },
        { field: 'provider', operator: 'eq', value: provider },
        { field, operator: 'in', value: values }
      ],
      orderBy: [{ field: 'createdAt', direction: 'asc' }],
      namespace: deps.namespace
    }).catch(unavailable);
    if (!checkouts) return null;
    for (const checkout of checkouts) {
      const value = checkout[field as keyof typeof bindings];
      if (checkout.billingAccountId !== billingAccountId || !value || !values.includes(value)) continue;
      const owner = await checkoutOwner(deps, storage, checkout, allowUnavailable);
      if (!owner) continue;
      const { reference, contested } = owner;
      if (reference ? reference === providerSubscriptionId || (!contested && replaced.includes(reference)) : !contested) return checkout;
    }
  }
  return undefined;
}

/** The checkout the observation refers to, and whether the provider's own record names it. */
async function referredCheckout(deps: TrialDeps, storage: TrialStorage, observation: TrialObservation) {
  const { subscription: { provider }, state, checkoutSession, checkoutReferenceId, evidence } = observation;
  const find = async (reference: unknown) => {
    if (typeof reference !== 'string' || !reference) return undefined;
    const found = await storage.findCheckoutSessionByProviderRef(deps, provider, undefined, undefined, reference);
    return found && (found.checkoutSessionId === reference || found.providerCheckoutId === reference) ? found : undefined;
  };
  // Dodo's payment record names its checkout session. Its subscription record only repeats the checkout's metadata.
  const raw = provider === 'dodo' ? state.raw : undefined;
  const byProvider = await find(raw?.checkout_session_id);
  if (byProvider) return { checkout: byProvider, named: true };
  const metadata = raw?.metadata;
  const hint = typeof metadata === 'object' && metadata !== null && 'billfn_checkout_session_id' in metadata
    ? metadata.billfn_checkout_session_id : undefined;
  const checkout = await find(checkoutSession?.checkoutSessionId ?? checkoutReferenceId ?? hint);
  return checkout && { checkout, named: evidence === 'named' };
}

async function findTrialCheckout(
  deps: TrialDeps, storage: TrialStorage, observation: TrialObservation, allowUnavailable = false
): Promise<TrialCheckout> {
  const { subscription, state, evidence } = observation;
  const { provider, billingAccountId, providerSubscriptionId, providerChargeId } = subscription;
  const referred = await referredCheckout(deps, storage, observation);
  const checkout = referred?.checkout;
  const sameAccount = checkout?.billingAccountId === billingAccountId && checkout.provider === provider;
  if (checkout && sameAccount && referred.named) return { checkout };
  // Only the checkout reference led another subscription's state to this row. Neither the row nor the checkout is its own.
  if (checkout && providerSubscriptionId && state.providerSubscriptionId && providerSubscriptionId !== state.providerSubscriptionId &&
      (!state.providerChargeId || state.providerChargeId !== providerChargeId)) return { unproven: checkout };
  const bound = await boundCheckout(deps, storage, subscription, allowUnavailable && (!checkout || offersNoTrial(deps, checkout)));
  if (bound === null) return {};
  if (bound) return { checkout: bound };
  if (!checkout) return {};
  if (!sameAccount) return { unproven: checkout };
  const owner = await checkoutOwner(deps, storage, checkout, allowUnavailable);
  if (!owner) return {};
  const { reference, contested } = owner;
  if (reference || contested) {
    const own = reference && [providerSubscriptionId, state.providerSubscriptionId].includes(reference);
    return own ? { checkout } : { unproven: checkout };
  }
  if (evidence === 'read' || (checkout.providerChargeId && checkout.providerChargeId === state.providerChargeId)) return { checkout };
  // The offer keeps its product, so a catalog that has changed since cannot prove or hide a trial. Only unreleased
  // builds wrote offers without one: those count while the catalog still names their price.
  const offer = await findTrialOffer(deps, storage, checkout, allowUnavailable);
  const matches = offer?.providerProductId === undefined
    ? await storage.checkoutMatchesVerifiedState(deps, provider, state, checkout)
    : state.providerProductId === checkout.priceId || storage.providerReportedProducts(provider, state).includes(offer.providerProductId);
  if (matches) return { checkout };
  return offer ? { unproven: checkout } : {};
}

export function pendingTrialOrigin(subscription?: BillFnSubscription | null): PendingTrialOrigin | undefined {
  const value = subscription?.metadata?.[PENDING_TRIAL_ORIGIN];
  if (typeof value !== 'object' || value === null) return undefined;
  if ('family' in value && typeof value.family === 'string') return { family: value.family };
  if ('planKey' in value && typeof value.planKey === 'string') return { planKey: value.planKey };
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
  // The row's metadata merges older records, so a checkout session named there is not the provider's current word.
  const { checkout_session_id: _merged, ...raw } = metadata ?? {};
  const optional = allowUnavailable && !dodoTrial && status !== 'trialing';
  const { checkout, unproven }: TrialCheckout = dodoTrial
    ? await findTrialCheckout(deps, storage, { subscription, state: { ...state, raw } })
    : { checkout: await boundCheckout(deps, storage, subscription, optional) ?? undefined };
  if (unproven) return undefined;
  const offer = checkout && await findTrialOffer(deps, storage, checkout, optional);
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
    const recorded = subscription.provider !== 'apple' && storedPriceKind(subscription) !== 'one_time'
      ? await readTrialOrigin(deps, storage, subscription)
      : undefined;
    if ((recorded ?? await storedTrialFamily(deps, storage, subscription)) === family) return true;
  }
  return false;
}

/** The origin belongs to the BillFn row. The provider can replace the row's references without changing it. */
async function readTrialOrigin(deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription) {
  const event = await storage.findBillingEvent(deps.db, deps.namespace, `trial_origin_${subscription.id}`);
  return event?.type === TRIAL_ORIGIN && event.billingAccountId === subscription.billingAccountId &&
    typeof event.payload.family === 'string' ? event.payload.family : undefined;
}

/** Billing events are written once: a repeated or concurrent write keeps the first. */
async function recordOnce(
  deps: TrialDeps, storage: TrialStorage, id: string, billingAccountId: string, type: string, payload: BillFnBillingEvent['payload']
) {
  if (await storage.findBillingEvent(deps.db, deps.namespace, id)) return;
  await storage.recordBillingEvent(deps, { id, billingAccountId, type, payload, createdAt: toIsoString(deps.now()) });
}

async function recordTrialFamily(deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription, observed: string) {
  const { id: subscriptionId, billingAccountId, provider } = subscription;
  await recordOnce(deps, storage, `trial_origin_${subscriptionId}`, billingAccountId, TRIAL_ORIGIN, { family: observed });
  // Read the winner in case concurrent observations used different products.
  const family = await readTrialOrigin(deps, storage, subscription);
  if (family === undefined) {
    throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'The recorded trial origin could not be read' });
  }
  await recordOnce(deps, storage, trialConsumedId(billingAccountId, family), billingAccountId, TRIAL_CONSUMED,
    { family, provider, subscriptionId });
}

export async function preserveStoredTrial(
  deps: TrialDeps, storage: TrialStorage, subscription: BillFnSubscription, onWrite: (origin: PendingTrialOrigin) => void
) {
  if (subscription.provider === 'apple' || storedPriceKind(subscription) === 'one_time') return;
  if (!pendingTrialOrigin(subscription) && subscription.provider !== 'dodo' && subscription.status === 'trialing') {
    // A required transition may land even if reading the checkout or its offer fails.
    // Keep the verified selection so the next read can check the offer before using it.
    onWrite({ planKey: subscription.planKey });
  }
  const family = await storedTrialFamily(deps, storage, subscription, true);
  if (family !== undefined) {
    onWrite({ family });
    await recordTrialFamily(deps, storage, subscription, family);
  }
}

export async function recordVerifiedTrial(deps: TrialDeps, storage: TrialStorage, observation: TrialObservation) {
  const { state, subscription, checkoutSession } = observation;
  const { provider, billingAccountId } = subscription;
  if (provider === 'apple' || storedPriceKind(subscription) === 'one_time') return;
  const confirmed = confirmsTrial(state.subscriptionStatus);
  const binding = observation.bindsCheckout ? checkoutSession : undefined;
  if (!confirmed && !binding) return;
  const dodoTrial = hasDodoTrial(provider, state.providerSubscriptionId, state.raw);
  const trialing = state.subscriptionStatus === 'trialing';
  // Without a trial in the provider's own record, only a recorded offer can put one at stake.
  const optional = !dodoTrial && !trialing;
  const { checkout, unproven } = await findTrialCheckout(deps, storage, observation, optional);
  if (unproven && unproven.checkoutSessionId === binding?.checkoutSessionId) {
    await recordOnce(deps, storage, `trial_unproven_${unproven.checkoutSessionId}`, billingAccountId, TRIAL_UNPROVEN,
      { providerSubscriptionId: unproven.providerSubscriptionId });
  }
  if (!confirmed) return;
  const referred = checkout ?? unproven;
  const offer = referred && await findTrialOffer(deps, storage, referred, optional);
  if (!offer && optional) return;
  const recorded = await readTrialOrigin(deps, storage, subscription);
  if (recorded !== undefined) {
    // An interrupted write may have stored the origin before the account-family event.
    await recordTrialFamily(deps, storage, subscription, recorded);
    return;
  }
  const plan = checkout && dodoTrial ? resolvePlan(deps.catalog, checkout.planKey) : undefined;
  const family = unproven ? undefined : offer?.family ?? plan?.family ?? plan?.planKey ?? reportedFamily(deps, storage, provider, state);
  if (family === undefined) {
    deps.metrics.track('subscription.trial_origin_unknown', { provider });
    return;
  }
  await recordTrialFamily(deps, storage, subscription, family);
}
