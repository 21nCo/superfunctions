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
 * - `payment_due`: a renewal payment failed; access continues for now, also when the renewal was turned off.
 * - `paused`: on hold, also when it was canceled during the hold.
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
  /**
   * When a `canceled` subscription ends. Also set for a `payment_due` or `paused` one whose renewal is off, unless its
   * only known end is a paid period that is already over.
   */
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
 * - `unconfirmed`: the change may have been applied, but nothing shows it yet. `change` holds an error envelope that
 *   leaves this open, or an accepted reply whose subscription is not on the new price.
 * - `failed`: the change was refused; `change` holds the error envelope.
 */
export type BillFnPlanChangeStatus =
  | 'idle' | 'changing' | 'succeeded' | 'scheduled' | 'requires_action' | 'unconfirmed' | 'failed';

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
   * It sends nothing and leaves the state as it was while another change is running, requires action or is unconfirmed
   * (`BILLFN_CHANGE_NOT_AVAILABLE`), during a refresh (`BILLFN_SUBSCRIPTION_LOADING`), and after a failed refresh (that
   * refresh's error). An unconfirmed change blocks until a refresh shows the account on the new price or `clearChange()`
   * dismisses it: a refresh that shows the old price proves nothing, because the server may learn of the change later.
   */
  change(input: BillFnPlanChangeInput): Promise<BillFnChangeSubscriptionResponse | BillFnClientErrorEnvelope>;
  /**
   * Dismisses the last change, also one that requires action or is unconfirmed, so that another can be sent. It does not
   * undo it, and ignores a running change.
   */
  clearChange(): void;
  /** Forgets everything, for example when the account changes. Late replies are ignored. */
  reset(): void;
}

interface ChangeTarget {
  subscriptionId: string;
  planKey: string;
  priceId: string;
  provider: BillFnSubscription['provider'];
}

/** The change that blocks another one. */
interface HeldChange {
  reason: 'change_running' | 'action_required' | 'outcome_unknown';
  target: ChangeTarget;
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
  let held: HeldChange | null = null;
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
      // A replacement subscription can be on the target price before it is paid, so it must also be running.
      const confirmed = held !== null && held.reason !== 'change_running'
        && subscription && isOnTarget(subscription, held.target)
        && subscription.status !== 'pending' && subscription.status !== 'paused';
      if (confirmed) held = null;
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
    held = null;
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
      if (held) {
        return changeError('BILLFN_CHANGE_NOT_AVAILABLE', 409, 'Another plan change is not finished', { reason: held.reason });
      }
      if (latestLoad !== settledLoad || (!loaded && !loadError)) {
        return err({
          code: 'BILLFN_SUBSCRIPTION_LOADING', message: 'The subscription is not loaded yet', status: 409, retryable: true
        });
      }
      if (loadError || !loaded) return loadError ?? invalidResponse('entitlements');
      const target = findChangeTarget(loaded, input.targetPriceId, planKey);
      if ('ok' in target) {
        update({ changeStatus: 'failed', change: target });
        return target;
      }
      const startedAt = resets;
      const request = { ...input, subject, subscriptionId: target.subscriptionId };
      held = { reason: 'change_running', target };
      update({ changeStatus: 'changing', change: null });
      // A subscriber can reset the model during an update.
      if (startedAt !== resets) return changeReset();
      const reply = await settle(() => client.changeSubscription(request));
      // A reset may mean another account: its host must not run this change's action.
      if (startedAt !== resets) return changeReset();
      const change = reply.ok && !(reply.data?.subscription && reply.data.operationStatus)
        ? invalidResponse('subscription change')
        : reply;
      const changeStatus = toChangeStatus(change, target);
      held = changeStatus === 'requires_action'
        ? { reason: 'action_required', target }
        : changeStatus === 'unconfirmed' ? { reason: 'outcome_unknown', target } : null;
      if (change.ok) {
        const { subscription: changed, entitlements } = change.data;
        loaded = { ...loaded, entitlements: { ...loaded.entitlements, subscription: changed, entitlements } };
      }
      // A load that started before the reply may show the old plan, so the one below replaces it.
      update({ ...(change.ok ? toSummary(loaded) : {}), changeStatus, change });
      if (startedAt !== resets) return changeReset();
      await load();
      return startedAt === resets ? change : changeReset();
    },
    clearChange() {
      if (held?.reason === 'change_running') return;
      held = null;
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
  // A failed renewal or a hold keeps its status when the renewal is off. The paid period can be over by then, and its end
  // is not the subscription's. A `pending` one never started, so it has no end, only no renewal yet.
  const stopsLater = (status === 'payment_due' || status === 'paused') && !oneTime && subscription.autoRenew === false;
  const periodIsEnd = status === 'canceled' || (stopsLater && Date.parse(currentPeriodEnd ?? '') > Date.now());
  return {
    status,
    plan,
    billing: {
      subscription,
      plan: billedPlan,
      price: billedPlan?.prices.find((price) => price.priceId === priceId && price.provider === provider) ?? null,
      renewsAt: (renews && ((status === 'trialing' && trialEnd) || currentPeriodEnd)) || null,
      endsAt: ((status === 'canceled' || stopsLater) && cancelAt) || (periodIsEnd && currentPeriodEnd) || null
    }
  };
}

