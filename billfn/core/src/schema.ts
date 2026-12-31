import type { TableSchema, TableSchemaMap } from '@superfunctions/db';

export interface BillFnSchemaOptions {
  namespace?: string;
}

export function getSchema(_options: BillFnSchemaOptions = {}): { version: number; schemas: TableSchema[] } {
  const billingAccounts: TableSchema = {
    modelName: 'billingAccounts',
    fields: {
      id: { type: 'string', required: true, unique: true },
      ownerType: { type: 'string', required: true },
      ownerId: { type: 'string', required: true },
      currency: { type: 'string', required: false },
      region: { type: 'string', required: false },
      checkoutReservation: { type: 'string', required: false },
      metadata: { type: 'json', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    }
  };

  const subscriptions: TableSchema = {
    modelName: 'subscriptions',
    fields: {
      id: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      planKey: { type: 'string', required: true },
      priceId: { type: 'string', required: true },
      provider: { type: 'string', required: true },
      providerSubscriptionId: { type: 'string', required: false },
      providerCheckoutId: { type: 'string', required: false },
      providerChargeId: { type: 'string', required: false },
      status: { type: 'string', required: true },
      currentPeriodStart: { type: 'string', required: false },
      currentPeriodEnd: { type: 'string', required: false },
      cancelAt: { type: 'string', required: false },
      canceledAt: { type: 'string', required: false },
      trialEnd: { type: 'string', required: false },
      autoRenew: { type: 'boolean', required: true },
      metadata: { type: 'json', required: false },
      replacedReferencesPending: { type: 'boolean', required: false },
      lifecycleEventIds: { type: 'string', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'subscriptions_billing_account_updated_idx', fields: ['billingAccountId', 'updatedAt'] },
      { name: 'subscriptions_provider_subscription_idx', fields: ['provider', 'providerSubscriptionId'], unique: true },
      { name: 'subscriptions_provider_charge_idx', fields: ['provider', 'providerChargeId'], unique: true },
      { name: 'subscriptions_replaced_references_pending_idx', fields: ['provider', 'replacedReferencesPending'] }
    ]
  };

  const checkoutSessions: TableSchema = {
    modelName: 'checkoutSessions',
    fields: {
      checkoutSessionId: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      planKey: { type: 'string', required: true },
      priceId: { type: 'string', required: true },
      providerProductId: { type: 'string', required: false },
      provider: { type: 'string', required: true },
      providerCheckoutId: { type: 'string', required: false },
      providerSubscriptionId: { type: 'string', required: false },
      providerChargeId: { type: 'string', required: false },
      status: { type: 'string', required: true },
      checkoutUrl: { type: 'string', required: false },
      expiresAt: { type: 'string', required: false },
      clientAction: { type: 'json', required: false },
      metadata: { type: 'json', required: false },
      lifecycleEventIds: { type: 'string', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'checkout_sessions_billing_account_idx', fields: ['billingAccountId', 'updatedAt'] },
      { name: 'checkout_sessions_provider_checkout_idx', fields: ['provider', 'providerCheckoutId'] },
      { name: 'checkout_sessions_provider_subscription_idx', fields: ['provider', 'providerSubscriptionId'] },
      { name: 'checkout_sessions_provider_charge_idx', fields: ['provider', 'providerChargeId'] }
    ]
  };

  const entitlementSnapshots: TableSchema = {
    modelName: 'entitlementSnapshots',
    fields: {
      id: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      planKey: { type: 'string', required: true },
      status: { type: 'string', required: true },
      features: { type: 'json', required: true },
      limits: { type: 'json', required: true },
      effectiveAt: { type: 'string', required: true },
      expiresAt: { type: 'string', required: false },
      sourceEventId: { type: 'string', required: false },
      lifecycleEventIds: { type: 'string', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'entitlements_billing_account_idx', fields: ['billingAccountId'], unique: true }
    ]
  };

  const usageMeters: TableSchema = {
    modelName: 'usageMeters',
    fields: {
      id: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      resource: { type: 'string', required: true },
      current: { type: 'number', required: true },
      reserved: { type: 'number', required: false },
      usageRevision: { type: 'string', required: false },
      pendingUsage: { type: 'json', required: false },
      pendingUsageAt: { type: 'string', required: false },
      periodStart: { type: 'string', required: false },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'usage_meters_billing_account_resource_idx', fields: ['billingAccountId', 'resource'], unique: true },
      { name: 'usage_meters_pending_idx', fields: ['pendingUsageAt'] }
    ]
  };

  const usageLedger: TableSchema = {
    modelName: 'usageLedger',
    fields: {
      id: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      resource: { type: 'string', required: true },
      amount: { type: 'number', required: true },
      idempotencyKey: { type: 'string', required: false },
      createdAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'usage_ledger_scope_key_idx', fields: ['billingAccountId', 'resource', 'idempotencyKey'], unique: true }
    ]
  };

  const usageReservations: TableSchema = {
    modelName: 'usageReservations',
    fields: {
      id: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      resource: { type: 'string', required: true },
      amount: { type: 'number', required: true },
      status: { type: 'string', required: true },
      expiresAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'usage_reservations_expiry_idx', fields: ['status', 'expiresAt'] },
      { name: 'usage_reservations_scope_idx', fields: ['billingAccountId', 'resource', 'status', 'expiresAt'] }
    ]
  };

  const webhookReceipts: TableSchema = {
    modelName: 'webhookReceipts',
    fields: {
      id: { type: 'string', required: true, unique: true },
      provider: { type: 'string', required: true },
      providerEventId: { type: 'string', required: true },
      eventType: { type: 'string', required: true },
      signatureVerified: { type: 'boolean', required: true },
      rawPayload: { type: 'json', required: true },
      createdAt: { type: 'string', required: true },
      processingJobId: { type: 'string', required: false },
      processingClaimedAt: { type: 'string', required: false },
      processedAt: { type: 'string', required: false }
    },
    indexes: [
      { name: 'webhook_receipts_provider_event_idx', fields: ['provider', 'providerEventId'], unique: true }
    ]
  };

  const unlinkedWebhookEvents: TableSchema = {
    modelName: 'unlinkedWebhookEvents',
    fields: {
      id: { type: 'string', required: true, unique: true },
      provider: { type: 'string', required: true },
      providerEventId: { type: 'string', required: true },
      providerReference: { type: 'string', required: true },
      providerSecondaryReference: { type: 'string', required: false },
      eventType: { type: 'string', required: true },
      occurredAt: { type: 'string', required: false },
      reason: { type: 'string', required: true },
      metadataBillingAccountId: { type: 'string', required: false },
      status: { type: 'string', required: true },
      event: { type: 'json', required: true },
      replayClaimId: { type: 'string', required: false },
      replayClaimedAt: { type: 'string', required: false },
      replayedAt: { type: 'string', required: false },
      subscriptionId: { type: 'string', required: false },
      error: { type: 'string', required: false },
      expiresAt: { type: 'string', required: true },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'unlinked_webhook_events_provider_event_idx', fields: ['provider', 'providerEventId'], unique: true },
      { name: 'unlinked_webhook_events_provider_reference_idx', fields: ['provider', 'providerReference', 'status'] },
      {
        name: 'unlinked_webhook_events_provider_secondary_reference_idx',
        fields: ['provider', 'providerSecondaryReference', 'status']
      },
      { name: 'unlinked_webhook_events_expires_idx', fields: ['expiresAt'] }
    ]
  };

  const replacedProviderReferences: TableSchema = {
    modelName: 'replacedProviderReferences',
    fields: {
      id: { type: 'string', required: true, unique: true },
      provider: { type: 'string', required: true },
      providerReference: { type: 'string', required: true },
      subscriptionId: { type: 'string', required: true },
      billingAccountId: { type: 'string', required: true },
      replacedAt: { type: 'string', required: true },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'replaced_provider_references_provider_reference_idx', fields: ['provider', 'providerReference'], unique: true }
    ]
  };

  const entitlementGrants: TableSchema = {
    modelName: 'entitlementGrants',
    fields: {
      id: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      planKey: { type: 'string', required: true },
      kind: { type: 'string', required: true },
      startsAt: { type: 'string', required: true },
      expiresAt: { type: 'string', required: true },
      revokedAt: { type: 'string', required: false },
      operator: { type: 'json', required: false },
      reason: { type: 'string', required: false },
      revokedBy: { type: 'json', required: false },
      revokeReason: { type: 'string', required: false },
      eventsPending: { type: 'boolean', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'entitlement_grants_billing_account_idx', fields: ['billingAccountId', 'createdAt'] },
      { name: 'entitlement_grants_expires_idx', fields: ['expiresAt'] },
      { name: 'entitlement_grants_events_pending_idx', fields: ['eventsPending', 'updatedAt'] }
    ]
  };

  const lifecycleEvents: TableSchema = {
    modelName: 'lifecycleEvents',
    fields: {
      id: { type: 'string', required: true, unique: true },
      type: { type: 'string', required: true },
      billingAccountId: { type: 'string', required: true },
      occurredAt: { type: 'string', required: true },
      data: { type: 'json', required: true },
      status: { type: 'string', required: true },
      attempts: { type: 'number', required: true },
      nextAttemptAt: { type: 'string', required: true },
      claimId: { type: 'string', required: false },
      lastError: { type: 'string', required: false },
      deliveredAt: { type: 'string', required: false },
      failedAt: { type: 'string', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'lifecycle_events_status_next_attempt_idx', fields: ['status', 'nextAttemptAt'] },
      { name: 'lifecycle_events_billing_account_idx', fields: ['billingAccountId', 'createdAt'] }
    ]
  };

  const billingEvents: TableSchema = {
    modelName: 'billingEvents',
    fields: {
      id: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      type: { type: 'string', required: true },
      payload: { type: 'json', required: true },
      createdAt: { type: 'string', required: true }
    }
  };

  const refunds: TableSchema = {
    modelName: 'refunds',
    fields: {
      id: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      subscriptionId: { type: 'string', required: false },
      provider: { type: 'string', required: true },
      providerChargeId: { type: 'string', required: false },
      providerRefundId: { type: 'string', required: false },
      idempotencyKey: { type: 'string', required: false },
      dispatchReference: { type: 'string', required: false },
      reservationId: { type: 'string', required: false },
      mode: { type: 'string', required: true },
      amount: { type: 'number', required: false },
      currency: { type: 'string', required: false },
      reason: { type: 'string', required: false },
      status: { type: 'string', required: true },
      operationStatus: { type: 'string', required: true },
      clientAction: { type: 'json', required: false },
      metadata: { type: 'json', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'refunds_subscription_idx', fields: ['subscriptionId', 'updatedAt'] },
      { name: 'refunds_provider_charge_idx', fields: ['provider', 'providerChargeId'] },
      { name: 'refunds_provider_refund_idx', fields: ['provider', 'providerRefundId'], unique: true }
    ]
  };

  // One record per (provider, charge reference), with an id derived from them: every decision about the charge's
  // refunds is a conditional write on its revision (see the refunds section of the server setup docs).
  const refundLedgers: TableSchema = {
    modelName: 'refundLedgers',
    fields: {
      id: { type: 'string', required: true, unique: true },
      provider: { type: 'string', required: true },
      reference: { type: 'string', required: true },
      chargeTotal: { type: 'number', required: false },
      entries: { type: 'json', required: true },
      revision: { type: 'number', required: true },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    }
  };

  const subscriptionChangeRequests: TableSchema = {
    modelName: 'subscriptionChangeRequests',
    fields: {
      id: { type: 'string', required: true, unique: true },
      billingAccountId: { type: 'string', required: true },
      subscriptionId: { type: 'string', required: true },
      provider: { type: 'string', required: true },
      currentPriceId: { type: 'string', required: true },
      targetPriceId: { type: 'string', required: true },
      effectiveAt: { type: 'string', required: true },
      prorationBehavior: { type: 'string', required: true },
      status: { type: 'string', required: true },
      operationStatus: { type: 'string', required: true },
      clientAction: { type: 'json', required: false },
      metadata: { type: 'json', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true }
    },
    indexes: [
      { name: 'subscription_change_requests_subscription_idx', fields: ['subscriptionId', 'updatedAt'] }
    ]
  };

  const reconciliationJobs: TableSchema = {
    modelName: 'reconciliationJobs',
    fields: {
      id: { type: 'string', required: true, unique: true },
      kind: { type: 'string', required: true },
      status: { type: 'string', required: true },
      provider: { type: 'string', required: false },
      billingAccountId: { type: 'string', required: false },
      subscriptionId: { type: 'string', required: false },
      providerEventId: { type: 'string', required: false },
      cursor: { type: 'string', required: false },
      attempts: { type: 'number', required: true },
      error: { type: 'string', required: false },
      payload: { type: 'json', required: false },
      deferredHistoryRetry: { type: 'string', required: false },
      historyRetryDispatchAt: { type: 'string', required: false },
      createdAt: { type: 'string', required: true },
      updatedAt: { type: 'string', required: true },
      completedAt: { type: 'string', required: false }
    },
    indexes: [
      { name: 'reconciliation_jobs_kind_status_idx', fields: ['kind', 'status', 'updatedAt'] },
      {
        name: 'reconciliation_jobs_deferred_history_retry_idx',
        fields: ['deferredHistoryRetry', 'provider', 'status', 'updatedAt']
      },
      { name: 'reconciliation_jobs_subscription_idx', fields: ['subscriptionId', 'updatedAt'] },
      { name: 'reconciliation_jobs_account_idx', fields: ['billingAccountId', 'updatedAt'] }
    ]
  };

  const reconciliationCursors: TableSchema = {
    modelName: 'reconciliationCursors',
    fields: {
      id: { type: 'string', required: true, unique: true },
      provider: { type: 'string', required: true },
      cursorKey: { type: 'string', required: true },
      cursor: { type: 'string', required: false },
      updatedAt: { type: 'string', required: true },
      metadata: { type: 'json', required: false }
    },
    indexes: [
      { name: 'reconciliation_cursors_provider_key_idx', fields: ['provider', 'cursorKey'], unique: true }
    ]
  };

  const schemas = [
    billingAccounts,
    subscriptions,
    checkoutSessions,
    entitlementSnapshots,
    usageMeters,
    usageLedger,
    usageReservations,
    webhookReceipts,
    billingEvents,
    refunds,
    refundLedgers,
    subscriptionChangeRequests,
    reconciliationJobs,
    reconciliationCursors,
    unlinkedWebhookEvents,
    replacedProviderReferences,
    entitlementGrants,
    lifecycleEvents
  ];

  return {
    version: 11,
    schemas
  };
}

export function getSchemaMap(options: BillFnSchemaOptions = {}): TableSchemaMap {
  const { schemas } = getSchema(options);
  return Object.fromEntries(schemas.map((schema) => [schema.modelName, schema]));
}
