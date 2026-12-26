import type {
  BillableSubject,
  BillFnChangeSubscriptionResponse,
  BillFnEntitlementSnapshotGrant,
  BillFnEntitlementsResponse,
  BillFnPlanDefinition,
  BillFnPriceDefinition,
  BillFnSubscription,
  BillFnUsageResponse
} from '@billfn/core';
import { err, ok, type Envelope } from '@superfunctions/envelope';
import { toBillFnSubjectQuery } from './plan-selection.js';
import { createModelState, invalidResponse, isOneTimePurchase, settle, toSubjectKey, toUsableCatalog } from './state.js';
import type { BillFnClient, BillFnClientErrorEnvelope } from './types.js';

/**
 * - `none`: no subscription, purchase or grant.
 * - `granted`: access through a trial or comp grant, without a subscription.
 * - `pending`: the first payment is not confirmed yet.
 * - `trialing`, `active`: running; a one-time purchase is `active`.
 * - `payment_due`: a renewal payment failed; access continues for now.
 * - `paused`: on hold.
 * - `canceled`: runs until `billing.endsAt` and does not renew.
 * - `ended`: the account had a plan and has no access now.
 */
export type BillFnSubscriptionSummaryStatus =
  | 'none' | 'granted' | 'pending' | 'trialing' | 'active' | 'payment_due' | 'paused' | 'canceled' | 'ended';

/** The plan behind the account's entitlements, which a grant can supply instead of the subscription. */
export interface BillFnCurrentPlan {
  planKey: string;
  /** Null when the plan left the catalog. */
  plan: BillFnPlanDefinition | null;
  /** False once the plan ended. */
  entitled: boolean;
  /** Set when a grant supplies the plan, until its `expiresAt`. */
  grant: BillFnEntitlementSnapshotGrant | null;
}

export interface BillFnBillingSummary {
  subscription: BillFnSubscription;
  /** The subscription's plan and price; null when they left the catalog. */
  plan: BillFnPlanDefinition | null;
  price: BillFnPriceDefinition | null;
  /** The next renewal of an `active` or `trialing` subscription. */
  renewsAt: string | null;
  /** When a `canceled` subscription ends. */
  endsAt: string | null;
}

export interface BillFnSubscriptionSummaryData {
  /** The state of the subscription, or without one, of the entitlements. Null before the first load. */
  status: BillFnSubscriptionSummaryStatus | null;
  plan: BillFnCurrentPlan | null;
  /** Null without a subscription or purchase. */
  billing: BillFnBillingSummary | null;
}

/**
 * - `succeeded`: the account is on the new price.
 * - `scheduled`: accepted for the next renewal; the current price stays until then.
 * - `requires_action`: the host runs the `clientAction` of `change`, such as a payment page, and then refreshes.
 * - `failed`: `change` holds the error envelope.
 */
export type BillFnPlanChangeStatus = 'idle' | 'changing' | 'succeeded' | 'scheduled' | 'requires_action' | 'failed';

export interface BillFnSubscriptionSummaryState extends BillFnSubscriptionSummaryData {
  loading: boolean;
  /** Why the last refresh failed; the summary then keeps its last loaded values. */
  error: BillFnClientErrorEnvelope | null;
  /** The last usage reply. A failed one does not fail the refresh. */
  usage: BillFnUsageResponse | BillFnClientErrorEnvelope | null;
  changeStatus: BillFnPlanChangeStatus;
  /** The last change's reply; null when a refresh, not the reply, showed that the change succeeded. */
  change: BillFnChangeSubscriptionResponse | BillFnClientErrorEnvelope | null;
}

export interface BillFnPlanChangeInput
  extends Omit<Parameters<BillFnClient['changeSubscription']>[0], 'subject' | 'subscriptionId'> {
  /**
   * The plan the customer chose. The server finds the target by price id alone, so pass this if your catalog reuses a
   * price id: the change is then refused when it would reach another plan.
   */
  planKey?: string;
}

export interface BillFnSubscriptionSummary {
  getState(): BillFnSubscriptionSummaryState;
  /** Calls the listener on every state change; returns the unsubscribe function. */
  subscribe(listener: (state: BillFnSubscriptionSummaryState) => void): () => void;
  /**
   * Reloads the catalog, entitlements and usage. Returns the summary, or the first error envelope of the catalog and
   * entitlements. When refreshes overlap, only the latest one changes the state. A different subject resets the model
   * first; without a subject the account comes from the session, so call `reset()` when that changes.
   */
  refresh(input?: { subject?: BillableSubject }): Promise<Envelope<BillFnSubscriptionSummaryData>>;
  /**
   * Changes the loaded subscription to another price of its provider, then reloads. The server decides whether the
   * account may have a price with an `eligibility` tag.
   *
   * It sends nothing and leaves the state as it was while another change is running or requires action
   * (`BILLFN_CHANGE_NOT_AVAILABLE`), during a refresh (`BILLFN_SUBSCRIPTION_LOADING`), and after a failed refresh (that
   * refresh's error). So a change whose outcome is unknown cannot be repeated before a refresh shows the outcome.
   */
  change(input: BillFnPlanChangeInput): Promise<BillFnChangeSubscriptionResponse | BillFnClientErrorEnvelope>;
  /** Dismisses the last change, also one that requires action. It does not undo it, and ignores a running change. */
  clearChange(): void;
  /** Forgets everything, for example when the account changes. Late replies are ignored. */
  reset(): void;
}

