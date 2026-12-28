import { createBillFnRouter } from './router.js';
import { getSchema } from './schema.js';
import { createBillFnService } from './service.js';
import type { BillFnConfig, BillFnInstance } from './types.js';

export type * from './types.js';
export { getSchema, getSchemaMap } from './schema.js';
export { createBillFnError, billFnErrorRegistry } from './errors.js';
export { BILLFN_REGION_METADATA_KEY, createWebhookIngress, readRoutingKeys } from './ingress.js';
export type {
  BillFnIngressRegion,
  BillFnIngressResolveRegionInput,
  BillFnIngressRoute,
  BillFnIngressRouteDecision,
  BillFnIngressRoutingKeys,
  BillFnWebhookIngress,
  BillFnWebhookIngressConfig
} from './ingress.js';
export {
  BILLFN_IMPORTED_AT_METADATA_KEY,
  BILLFN_IMPORT_PENDING_METADATA_KEY,
  BILLFN_IMPORT_REPLAY_UNFINISHED_REASON,
  createBillFnReconciliationWorker
} from './service.js';

export function createBillFn(config: BillFnConfig): BillFnInstance {
  const service = createBillFnService(config);
  const router = createBillFnRouter(config);

  return {
    router,
    getSchema: () => getSchema(),
    getCatalog: service.getCatalog,
    createCheckout: service.createCheckout,
    verifyCheckout: service.verifyCheckout,
    cancelSubscription: service.cancelSubscription,
    changeSubscription: service.changeSubscription,
    resumeSubscription: service.resumeSubscription,
    refundCharge: (input) => service.refundCharge(input),
    syncSubscription: service.syncSubscription,
    restorePurchases: service.restorePurchases,
    recomputeEntitlements: service.recomputeEntitlements,
    getEntitlements: service.getEntitlements,
    getUsage: service.getUsage,
    getUsageQuota: service.getUsageQuota,
    recordUsage: service.recordUsage,
    reserveUsage: service.reserveUsage,
    commitUsage: service.commitUsage,
    releaseUsage: service.releaseUsage,
    handleWebhook: service.handleWebhook,
    enqueueReconciliationJob: service.enqueueReconciliationJob,
    getReconciliationJob: service.getReconciliationJob,
    runReconciliationJob: service.runReconciliationJob,
    services: {
      subscriptions: {
        list: service.listAccountSubscriptions,
        import: service.importSubscription
      },
      grants: {
        create: service.createGrant,
        revoke: service.revokeGrant
      },
      events: {
        dispatch: service.dispatchEvents,
        list: service.listEvents
      }
    },
    subscriptionProvider: service.subscriptionProvider,
    quotaProvider: service.quotaProvider
  };
}
