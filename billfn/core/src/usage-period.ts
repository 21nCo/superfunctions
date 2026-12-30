import { createBillFnError } from './errors.js';
import type { BillFnCatalog, BillFnLimitRefill, BillFnPlanDefinition, BillFnUsageMeter } from './types.js';

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/**
 * Refuses a refill rule that BillFn does not know, that belongs to no limit of
 * the same plan, or whose resource another limit spells in a different case. A
 * database can compare names without case, so those could share one meter.
 */
export function assertLimitRefills(catalog: BillFnCatalog) {
  const names = catalog.plans.flatMap(({ limits }) => Object.keys(limits));
  for (const plan of catalog.plans) {
    for (const [resource, rule] of Object.entries(plan.limitRefills ?? {})) {
      const problem = !Object.hasOwn(plan.limits, resource) ? 'names a resource without a limit'
        : rule !== 'calendar_month' ? 'has an unknown rule'
        : names.some((name) => name !== resource && sameName(name, resource)) ? 'differs only in case from another limit' : undefined;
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
 * The refill rule of a resource. Case does not matter, because a database that
 * compares names without case can hold another spelling than the catalog.
 */
export function limitRefill(plan: BillFnPlanDefinition | undefined, resource: string): BillFnLimitRefill | undefined {
  return Object.entries(plan?.limitRefills ?? {}).find(([name]) => sameName(name, resource))?.[1];
}

/** Whether any plan refills a resource. */
export const catalogRefills = (catalog: BillFnCatalog, resource: string) =>
  catalog.plans.some((plan) => limitRefill(plan, resource) !== undefined);

// Local, because BillFn does not depend on DataFn, which has a similar helper.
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

/** Whether both times are in one period. */
export const samePeriod = (left: Date, right: Date) => calendarMonthStart(left) === calendarMonthStart(right);

/**
 * Refuses a resource that any plan refills to `quotaProvider.checkQuota` and
 * `quotaProvider.recordUsage`. The signed writes know no period, so they would
 * add to the total of an earlier month. The check is refused with them: a caller
 * such as FileFn stores a file between the two, and would store it uncounted.
 * The plan of the account does not matter, because it can change. Trailing
 * spaces do not either, because some databases ignore them.
 */
export function assertLegacyQuotaResource(catalog: BillFnCatalog, resource: string) {
  if (catalog.plans.some(({ limitRefills }) =>
    Object.keys(limitRefills ?? {}).some((name) => sameName(name.trimEnd(), resource.trimEnd())))) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: `quotaProvider.checkQuota and quotaProvider.recordUsage do not support ${resource}, because a plan refills it; use billfn.reserveUsage before the work and commitUsage after it, or billfn.recordUsage to count without a check`
    });
  }
}