interface ChangeTarget {
  subscriptionId: string;
  planKey: string;
  priceId: string;
}

interface Loaded {
  plans: BillFnPlanDefinition[];
  entitlements: Extract<BillFnEntitlementsResponse, { ok: true }>['data'];
}

function createInitialState(): BillFnSubscriptionSummaryState {
  return {
    loading: false, error: null, status: null, plan: null, billing: null, usage: null, changeStatus: 'idle', change: null
  };
}

/** Current-plan, billing-summary and plan-change state and actions over a client, for any UI framework. */
export function createBillFnSubscriptionSummary(
  client: Pick<BillFnClient, 'getCatalog' | 'getEntitlements' | 'getUsage' | 'changeSubscription'>
): BillFnSubscriptionSummary {
  const { getState, subscribe, update } = createModelState(createInitialState());
  // Never handed out as such: writing into a snapshot must not let a second change through.
  let subject: BillableSubject | undefined;
  let loaded: Loaded | null = null;
  let loadError: BillFnClientErrorEnvelope | null = null;
  let changing = false;
  let actionRequired = false;
  /** The target of a change that failed or requires action, until a load shows the account on it. */
  let unconfirmed: ChangeTarget | null = null;
  let latestLoad = 0;
  let settledLoad = 0;
  let resets = 0;

  async function load(): Promise<Envelope<BillFnSubscriptionSummaryData>> {
    const loadId = ++latestLoad;
    const query = subject && toBillFnSubjectQuery(subject);
    update({ loading: true });
    const [catalogReply, entitlementsReply, usageReply] = await Promise.all([
      settle(() => client.getCatalog()),
      settle(() => client.getEntitlements(query)),
      settle(() => client.getUsage(query))
    ]);
    const catalog = toUsableCatalog(catalogReply);
    const entitlements = entitlementsReply.ok && !entitlementsReply.data ? invalidResponse('entitlements') : entitlementsReply;
    const usage = usageReply.ok && !Array.isArray(usageReply.data?.usage) ? invalidResponse('usage') : usageReply;
    const current = loadId === latestLoad;
    if (current) settledLoad = loadId;
    if (!catalog.ok || !entitlements.ok) {
      const error = catalog.ok ? entitlements as BillFnClientErrorEnvelope : catalog;
      if (current) {
        loadError = error;
        update({ loading: false, error, usage });
      }
      return error;
    }
    const next = { plans: catalog.data.plans, entitlements: entitlements.data };
    const summary = toSummary(next);
    if (current) {
      loaded = next;
      loadError = null;
      const { subscription } = next.entitlements;
      const confirmed = unconfirmed !== null
        && subscription?.priceId === unconfirmed.priceId && subscription.planKey === unconfirmed.planKey;
      if (confirmed) {
        unconfirmed = null;
        actionRequired = false;
      }
      update({
        ...summary, loading: false, error: null, usage, ...(confirmed ? { changeStatus: 'succeeded', change: null } : {})
      });
    }
    return ok(summary);
  }

  function reset() {
    resets += 1;
    settledLoad = ++latestLoad;
    subject = undefined;
    loaded = null;
    loadError = null;
    changing = false;
    actionRequired = false;
    unconfirmed = null;
    update(createInitialState());
  }

  return {
    getState,
    subscribe,
    async refresh(input = {}) {
      const toKey = (value?: BillableSubject) => toSubjectKey(value ? toBillFnSubjectQuery(value) : {});
      if (toKey(input.subject) !== toKey(subject)) reset();
      subject = input.subject && { ...input.subject };
      return load();
    },
    async change({ planKey, ...input }) {
      if (changing || actionRequired) {
        return changeError('BILLFN_CHANGE_NOT_AVAILABLE', 409, 'Another plan change is not finished', {
          reason: changing ? 'change_running' : 'action_required'
        });
      }
      if (latestLoad !== settledLoad || (!loaded && !loadError)) {
        return err({
          code: 'BILLFN_SUBSCRIPTION_LOADING', message: 'The subscription is not loaded yet', status: 409, retryable: true
        });
      }
      if (loadError || !loaded) return loadError ?? invalidResponse('entitlements');
      const target = findChangeTarget(loaded, input.targetPriceId, planKey);
      if ('ok' in target) {
        unconfirmed = null;
        update({ changeStatus: 'failed', change: target });
        return target;
      }
      const startedAt = resets;
      const request = { ...input, subject, subscriptionId: target.subscriptionId };
      changing = true;
      unconfirmed = null;
      update({ changeStatus: 'changing', change: null });
      // A subscriber can reset the model during an update.
      if (startedAt !== resets) return changeReset();
      const reply = await settle(() => client.changeSubscription(request));
      // A reset may mean another account: its host must not run this change's action.
      if (startedAt !== resets) return changeReset();
      changing = false;
      const change = reply.ok && !(reply.data?.subscription && reply.data.operationStatus)
        ? invalidResponse('subscription change')
        : reply;
      actionRequired = change.ok && change.data.operationStatus === 'requires_action';
      if (!change.ok || actionRequired) unconfirmed = target;
      if (change.ok) {
        const { subscription: changed, entitlements } = change.data;
        loaded = { ...loaded, entitlements: { ...loaded.entitlements, subscription: changed, entitlements } };
      }
      // A load that started before the reply may show the old plan, so the one below replaces it.
      update({ ...(change.ok ? toSummary(loaded) : {}), changeStatus: toChangeStatus(change), change });
      if (startedAt !== resets) return changeReset();
      await load();
      return change;
    },
    clearChange() {
      if (changing) return;
      actionRequired = false;
      unconfirmed = null;
      update({ changeStatus: 'idle', change: null });
    },
    reset
  };
}

