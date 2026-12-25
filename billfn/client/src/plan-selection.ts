import type {
  BillableSubject,
  BillFnCatalog,
  BillFnEntitlementsResponse,
  BillFnPlanDefinition,
  BillFnPriceDefinition,
  BillingProviderName
} from '@billfn/core';
import { err, ok, type Envelope } from '@superfunctions/envelope';
import type { BillFnClient, BillFnClientErrorEnvelope } from './types.js';

/**
 * Why a price cannot be selected:
 * - `current`: the account's subscription is already on it.
 * - `provider`: another provider sells it than the one offered or the one that holds the recurring subscription.
 * - `restricted`: it has an `eligibility` tag and `isPriceEligible` did not approve it.
 * - `entitlements_unavailable`: the account's entitlements failed to load, so its subscription is unknown.
 */
export type BillFnPlanPriceBlock = 'current' | 'provider' | 'restricted' | 'entitlements_unavailable';

export interface BillFnPlanPriceOption {
  price: BillFnPriceDefinition;
  selectable: boolean;
  /** Set when `selectable` is false. */
  blockedBy?: BillFnPlanPriceBlock;
}

export interface BillFnPlanOption {
  plan: BillFnPlanDefinition;
  /** Whether the account is entitled to this plan now, through a subscription or a grant. */
  current: boolean;
  /** Whether at least one price is selectable. */
  selectable: boolean;
  prices: BillFnPlanPriceOption[];
}

export interface BillFnSelectedPlan {
  plan: BillFnPlanDefinition;
  price: BillFnPriceDefinition;
}

export interface BillFnPlanSelectionState {
  /** True during a refresh; the other fields keep their last settled values until it ends. */
  loading: boolean;
  /** The last catalog response; null before the first refresh. */
  catalog: Envelope<BillFnCatalog> | null;
  /** The last entitlements response; null before the first refresh and for a signed-out visitor. */
  entitlements: BillFnEntitlementsResponse | BillFnClientErrorEnvelope | null;
  /** The catalog's plans in catalog order; empty when the catalog failed to load. */
  plans: BillFnPlanOption[];
  selected: BillFnSelectedPlan | null;
}

export interface BillFnPlanSelectionOptions {
  /** Offer only this provider's prices, for example `dodo` on the web. */
  provider?: BillingProviderName;
  /**
   * Whether to offer a price with an `eligibility` tag; without it, or when it throws, such prices are not selectable.
   * The server still decides at checkout through its own `checkout.isPriceEligible` hook.
   */
  isPriceEligible?: (price: BillFnPriceDefinition, plan: BillFnPlanDefinition) => boolean;
}

export interface BillFnPlanSelectionRefreshInput {
  subject?: BillableSubject;
  /** Load only the catalog: entitlements need a subject. */
  signedOut?: boolean;
}

export interface BillFnPlanSelection {
  getState(): BillFnPlanSelectionState;
  /** Calls the listener on every state change; returns the unsubscribe function. */
  subscribe(listener: (state: BillFnPlanSelectionState) => void): () => void;
  /**
   * Reloads the catalog and entitlements and keeps the selection only if it is still selectable. Returns the
   * plans, or the first error envelope. When refreshes overlap, only the latest one changes the state.
   */
  refresh(input?: BillFnPlanSelectionRefreshInput): Promise<Envelope<BillFnPlanOption[]>>;
  /**
   * Selects a price. A price that cannot be selected returns an error envelope and leaves the selection as it was.
   * Pass `provider` and `planKey` when the catalog reuses a price id across providers or plans; without them, the
   * first selectable match is used.
   *
   * While a refresh for another subject, across signed-in and signed-out states, or without a subject is in flight, it
   * returns a retryable `BILLFN_PLANS_LOADING` envelope until the latest refresh settles, because the loaded
   * eligibility may not be that account's. A refresh for the same passed subject or another signed-out refresh keeps
   * `select` working.
   */
  select(priceId: string, provider?: BillingProviderName, planKey?: string): Envelope<BillFnSelectedPlan>;
  clear(): void;
}

/** The `getEntitlements` and `getUsage` query for a subject. */
export function toBillFnSubjectQuery(subject: BillableSubject): Record<string, string> {
  return Object.fromEntries(
    Object.entries(subject).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  );
}

