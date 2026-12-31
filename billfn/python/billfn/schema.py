"""Schema helpers for the Python billfn SDK."""

from __future__ import annotations

from typing import Any, Dict, List

BILLFN_SCHEMA_VERSION = 11


def get_schema() -> Dict[str, Any]:
    billing_accounts: Dict[str, Any] = {
        "modelName": "billingAccounts",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "ownerType": {"type": "string", "required": True},
            "ownerId": {"type": "string", "required": True},
            "currency": {"type": "string", "required": False},
            "region": {"type": "string", "required": False},
            "checkoutReservation": {"type": "string", "required": False},
            "metadata": {"type": "json", "required": False},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
    }

    subscriptions: Dict[str, Any] = {
        "modelName": "subscriptions",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "planKey": {"type": "string", "required": True},
            "priceId": {"type": "string", "required": True},
            "provider": {"type": "string", "required": True},
            "providerSubscriptionId": {"type": "string", "required": False},
            "providerCheckoutId": {"type": "string", "required": False},
            "providerChargeId": {"type": "string", "required": False},
            "status": {"type": "string", "required": True},
            "currentPeriodStart": {"type": "string", "required": False},
            "currentPeriodEnd": {"type": "string", "required": False},
            "cancelAt": {"type": "string", "required": False},
            "canceledAt": {"type": "string", "required": False},
            "trialEnd": {"type": "string", "required": False},
            "autoRenew": {"type": "boolean", "required": True},
            "metadata": {"type": "json", "required": False},
            "replacedReferencesPending": {"type": "boolean", "required": False},
            "lifecycleEventIds": {"type": "string", "required": False},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {"name": "subscriptions_billing_account_updated_idx", "fields": ["billingAccountId", "updatedAt"]},
            {
                "name": "subscriptions_provider_subscription_idx",
                "fields": ["provider", "providerSubscriptionId"],
                "unique": True,
            },
            {
                "name": "subscriptions_provider_charge_idx",
                "fields": ["provider", "providerChargeId"],
                "unique": True,
            },
            {
                "name": "subscriptions_replaced_references_pending_idx",
                "fields": ["provider", "replacedReferencesPending"],
            },
        ],
    }

    checkout_sessions: Dict[str, Any] = {
        "modelName": "checkoutSessions",
        "fields": {
            "checkoutSessionId": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "planKey": {"type": "string", "required": True},
            "priceId": {"type": "string", "required": True},
            "providerProductId": {"type": "string", "required": False},
            "provider": {"type": "string", "required": True},
            "providerCheckoutId": {"type": "string", "required": False},
            "providerSubscriptionId": {"type": "string", "required": False},
            "providerChargeId": {"type": "string", "required": False},
            "status": {"type": "string", "required": True},
            "checkoutUrl": {"type": "string", "required": False},
            "expiresAt": {"type": "string", "required": False},
            "clientAction": {"type": "json", "required": False},
            "metadata": {"type": "json", "required": False},
            "lifecycleEventIds": {"type": "string", "required": False},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {"name": "checkout_sessions_billing_account_idx", "fields": ["billingAccountId", "updatedAt"]},
            {"name": "checkout_sessions_provider_checkout_idx", "fields": ["provider", "providerCheckoutId"]},
            {"name": "checkout_sessions_provider_subscription_idx", "fields": ["provider", "providerSubscriptionId"]},
            {"name": "checkout_sessions_provider_charge_idx", "fields": ["provider", "providerChargeId"]},
        ],
    }

    entitlement_snapshots: Dict[str, Any] = {
        "modelName": "entitlementSnapshots",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "planKey": {"type": "string", "required": True},
            "status": {"type": "string", "required": True},
            "features": {"type": "json", "required": True},
            "limits": {"type": "json", "required": True},
            "effectiveAt": {"type": "string", "required": True},
            "expiresAt": {"type": "string", "required": False},
            "sourceEventId": {"type": "string", "required": False},
            "lifecycleEventIds": {"type": "string", "required": False},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {"name": "entitlements_billing_account_idx", "fields": ["billingAccountId"], "unique": True},
        ],
    }

    usage_meters: Dict[str, Any] = {
        "modelName": "usageMeters",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "resource": {"type": "string", "required": True},
            "current": {"type": "number", "required": True},
            "reserved": {"type": "number", "required": False},
            "usageRevision": {"type": "string", "required": False},
            "pendingUsage": {"type": "json", "required": False},
            "pendingUsageAt": {"type": "string", "required": False},
            "periodStart": {"type": "string", "required": False},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {"name": "usage_meters_billing_account_resource_idx", "fields": ["billingAccountId", "resource"], "unique": True},
            {"name": "usage_meters_pending_idx", "fields": ["pendingUsageAt"]},
        ],
    }

    usage_ledger: Dict[str, Any] = {
        "modelName": "usageLedger",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "resource": {"type": "string", "required": True},
            "amount": {"type": "number", "required": True},
            "idempotencyKey": {"type": "string", "required": False},
            "createdAt": {"type": "string", "required": True},
        },
        "indexes": [
            {
                "name": "usage_ledger_scope_key_idx",
                "fields": ["billingAccountId", "resource", "idempotencyKey"],
                "unique": True,
            },
        ],
    }

    usage_reservations: Dict[str, Any] = {
        "modelName": "usageReservations",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "resource": {"type": "string", "required": True},
            "amount": {"type": "number", "required": True},
            "status": {"type": "string", "required": True},
            "expiresAt": {"type": "string", "required": True},
        },
        "indexes": [
            {"name": "usage_reservations_expiry_idx", "fields": ["status", "expiresAt"]},
            {"name": "usage_reservations_scope_idx", "fields": ["billingAccountId", "resource", "status", "expiresAt"]},
        ],
    }

    webhook_receipts: Dict[str, Any] = {
        "modelName": "webhookReceipts",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "provider": {"type": "string", "required": True},
            "providerEventId": {"type": "string", "required": True},
            "eventType": {"type": "string", "required": True},
            "signatureVerified": {"type": "boolean", "required": True},
            "rawPayload": {"type": "json", "required": True},
            "createdAt": {"type": "string", "required": True},
            "processingJobId": {"type": "string", "required": False},
            "processingClaimedAt": {"type": "string", "required": False},
            "processedAt": {"type": "string", "required": False},
        },
        "indexes": [
            {"name": "webhook_receipts_provider_event_idx", "fields": ["provider", "providerEventId"], "unique": True},
        ],
    }

    billing_events: Dict[str, Any] = {
        "modelName": "billingEvents",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "type": {"type": "string", "required": True},
            "payload": {"type": "json", "required": True},
            "createdAt": {"type": "string", "required": True},
        },
    }

    refunds: Dict[str, Any] = {
        "modelName": "refunds",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "subscriptionId": {"type": "string", "required": False},
            "provider": {"type": "string", "required": True},
            "providerChargeId": {"type": "string", "required": False},
            "providerRefundId": {"type": "string", "required": False},
            "idempotencyKey": {"type": "string", "required": False},
            "dispatchReference": {"type": "string", "required": False},
            "reservationId": {"type": "string", "required": False},
            "mode": {"type": "string", "required": True},
            "amount": {"type": "number", "required": False},
            "currency": {"type": "string", "required": False},
            "reason": {"type": "string", "required": False},
            "status": {"type": "string", "required": True},
            "operationStatus": {"type": "string", "required": True},
            "clientAction": {"type": "json", "required": False},
            "metadata": {"type": "json", "required": False},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {"name": "refunds_subscription_idx", "fields": ["subscriptionId", "updatedAt"]},
            {"name": "refunds_provider_charge_idx", "fields": ["provider", "providerChargeId"]},
            {
                "name": "refunds_provider_refund_idx",
                "fields": ["provider", "providerRefundId"],
                "unique": True,
            },
        ],
    }

    refund_ledgers: Dict[str, Any] = {
        "modelName": "refundLedgers",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "provider": {"type": "string", "required": True},
            "reference": {"type": "string", "required": True},
            "chargeTotal": {"type": "number", "required": False},
            "entries": {"type": "json", "required": True},
            "revision": {"type": "number", "required": True},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
    }

    subscription_change_requests: Dict[str, Any] = {
        "modelName": "subscriptionChangeRequests",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "subscriptionId": {"type": "string", "required": True},
            "provider": {"type": "string", "required": True},
            "currentPriceId": {"type": "string", "required": True},
            "targetPriceId": {"type": "string", "required": True},
            "effectiveAt": {"type": "string", "required": True},
            "prorationBehavior": {"type": "string", "required": True},
            "status": {"type": "string", "required": True},
            "operationStatus": {"type": "string", "required": True},
            "clientAction": {"type": "json", "required": False},
            "metadata": {"type": "json", "required": False},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {
                "name": "subscription_change_requests_subscription_idx",
                "fields": ["subscriptionId", "updatedAt"],
            }
        ],
    }

    reconciliation_jobs: Dict[str, Any] = {
        "modelName": "reconciliationJobs",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "kind": {"type": "string", "required": True},
            "status": {"type": "string", "required": True},
            "provider": {"type": "string", "required": False},
            "billingAccountId": {"type": "string", "required": False},
            "subscriptionId": {"type": "string", "required": False},
            "providerEventId": {"type": "string", "required": False},
            "cursor": {"type": "string", "required": False},
            "attempts": {"type": "number", "required": True},
            "error": {"type": "string", "required": False},
            "payload": {"type": "json", "required": False},
            "deferredHistoryRetry": {"type": "string", "required": False},
            "historyRetryDispatchAt": {"type": "string", "required": False},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
            "completedAt": {"type": "string", "required": False},
        },
        "indexes": [
            {
                "name": "reconciliation_jobs_kind_status_idx",
                "fields": ["kind", "status", "updatedAt"],
            },
            {
                "name": "reconciliation_jobs_deferred_history_retry_idx",
                "fields": ["deferredHistoryRetry", "provider", "status", "updatedAt"],
            },
            {
                "name": "reconciliation_jobs_subscription_idx",
                "fields": ["subscriptionId", "updatedAt"],
            },
            {
                "name": "reconciliation_jobs_account_idx",
                "fields": ["billingAccountId", "updatedAt"],
            },
        ],
    }

    reconciliation_cursors: Dict[str, Any] = {
        "modelName": "reconciliationCursors",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "provider": {"type": "string", "required": True},
            "cursorKey": {"type": "string", "required": True},
            "cursor": {"type": "string", "required": False},
            "updatedAt": {"type": "string", "required": True},
            "metadata": {"type": "json", "required": False},
        },
        "indexes": [
            {
                "name": "reconciliation_cursors_provider_key_idx",
                "fields": ["provider", "cursorKey"],
                "unique": True,
            }
        ],
    }

    unlinked_webhook_events: Dict[str, Any] = {
        "modelName": "unlinkedWebhookEvents",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "provider": {"type": "string", "required": True},
            "providerEventId": {"type": "string", "required": True},
            "providerReference": {"type": "string", "required": True},
            "providerSecondaryReference": {"type": "string", "required": False},
            "eventType": {"type": "string", "required": True},
            "occurredAt": {"type": "string", "required": False},
            "reason": {"type": "string", "required": True},
            "metadataBillingAccountId": {"type": "string", "required": False},
            "status": {"type": "string", "required": True},
            "event": {"type": "json", "required": True},
            "replayClaimId": {"type": "string", "required": False},
            "replayClaimedAt": {"type": "string", "required": False},
            "replayedAt": {"type": "string", "required": False},
            "subscriptionId": {"type": "string", "required": False},
            "error": {"type": "string", "required": False},
            "expiresAt": {"type": "string", "required": True},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {
                "name": "unlinked_webhook_events_provider_event_idx",
                "fields": ["provider", "providerEventId"],
                "unique": True,
            },
            {
                "name": "unlinked_webhook_events_provider_reference_idx",
                "fields": ["provider", "providerReference", "status"],
            },
            {
                "name": "unlinked_webhook_events_provider_secondary_reference_idx",
                "fields": ["provider", "providerSecondaryReference", "status"],
            },
            {
                "name": "unlinked_webhook_events_expires_idx",
                "fields": ["expiresAt"],
            },
        ],
    }

    replaced_provider_references: Dict[str, Any] = {
        "modelName": "replacedProviderReferences",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "provider": {"type": "string", "required": True},
            "providerReference": {"type": "string", "required": True},
            "subscriptionId": {"type": "string", "required": True},
            "billingAccountId": {"type": "string", "required": True},
            "replacedAt": {"type": "string", "required": True},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {
                "name": "replaced_provider_references_provider_reference_idx",
                "fields": ["provider", "providerReference"],
                "unique": True,
            },
        ],
    }

    entitlement_grants = {
        "modelName": "entitlementGrants",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "billingAccountId": {"type": "string", "required": True},
            "planKey": {"type": "string", "required": True},
            "kind": {"type": "string", "required": True},
            "startsAt": {"type": "string", "required": True},
            "expiresAt": {"type": "string", "required": True},
            "revokedAt": {"type": "string", "required": False},
            "operator": {"type": "json", "required": False},
            "reason": {"type": "string", "required": False},
            "revokedBy": {"type": "json", "required": False},
            "revokeReason": {"type": "string", "required": False},
            "eventsPending": {"type": "boolean", "required": False},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {
                "name": "entitlement_grants_billing_account_idx",
                "fields": ["billingAccountId", "createdAt"],
            },
            {
                "name": "entitlement_grants_expires_idx",
                "fields": ["expiresAt"],
            },
            {
                "name": "entitlement_grants_events_pending_idx",
                "fields": ["eventsPending", "updatedAt"],
            },
        ],
    }

    lifecycle_events = {
        "modelName": "lifecycleEvents",
        "fields": {
            "id": {"type": "string", "required": True, "unique": True},
            "type": {"type": "string", "required": True},
            "billingAccountId": {"type": "string", "required": True},
            "occurredAt": {"type": "string", "required": True},
            "data": {"type": "json", "required": True},
            "status": {"type": "string", "required": True},
            "attempts": {"type": "number", "required": True},
            "nextAttemptAt": {"type": "string", "required": True},
            "claimId": {"type": "string", "required": False},
            "lastError": {"type": "string", "required": False},
            "deliveredAt": {"type": "string", "required": False},
            "failedAt": {"type": "string", "required": False},
            "createdAt": {"type": "string", "required": True},
            "updatedAt": {"type": "string", "required": True},
        },
        "indexes": [
            {
                "name": "lifecycle_events_status_next_attempt_idx",
                "fields": ["status", "nextAttemptAt"],
            },
            {
                "name": "lifecycle_events_billing_account_idx",
                "fields": ["billingAccountId", "createdAt"],
            },
        ],
    }

    schemas: List[Dict[str, Any]] = [
        billing_accounts,
        subscriptions,
        checkout_sessions,
        entitlement_snapshots,
        usage_meters,
        usage_ledger,
        usage_reservations,
        webhook_receipts,
        billing_events,
        refunds,
        refund_ledgers,
        subscription_change_requests,
        reconciliation_jobs,
        reconciliation_cursors,
        unlinked_webhook_events,
        replaced_provider_references,
        entitlement_grants,
        lifecycle_events,
    ]

    return {"version": BILLFN_SCHEMA_VERSION, "schemas": schemas}
