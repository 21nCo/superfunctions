import { createBillFnError } from './errors.js';
import type { BillFnCatalog, BillFnLimitRefill, BillFnPlanDefinition, BillFnUsageMeter } from './types.js';

/** Refuses a refill rule that BillFn does not know or that belongs to no limit of the same plan. */
export function assertLimitRefills(catalog: BillFnCatalog) {
  for (const plan of catalog.plans) {
    for (const [resource, rule] of Object.entries(plan.limitRefills ?? {})) {
      const problem = !Object.hasOwn(plan.limits, resource) ? 'names a resource without a limit'
        : rule !== 'calendar_month' ? 'has an unknown rule' : undefined;
      if (problem) {
        throw createBillFnError({
          code: 'BILLFN_VALIDATION_ERROR',
          message: `limitRefills.${resource} of plan ${plan.planKey} ${problem}`
        });
      }
    }
  }
}

/**
 * The refill rule of a meter's stored resource name. Every reader and writer of
 * a meter must pass that name, so that they agree on the rule. A database that
 * compares names without case can hold another spelling than the catalog.
 */
export function limitRefill(plan: BillFnPlanDefinition | undefined, resource: string): BillFnLimitRefill | undefined {
  const rules = plan?.limitRefills;
  if (!plan || !rules) {
    return undefined;
  }
  const name = Object.hasOwn(plan.limits, resource) ? resource
    : Object.keys(rules).find((key) => key.toLowerCase() === resource.toLowerCase());
  return name !== undefined && Object.hasOwn(rules, name) ? rules[name] : undefined;
}

/** Whether any plan refills a meter's stored resource name. */
export const catalogRefills = (catalog: BillFnCatalog, resource: string) =>
  catalog.plans.some((plan) => limitRefill(plan, resource) !== undefined);

function calendarMonthStart(at: Date) {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth())).toISOString();
}

/**
 * The meter's count at a time. `periodStart` is set only when that count
 * belongs to a later period than the row: the write that uses the count must
 * then store both. A meter never moves back to an earlier period, so a server
 * whose clock is slightly behind counts in the period the row already has.
 */
export function countInPeriod(
  meter: Pick<BillFnUsageMeter, 'current' | 'periodStart'> | null,
  refill: BillFnLimitRefill | undefined,
  at: Date
): { current: number; periodStart?: string } {
  const periodStart = refill && calendarMonthStart(at);
  return periodStart && (!meter?.periodStart || periodStart > meter.periodStart)
    ? { current: 0, periodStart }
    : { current: meter?.current ?? 0 };
}

/**
 * Whether one attempt to write a meter stayed within one period. `since` is
 * read before the rule. When the period ended meanwhile, the rule can belong to
 * the old one, so the attempt starts over and reads the rule again.
 */
export function samePeriod(refill: BillFnLimitRefill | undefined, since: Date, at: Date) {
  return !refill || calendarMonthStart(since) === calendarMonthStart(at);
}