function toSubscriptionStatus({ status, autoRenew }: BillFnSubscription, oneTime: boolean): BillFnSubscriptionSummaryStatus {
  if (status === 'pending' || status === 'paused') return status;
  if (status === 'canceled' || status === 'expired' || status === 'failed') return 'ended';
  if (status === 'grace' || status === 'past_due') return 'payment_due';
  // A cancellation at the period end keeps the subscription's status; only its renewal is off.
  return !oneTime && autoRenew === false ? 'canceled' : status;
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
  return { subscriptionId: subscription.id, planKey: plan.planKey, priceId, provider: price.provider };
}

/** Not by subscription id: a change can replace the subscription. */
function isOnTarget({ planKey, priceId, provider }: BillFnSubscription, target: ChangeTarget): boolean {
  return planKey === target.planKey && priceId === target.priceId && provider === target.provider;
}

function toChangeStatus(
  change: BillFnChangeSubscriptionResponse | BillFnClientErrorEnvelope,
  target: ChangeTarget
): BillFnPlanChangeStatus {
  if (!change.ok) return isRefusal(change) ? 'failed' : 'unconfirmed';
  if (change.data.operationStatus === 'requires_action') return 'requires_action';
  if (change.data.changeRequest?.effectiveAt === 'next_renewal') return 'scheduled';
  // Without a state from the provider, the reply has the stored subscription, still on the old price.
  return isOnTarget(change.data.subscription, target) ? 'succeeded' : 'unconfirmed';
}

/** Whether an error proves that the change was not applied; any other one may have followed an applied change. */
function isRefusal({ error }: BillFnClientErrorEnvelope): boolean {
  if (error.code === 'BILLFN_PROVIDER_UNSUPPORTED') return true;
  // BillFn reports a provider's refusal and its silence with the same code; only a refusal has the provider's status.
  const fromProvider = error.code === 'BILLFN_PROVIDER_ERROR';
  const status = Number(fromProvider ? error.details?.status : error.status);
  // A request timeout proves nothing. BillFn's own conflict can come up while it stores a change the provider applied.
  return status >= 400 && status < 500 && status !== 408 && (fromProvider || status !== 409);
}

function changeReset(): BillFnClientErrorEnvelope {
  return changeError('BILLFN_CHANGE_RESET', 409, 'The model was reset; the change may still have been applied');
}

function changeError(code: string, status: number, message: string, details?: Record<string, unknown>): BillFnClientErrorEnvelope {
  return err({ code, message, status, retryable: false, ...(details ? { details } : {}) });
}