/**
 * Identifies the account a refresh is for, whatever order the subject's fields are in.
 * Without a subject, each refresh gets its own key, because the server may resolve a different account from the session.
 */
function toAccountKey({ subject, signedOut }: BillFnPlanSelectionRefreshInput, refreshId: number): string {
  if (signedOut) return 'signed-out';
  const query = subject ? toBillFnSubjectQuery(subject) : {};
  if (!query.actorId && !query.principalId && !query.organizationId && !query.tenantId) {
    return `refresh:${refreshId}`;
  }
  return JSON.stringify(Object.keys(query).sort().map((key) => [key, query[key]]));
}

/** Plan-selection state and actions over a client's catalog and entitlements, for any UI framework. */
export function createBillFnPlanSelection(
  client: Pick<BillFnClient, 'getCatalog' | 'getEntitlements'>,
  options: BillFnPlanSelectionOptions = {}
): BillFnPlanSelection {
  const listeners = new Set<(state: BillFnPlanSelectionState) => void>();
  let state: BillFnPlanSelectionState = { loading: false, catalog: null, entitlements: null, plans: [], selected: null };
  let latestRefresh = 0;
  // The account the latest refresh asked for, and the one the settled state was computed for.
  let requestedAccount: string | null = null;
  let settledAccount: string | null = null;

  function update(change: Partial<BillFnPlanSelectionState>) {
    state = { ...state, ...change };
    for (const listener of [...listeners]) listener(state);
  }

  return {
    getState: () => state,
    subscribe(listener) {
      // A wrapper per subscription, so one listener subscribed twice unsubscribes independently.
      const entry = (next: BillFnPlanSelectionState) => listener(next);
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
    async refresh({ subject, signedOut = false } = {}) {
      const refreshId = ++latestRefresh;
      const account = toAccountKey({ subject, signedOut }, refreshId);
      requestedAccount = account;
      update({ loading: true });
      const [catalogReply, entitlementsReply] = await Promise.all([
        client.getCatalog(),
        signedOut ? null : client.getEntitlements(subject && toBillFnSubjectQuery(subject))
      ]);
      const catalog = catalogReply.ok && !hasPlans(catalogReply.data) ? invalidResponse('catalog') : catalogReply;
      const entitlements = entitlementsReply?.ok && !entitlementsReply.data ? invalidResponse('entitlements') : entitlementsReply;
      const catalogPlans = catalog.ok ? catalog.data.plans : [];
      const changeProvider = findChangeProvider(catalogPlans, entitlements);
      const plans = catalogPlans.map((plan) => toPlanOption(plan, entitlements, changeProvider, options));
      if (refreshId === latestRefresh) {
        settledAccount = account;
        const { plan, price } = state.selected ?? {};
        const selected = plan && price && findPrice(plans, price.priceId, price.provider, plan.planKey);
        update({
          loading: false,
          catalog,
          entitlements,
          plans,
          selected: selected?.option.selectable ? { plan: selected.plan, price: selected.option.price } : null
        });
      }
      if (!catalog.ok) return catalog;
      if (entitlements && !entitlements.ok) return entitlements;
      return ok(plans);
    },
    select(priceId, provider, planKey) {
      if (requestedAccount !== settledAccount) {
        return err({
          code: 'BILLFN_PLANS_LOADING',
          message: 'The plans for this account are still loading',
          status: 409,
          retryable: true,
          details: { priceId }
        });
      }
      if (state.catalog && !state.catalog.ok) return state.catalog;
      if (state.entitlements && !state.entitlements.ok) return state.entitlements;
      const found = findPrice(state.plans, priceId, provider, planKey);
      if (!found) {
        return err({
          code: 'BILLFN_CATALOG_PRICE_NOT_FOUND',
          message: 'The price is not in the loaded catalog',
          status: 404,
          retryable: false,
          details: { priceId }
        });
      }
      if (!found.option.selectable) {
        return err({
          code: 'BILLFN_PRICE_NOT_ELIGIBLE',
          message: 'The price is not available to this account',
          status: 403,
          retryable: false,
          details: { priceId, blockedBy: found.option.blockedBy }
        });
      }
      const selected = { plan: found.plan, price: found.option.price };
      update({ selected });
      return ok(selected);
    },
    clear: () => update({ selected: null })
  };
}

/** A success reply can still lack its data; it must become an error envelope, not leave a refresh unsettled. */
function hasPlans(data: BillFnCatalog | null | undefined): boolean {
  return Array.isArray(data?.plans) && data.plans.every((plan) => Array.isArray(plan?.prices));
}

function invalidResponse(resource: 'catalog' | 'entitlements'): BillFnClientErrorEnvelope {
  return err({
    code: 'BILLFN_INVALID_RESPONSE',
    message: `BillFn returned an unusable ${resource} response`,
    status: 500,
    retryable: false
  });
}

/**
 * The provider a plan change must stay with: a recurring subscription changes only to a price of its own provider.
 * A one-time purchase is never changed in place, so its holder can buy from any provider. As in BillFn core, the kind
 * recorded on the purchase wins over the catalog's. An older purchase whose price left the catalog has neither: it is
 * a one-time purchase if it does not renew and has no period end.
 */
function findChangeProvider(
  plans: BillFnPlanDefinition[],
  entitlements: BillFnPlanSelectionState['entitlements']
): BillingProviderName | undefined {
  const subscription = entitlements?.ok ? entitlements.data.subscription : null;
  if (!subscription) return undefined;
  const recordedKind = subscription.metadata?.billfnPriceKind;
  const kind = recordedKind === 'one_time' || recordedKind === 'subscription'
    ? recordedKind
    : plans
      .find((plan) => plan.planKey === subscription.planKey)
      ?.prices.find((price) => price.priceId === subscription.priceId && price.provider === subscription.provider)?.kind;
  const oneTime = kind ? kind === 'one_time' : subscription.autoRenew === false && !subscription.currentPeriodEnd;
  return oneTime ? undefined : subscription.provider;
}

function toPlanOption(
  plan: BillFnPlanDefinition,
  entitlements: BillFnPlanSelectionState['entitlements'],
  changeProvider: BillingProviderName | undefined,
  options: BillFnPlanSelectionOptions
): BillFnPlanOption {
  const snapshot = entitlements?.ok ? entitlements.data.entitlements : null;
  const prices = plan.prices.map((price): BillFnPlanPriceOption => {
    const blockedBy = findPriceBlock(price, plan, entitlements, changeProvider, options);
    return blockedBy ? { price, selectable: false, blockedBy } : { price, selectable: true };
  });
  return {
    plan,
    current: snapshot !== null && snapshot.status !== 'inactive' && snapshot.planKey === plan.planKey,
    selectable: prices.some((option) => option.selectable),
    prices
  };
}

function findPriceBlock(
  price: BillFnPriceDefinition,
  plan: BillFnPlanDefinition,
  entitlements: BillFnPlanSelectionState['entitlements'],
  changeProvider: BillingProviderName | undefined,
  options: BillFnPlanSelectionOptions
): BillFnPlanPriceBlock | undefined {
  if (entitlements && !entitlements.ok) return 'entitlements_unavailable';
  const subscription = entitlements?.data.subscription;
  if (
    subscription?.planKey === plan.planKey &&
    subscription.priceId === price.priceId &&
    subscription.provider === price.provider
  ) return 'current';
  if (options.provider && price.provider !== options.provider) return 'provider';
  if (changeProvider && price.provider !== changeProvider) return 'provider';
  const restricted = price.eligibility !== undefined && price.eligibility !== null;
  if (restricted && !isApproved(price, plan, options)) return 'restricted';
  return undefined;
}

/** A host check that throws has not approved the price, and must not leave a refresh unsettled. */
function isApproved(price: BillFnPriceDefinition, plan: BillFnPlanDefinition, options: BillFnPlanSelectionOptions): boolean {
  try {
    return options.isPriceEligible?.(price, plan) === true;
  } catch {
    return false;
  }
}

/** The first selectable match, else the first match, so that a blocked price still reports its reason. */
function findPrice(plans: BillFnPlanOption[], priceId: string, provider?: BillingProviderName, planKey?: string) {
  const matches = plans
    .filter(({ plan }) => !planKey || plan.planKey === planKey)
    .flatMap(({ plan, prices }) =>
      prices
        .filter(({ price }) => price.priceId === priceId && (!provider || price.provider === provider))
        .map((option) => ({ plan, option }))
    );
  return matches.find(({ option }) => option.selectable) ?? matches[0] ?? null;
}
