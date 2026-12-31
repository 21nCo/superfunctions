import type {
  BillFnCatalog,
  BillFnSubscription,
  BillingPriceKind,
  EntitlementStatus,
  SubscriptionStatus
} from './types.js';

export const PRICE_KIND_METADATA_KEY = 'billfnPriceKind';
export const PURCHASED_AT_METADATA_KEY = 'billfnPurchasedAt';

export function storedPriceKind(subscription: BillFnSubscription): BillingPriceKind | undefined {
  const kind = subscription.metadata?.[PRICE_KIND_METADATA_KEY];
  return kind === 'one_time' || kind === 'subscription' ? kind : undefined;
}

/** Selects from the account's accepted subscriptions, independently of their write order. */
export function selectEntitlementSource(
  catalog: BillFnCatalog,
  subscriptions: readonly BillFnSubscription[],
  fixedTerms?: ReadonlyMap<string, boolean>,
  planPayments?: ReadonlyMap<string, { at: number; term: boolean }>
) {
  const plansWithTerms = new Set(subscriptions.filter((subscription) => fixedTerms?.get(subscription.id)).map(({ planKey }) => planKey));
  const sources = subscriptions.map((subscription) => {
    const index = catalog.plans.findIndex((plan) => plan.planKey === subscription.planKey);
    const plan = catalog.plans[index];
    const kind = storedPriceKind(subscription) ?? plan?.prices.find(
      (price) => price.priceId === subscription.priceId && price.provider === subscription.provider
    )?.kind;
    const status = plan ? entitlementStatus(subscription.status) : 'inactive' as const;
    // A recurring period that stopped renewing and ended before another subscription of the account began, or before one was canceled or expired, is
    // superseded, whatever happened to that subscription since. Grace and billing retry are left alone.
    const end = periodEnd(subscription.currentPeriodEnd);
    const superseded = kind === 'subscription' && subscription.autoRenew === false &&
      (status === 'active' || status === 'trialing') && end !== Number.MIN_SAFE_INTEGER &&
      subscriptions.some((other) => other !== subscription &&
        (Date.parse(other.currentPeriodStart ?? '') > end || Date.parse(other.canceledAt ?? '') > end ||
          // An overlapping subscription whose expiry was recorded after this period's end shows time passed it (its own period end may be a future date).
          (other.status === 'expired' && Date.parse(other.updatedAt ?? '') > end)));
    return {
      subscription,
      plan,
      status: superseded || fixedTerms?.get(subscription.id) === false ? 'inactive' as const : status,
      renewing: kind === 'subscription',
      planRank: index === -1 ? catalog.plans.length : index,
      lifetime: kind !== 'subscription' && end === Number.MIN_SAFE_INTEGER && !fixedTerms?.has(subscription.id) &&
        plansWithTerms.has(subscription.planKey),
      periodEnd: end
    };
  });
  // A legacy purchase with no exact match has the same precedence as a known lifetime purchase.
  sources.sort((left, right) =>
    Number(left.status === 'inactive') - Number(right.status === 'inactive') ||
    Number(left.renewing) - Number(right.renewing) ||
    left.planRank - right.planRank ||
    Number(right.lifetime) - Number(left.lifetime) ||
    right.periodEnd - left.periodEnd ||
    compareCodeUnits(left.subscription.id, right.subscription.id)
  );
  let winner = sources[0];
  // When terms are in play, prefer the latest accepted one-time purchase across plans.
  let winningPayment = winner && winner.status !== 'inactive' && !winner.renewing ? planPayments?.get(winner.subscription.planKey) : undefined;
  if (winningPayment !== undefined) {
    for (const source of sources) {
      if (source.status === 'inactive' || source.renewing) continue;
      const payment = planPayments?.get(source.subscription.planKey);
      if (payment && (payment.at > winningPayment.at || (payment.at === winningPayment.at && payment.term && !winningPayment.term))) {
        winner = source;
        winningPayment = payment;
      }
    }
  }
  return winner;
}

function periodEnd(value?: string) {
  const time = Date.parse(value ?? '');
  return Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER;
}

export function entitlementStatus(status: SubscriptionStatus): EntitlementStatus {
  switch (status) {
    case 'trialing':
      return 'trialing';
    case 'active':
      return 'active';
    case 'grace':
    case 'past_due':
      return 'grace';
    default:
      return 'inactive';
  }
}

/** Orders strings by UTF-16 code units, as a comparator-free sort does. */
export function compareCodeUnits(left: string, right: string) {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}
