// The real BillFn. Nothing of AuthFn is imported here, so that tests of other packages can use it beside the built AuthFn.
import { vi } from 'vitest';
import { createBillFn, type BillFnConfig, type BillFnPlanDefinition } from '../../../../billfn/core/src/index.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';

export const resource = 'api_requests';

export const plan = (planKey: string, limits: Record<string, number>, refills = false): BillFnPlanDefinition => ({
  productKey: 'test-product', planKey, displayName: planKey, features: {}, prices: [], limits,
  ...(refills ? { limitRefills: { [resource]: 'calendar_month' as const } } : {})
});
const plans = [
  plan('monthly', { [resource]: 10 }, true), plan('monthly twenty', { [resource]: 20 }, true), plan('running', { [resource]: 10 }),
  plan('unlimited', { [resource]: -1 }), plan('nothing', { [resource]: 0 }), plan('other', { storage: 5 })
];

/** The real BillFn, on its memory adapter unless `config` has another, with a clock of its own. */
export function billing(at = '2026-11-15T12:00:00.000Z', config: Partial<BillFnConfig> = {}) {
  let clock = Date.parse(at);
  const db = (config.db ?? memoryAdapter({ debug: false })) as ReturnType<typeof memoryAdapter>;
  const billfn = createBillFn({ catalog: { plans }, now: () => new Date(clock), ...config, db: db as never });
  const calls = vi.spyOn(billfn, 'getUsageQuota');
  const reserves = vi.spyOn(billfn, 'reserveUsage');
  let grants = 0;
  return {
    billfn, calls, reserves, db,
    /** The status of every reservation, the oldest first. */
    holds: async () => (await db.findMany<{ status: string }>({ model: 'usageReservations', where: [], namespace: 'billfn' })).map(({ status }) => status),
    to: (iso: string) => { clock = Date.parse(iso); },
    entitle: (planKey: string, owner: string, type: 'user' | 'organization' = 'user', expiresAt = '2027-06-01T00:00:00.000Z') =>
      billfn.services.grants.create({
        billingAccountId: `ba_${type}_${owner}`, planKey, kind: 'comp', expiresAt,
        subject: type === 'user' ? { principalId: owner } : { tenantId: owner },
        operator: { id: `test-operator-${grants += 1}`, type: 'service' }
      }),
    use: (principalId: string, amount: number) => billfn.recordUsage({ subject: { principalId }, resource, amount })
  };
}
