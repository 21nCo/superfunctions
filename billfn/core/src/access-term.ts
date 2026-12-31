import { compareCodeUnits, entitlementStatus } from './entitlement-source.js';
import { createBillFnError } from './errors.js';
import type { BillFnAccessTerm, BillFnCatalog, BillFnSubscription } from './types.js';

export interface StoredAccessTerm extends BillFnAccessTerm {
  paidAt: string | null;
}

export function isAccessTerm(value: unknown): value is BillFnAccessTerm {
  if (!value || typeof value !== 'object') return false;
  const { unit, count } = value as Partial<BillFnAccessTerm>;
  return (unit === 'month' || unit === 'year') && typeof count === 'number' && Number.isSafeInteger(count) && count > 0;
}

export function assertAccessTerms(catalog: BillFnCatalog, now: () => Date) {
  for (const plan of catalog.plans) {
    for (const price of plan.prices) {
      const term = price.accessTerm;
      if (term === undefined) continue;
      if (price.kind !== 'one_time' || !isAccessTerm(term)) {
        throw createBillFnError({
          code: 'BILLFN_VALIDATION_ERROR',
          message: `accessTerm on ${plan.planKey}/${price.priceId} requires a one-time price and a positive integer count of months or years`
        });
      }
      if (term.count > (term.unit === 'year' ? 100 : 1200)) {
        throw createBillFnError({
          code: 'BILLFN_VALIDATION_ERROR',
          message: `accessTerm on ${plan.planKey}/${price.priceId} is ${term.count} ${term.unit}s and must be at most 100 years or 1,200 months`
        });
      }
      accessTermEnd(now().getTime(), term);
    }
  }
}

/** Add calendar units in UTC, keeping the day unless the target month is shorter. */
export function accessTermEnd(start: number, term: BillFnAccessTerm) {
  const end = new Date(start);
  const day = end.getUTCDate();
  end.setUTCMonth(end.getUTCMonth() + term.count * (term.unit === 'year' ? 12 : 1), 1);
  const last = new Date(end);
  last.setUTCMonth(end.getUTCMonth() + 1, 0);
  end.setUTCDate(Math.min(day, last.getUTCDate()));
  if (!Number.isFinite(end.getTime()) || end.getUTCFullYear() > 9999) {
    throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'accessTerm exceeds the supported calendar range' });
  }
  return end.getTime();
}

export interface AccessTermPurchase {
  subscription: BillFnSubscription;
  term: StoredAccessTerm;
}

/** The parts of each term that were used stay in the timeline, even after expiry or revocation. */
export function scheduleAccessTerms(purchases: AccessTermPurchase[], now: number) {
  const occupiedUntil = new Map<string, number>();
  const coveredUntil = new Map<string, number>();
  const eligible = new Map(purchases.map(({ subscription }) => [subscription.id, false]));
  const planPayments = new Map<string, number>();
  const periods = purchases.flatMap((purchase) => purchase.term.paidAt === null
    ? [] : [{ ...purchase, paidAt: Date.parse(purchase.term.paidAt) }]);
  periods.sort((left, right) => left.paidAt - right.paidAt ||
    compareCodeUnits(left.subscription.createdAt, right.subscription.createdAt) ||
    compareCodeUnits(left.subscription.id, right.subscription.id));

  return {
    eligible,
    planPayments,
    periods: periods.map(({ subscription, term, paidAt }) => {
      const priorEnd = occupiedUntil.get(subscription.planKey) ?? paidAt;
      const start = Math.max(paidAt, priorEnd);
      const end = accessTermEnd(start, term);
      const revokedAt = subscription.canceledAt ? Date.parse(subscription.canceledAt) : undefined;
      const grantsAccess = entitlementStatus(subscription.status) !== 'inactive';
      const usedUntil = revokedAt === undefined ? end : Math.min(end, revokedAt);
      if (grantsAccess || revokedAt !== undefined || (subscription.status === 'expired' && end <= now)) {
        occupiedUntil.set(subscription.planKey, Math.max(priorEnd, usedUntil));
      }
      // A prepaid future period can extend today's access only along an uninterrupted chain.
      // A confirmed payment on a provider clock ahead of ours is available immediately if it is not queued.
      const covered = coveredUntil.get(subscription.planKey) ?? now;
      const reachable = start === paidAt || start <= covered;
      if (revokedAt !== undefined && reachable && usedUntil > covered) {
        // A provider ahead of the worker clock may free the next term at a boundary just ahead of now.
        coveredUntil.set(subscription.planKey, usedUntil);
      }
      if (revokedAt === undefined && grantsAccess && reachable && now < end) {
        eligible.set(subscription.id, true);
        coveredUntil.set(subscription.planKey, end);
        planPayments.set(subscription.planKey, paidAt);
      }
      return { subscription, currentPeriodStart: new Date(start).toISOString(), currentPeriodEnd: new Date(end).toISOString() };
    })
  };
}