function toSummary({ plans, entitlements: { entitlements: snapshot, subscription } }: Loaded): BillFnSubscriptionSummaryData {
  const findPlan = (planKey: string) => plans.find((plan) => plan.planKey === planKey) ?? null;
  const plan = snapshot && {
    planKey: snapshot.planKey,
    plan: findPlan(snapshot.planKey),
    entitled: snapshot.status !== 'inactive',
    grant: snapshot.grant ?? null
  };
  if (!subscription) {
    const status = !plan ? 'none' : !plan.entitled ? 'ended' : plan.grant ? 'granted' : 'active';
    return { status, plan, billing: null };
  }
  const oneTime = isOneTimePurchase(plans, subscription);
  const status = toSubscriptionStatus(subscription, oneTime);
  const billedPlan = findPlan(subscription.planKey);
  const { priceId, provider, currentPeriodEnd, trialEnd, cancelAt } = subscription;
  const renews = !oneTime && (status === 'active' || status === 'trialing');
  return {
    status,
    plan,
    billing: {
      subscription,
      plan: billedPlan,
      price: billedPlan?.prices.find((price) => price.priceId === priceId && price.provider === provider) ?? null,
      renewsAt: (renews && ((status === 'trialing' && trialEnd) || currentPeriodEnd)) || null,
      endsAt: (status === 'canceled' && (cancelAt || currentPeriodEnd)) || null
    }
  };
}

function toSubscriptionStatus({ status, autoRenew }: BillFnSubscription, oneTime: boolean): BillFnSubscriptionSummaryStatus {
  if (status === 'pending' || status === 'paused') return status;
  if (status === 'canceled' || status === 'expired' || status === 'failed') return 'ended';
  // A cancellation at the period end keeps the subscription's status; only its renewal is off.
  if (!oneTime && autoRenew === false) return 'canceled';
  return status === 'grace' || status === 'past_due' ? 'payment_due' : status;
}

/** The plan and price a change reaches, found as BillFn core does, or the reason it cannot be sent. */
function findChangeTarget(
  { plans, entitlements: { subscription } }: Loaded,
  priceId: string,
  planKey: string | undefined
): ChangeTarget | BillFnClientErrorEnvelope {
  if (!subscription) return changeError('BILLFN_NOT_FOUND', 404, 'There is no subscription to change');
  if (isOneTimePurchase(plans, subscription)) {
    return changeError('BILLFN_CHANGE_NOT_AVAILABLE', 409, 'A one-time purchase cannot be changed', { reason: 'one_time_purchase' });
  }
  const plan = plans.find(({ prices }) => prices.some((price) => price.priceId === priceId));
  const price = plan?.prices.find((candidate) => candidate.priceId === priceId);
  if (!plan || !price || (planKey && plan.planKey !== planKey)) {
    return changeError('BILLFN_CATALOG_PRICE_NOT_FOUND', 404, 'The price is not in the loaded catalog', { priceId });
  }
  const blockedBy = price.provider !== subscription.provider
    ? 'provider'
    : plan.planKey === subscription.planKey && priceId === subscription.priceId ? 'current' : null;
  if (blockedBy) {
    return changeError('BILLFN_PRICE_NOT_ELIGIBLE', 403, 'The subscription cannot change to this price', { priceId, blockedBy });
  }
  return { subscriptionId: subscription.id, planKey: plan.planKey, priceId };
}

function toChangeStatus(change: BillFnChangeSubscriptionResponse | BillFnClientErrorEnvelope): BillFnPlanChangeStatus {
  if (!change.ok) return 'failed';
  if (change.data.operationStatus === 'requires_action') return 'requires_action';
  return change.data.changeRequest?.effectiveAt === 'next_renewal' ? 'scheduled' : 'succeeded';
}

function changeReset(): BillFnClientErrorEnvelope {
  return changeError('BILLFN_CHANGE_RESET', 409, 'The model was reset; the change may still have been applied');
}

function changeError(code: string, status: number, message: string, details?: Record<string, unknown>): BillFnClientErrorEnvelope {
  return err({ code, message, status, retryable: false, ...(details ? { details } : {}) });
}
