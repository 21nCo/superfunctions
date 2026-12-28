import type {
  BillFnCancelSubscriptionResponse,
  BillFnChangeSubscriptionResponse,
  BillFnCreateCheckoutResponse,
  BillFnEntitlementsResponse,
  BillFnReconciliationJobResponse,
  BillFnRefundChargeResponse,
  BillFnRestorePurchasesResponse,
  BillFnResumeSubscriptionResponse,
  BillFnSyncSubscriptionResponse,
  BillFnUsageResponse,
  BillFnVerifyCheckoutResponse
} from '@billfn/core';
import type { Envelope } from '@superfunctions/envelope';

export interface BillFnClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  credentials?: RequestCredentials;
}

export type BillFnClientErrorEnvelope = Extract<Envelope<never>, { ok: false }>;

export interface BillFnClient {
  getCatalog(): Promise<Envelope<import('@billfn/core').BillFnCatalog>>;
  getEntitlements(query?: Record<string, string>): Promise<BillFnEntitlementsResponse | BillFnClientErrorEnvelope>;
  getUsage(query?: Record<string, string>): Promise<BillFnUsageResponse | BillFnClientErrorEnvelope>;
  createCheckout(input: {
    subject?: import('@billfn/core').BillableSubject;
    planKey: string;
    provider: import('@billfn/core').BillingProviderName;
    interval?: import('@billfn/core').BillingInterval;
    /** A catalog price of the plan for the provider; the server decides whether the account may buy it. */
    priceId?: string;
    /** At most 20 entries; keys up to 40 characters; string (up to 500 characters), finite number or boolean values. */
    metadata?: Record<string, string | number | boolean>;
    /** Used only if the server enables `checkout.allowClientCustomer`. */
    customer?: {
      email?: string;
      name?: string;
      billing?: Record<string, unknown>;
    };
    /** If supplied, the URL must satisfy the server's checkout return-origin policy. */
    returnUrl?: string;
    /** If supplied, the URL must satisfy the server's checkout return-origin policy. */
    successUrl?: string;
    /** If supplied, the URL must satisfy the server's checkout return-origin policy. */
    cancelUrl?: string;
  }): Promise<BillFnCreateCheckoutResponse | BillFnClientErrorEnvelope>;
  verifyCheckout(input: {
    subject?: import('@billfn/core').BillableSubject;
    checkoutSessionId: string;
    payload?: Record<string, unknown>;
  }): Promise<BillFnVerifyCheckoutResponse | BillFnClientErrorEnvelope>;
  cancelSubscription(input: {
    subject?: import('@billfn/core').BillableSubject;
    subscriptionId?: string;
    reason?: string;
  }): Promise<BillFnCancelSubscriptionResponse | BillFnClientErrorEnvelope>;
  changeSubscription(input: {
    subject?: import('@billfn/core').BillableSubject;
    subscriptionId?: string;
    targetPriceId: string;
    effectiveAt?: import('@billfn/core').BillFnChangeEffectiveAt;
    /** The server answers 403 to a request with this field unless the host sets `subscriptions.allowCustomerProration`. Leave it out to use the provider default. */
    prorationBehavior?: import('@billfn/core').BillFnProrationBehavior;
    reason?: string;
  }): Promise<BillFnChangeSubscriptionResponse | BillFnClientErrorEnvelope>;
  resumeSubscription(input: {
    subject?: import('@billfn/core').BillableSubject;
    subscriptionId?: string;
  }): Promise<BillFnResumeSubscriptionResponse | BillFnClientErrorEnvelope>;
  refundCharge(input: {
    subject?: import('@billfn/core').BillableSubject;
    subscriptionId?: string;
    providerChargeId?: string;
    mode?: import('@billfn/core').BillFnRefundMode;
    amount?: number;
    reason?: string;
    /**
     * A key of 1 to 200 printable ASCII characters, scoped to the billing account. Set it on the original request.
     * Include the intended `providerChargeId` when available so a retry with no stored refund can't pick a newer
     * charge after renewal. If the outcome is unknown, retry the same request with its original key. BillFn
     * returns any refund already recorded for the key without sending another. Check `data.refund.status`
     * on an `ok: true` response. If the original request had no key, verify its outcome before trying again.
     * `details.retryWithNewIdempotencyKey: true` reports an unsent attempt. To try again, confirm the intended target,
     * include its `providerChargeId` when available, and use a new key. A prior full refund that stays pending
     * because the failure could not be saved can still block the new attempt.
     */
    idempotencyKey?: string;
  }): Promise<BillFnRefundChargeResponse | BillFnClientErrorEnvelope>;
  syncSubscription(input: {
    subject?: import('@billfn/core').BillableSubject;
    subscriptionId?: string;
  }): Promise<BillFnSyncSubscriptionResponse | BillFnClientErrorEnvelope>;
  restorePurchases(input: {
    subject?: import('@billfn/core').BillableSubject;
    planKey: string;
    provider: import('@billfn/core').BillingProviderName;
    priceId?: string;
    purchaseReference: string;
    payload?: Record<string, unknown>;
  }): Promise<BillFnRestorePurchasesResponse | BillFnClientErrorEnvelope>;
  enqueueReconciliationJob(input: {
    kind: import('@billfn/core').BillFnReconciliationJobKind;
    provider?: import('@billfn/core').BillingProviderName;
    billingAccountId?: string;
    subscriptionId?: string;
    providerEventId?: string;
    cursor?: string;
    payload?: Record<string, unknown>;
  }): Promise<BillFnReconciliationJobResponse | BillFnClientErrorEnvelope>;
  getReconciliationJob(jobId: string): Promise<BillFnReconciliationJobResponse | BillFnClientErrorEnvelope>;
  runReconciliationJob(jobId: string): Promise<BillFnReconciliationJobResponse | BillFnClientErrorEnvelope>;
}
