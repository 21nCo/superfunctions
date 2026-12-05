import type { Adapter } from '@superfunctions/db';
import type { BillFnEntitlementSnapshot } from '../types.js';

export function findEntitlementSnapshot(db: Adapter, billingAccountId: string) {
  return db.findOne<BillFnEntitlementSnapshot>({
    model: 'entitlementSnapshots',
    where: [{ field: 'billingAccountId', operator: 'eq', value: billingAccountId }],
    namespace: 'billfn'
  });
}
