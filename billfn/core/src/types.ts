import type { Adapter, TableSchema } from '@superfunctions/db';
import type { Envelope } from '@superfunctions/envelope';
import type { Router } from '@superfunctions/http';
import type { MetricsEmitter } from '@superfunctions/metrics';

export type BillingProviderName =
  | 'dodo'
  | 'apple'
  | 'stripe'
  | 'polar'
  | 'google-play'
  | 'microsoft-store';

export type BillingOwnerType = 'user' | 'organization';
export type BillingActorType = 'user' | 'api-key' | 'service';
export type BillingPriceKind = 'subscription' | 'one_time';
export type BillingInterval = 'month' | 'year' | 'lifetime';

export type SubscriptionStatus =
  | 'pending'
  | 'trialing'
  | 'active'
  | 'grace'
  | 'past_due'
  | 'canceled'
  | 'expired'
  | 'paused'
  | 'failed';

export type EntitlementStatus = 'trialing' | 'active' | 'grace' | 'inactive';
export type CheckoutSessionStatus =
  | 'pending'
  | 'requires_action'
  | 'succeeded'
  | 'failed'
  | 'expired';

export type BillFnOperationStatus = 'applied' | 'requires_action';
/**
 * What the provider confirmed for a refund: `applied`, `requires_action`, or `unknown` when there is no
 * conclusive answer. An accepted refund without a confirmed outcome can also be `unknown`.
 */
export type BillFnRefundOperationStatus = BillFnOperationStatus | 'unknown';
export type BillFnChangeEffectiveAt = 'immediate' | 'next_renewal';
export type BillFnProrationBehavior = 'provider_default' | 'prorate' | 'none';
export type BillFnRefundMode = 'full' | 'prorated_remaining_period' | 'custom';
export type BillFnReconciliationJobStatus = 'pending' | 'running' | 'succeeded' | 'failed';
export type BillFnReconciliationJobKind =
  | 'webhook-event'
  | 'subscription-sync'
  | 'account-scan'
  | 'notification-history-backfill'
  | 'webhook-replay'
  | 'lifecycle-events';

export interface BillableSubject {
  actorId?: string;
  actorType?: BillingActorType;
  principalId?: string;
  tenantId?: string;
  organizationId?: string;
}

export interface BillingAccountResolver {
  resolve(input: BillableSubject): Promise<{
    billingAccountId: string;
    ownerType: BillingOwnerType;
    ownerId: string;
  } | null>;
}

/** When a usage limit refills: `calendar_month` is the first of each month, 00:00 UTC. */
export type BillFnLimitRefill = 'calendar_month';

export interface BillFnPlanDefinition {
  productKey: string;
  planKey: string;
  /** Plans sharing this key share checkout trial eligibility. Defaults to planKey. */
  family?: string;
  displayName: string;
  description?: string;
  features: Record<string, boolean>;
  limits: Record<string, number>;
  /** Limits that refill, by resource. A limit that is not listed never refills. */
  limitRefills?: Record<string, BillFnLimitRefill>;
  metadata?: Record<string, unknown>;
  prices: BillFnPriceDefinition[];
}

export interface BillFnPriceDefinition {
  priceId: string;
  provider: BillingProviderName;
  providerProductId: string;
  displayName?: string;
  currency: string;
  amount: number;
  kind: BillingPriceKind;
  interval: BillingInterval;
  trialDays?: number;
  /** Calendar time granted by a confirmed one-time purchase. Adapters report completion with `paymentConfirmed` or `accessTermConfirmed`. */
  accessTerm?: BillFnAccessTerm;
  /**
   * Restricts who may buy this price, for example `first-purchase` for an
   * introductory discount. Checkout and plan changes sell a tagged price only
   * when the host's `checkout.isPriceEligible` hook approves it for the billing
   * account, and checkout never picks a tagged price as the default for a plan,
   * provider and interval.
   */
  eligibility?: string;
  metadata?: Record<string, unknown>;
}

export interface BillFnAccessTerm {
  unit: 'month' | 'year';
  count: number;
}

export interface BillFnCatalog {
  plans: BillFnPlanDefinition[];
}

export interface BillFnBillingAccount {
  id: string;
  ownerType: BillingOwnerType;
  ownerId: string;
  currency?: string;
  region?: string;
  metadata?: Record<string, unknown>;
  /** Internal reservation value used for atomic checkout admission. */
  checkoutReservation?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillFnSubscription {
  id: string;
  billingAccountId: string;
  planKey: string;
  priceId: string;
  provider: BillingProviderName;
  providerSubscriptionId?: string;
  providerCheckoutId?: string;
  providerChargeId?: string;
  status: SubscriptionStatus;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  cancelAt?: string;
  canceledAt?: string;
  trialEnd?: string;
  autoRenew: boolean;
  metadata?: Record<string, unknown>;
  /**
   * Set while references a committed mutation's write dropped could not be
   * recorded as replaced; they are saved in metadata and recorded by the next write.
   */
  replacedReferencesPending?: boolean | null;
  /**
   * Without transactions (and with `onEvent`), the ids of the lifecycle
   * events the latest write that caused any recorded, space-separated: the
   * proof a stopped write leaves that it applied. Internal.
   */
  lifecycleEventIds?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A server-side account subscription or purchase, without provider references or raw metadata. */
export interface BillFnAccountSubscription extends Pick<BillFnSubscription,
  'id' | 'planKey' | 'priceId' | 'provider' | 'status' | 'autoRenew' |
  'currentPeriodStart' | 'currentPeriodEnd' | 'cancelAt' | 'canceledAt' | 'createdAt'
> {
  /** The sold kind, when known. Older rows may need the corresponding catalog price. */
  priceKind?: BillingPriceKind;
  /** The current catalog price's interval, when the price is still configured. */
  interval?: BillingInterval;
  /**
   * When BillFn first stored a one-time purchase as paid, or a subscription that renews with the proof of its first
   * payment, when known. It is never the time of a later renewal: when BillFn is not sure, the time is missing. A
   * purchase that changed between the two kinds does not show the time of the other kind.
   */
  purchasedAt?: string;
}

export interface BillFnCheckoutSession {
  checkoutSessionId: string;
  billingAccountId: string;
  planKey: string;
  priceId: string;
  /**
   * The provider product the session sold, written by BillFn when it creates the session. The price's catalog product
   * may change later. Empty on sessions stored before schema version 11. Internal.
   */
  providerProductId?: string | null;
  provider: BillingProviderName;
  providerCheckoutId?: string;
  providerSubscriptionId?: string;
  providerChargeId?: string;
  status: CheckoutSessionStatus;
  checkoutUrl?: string;
  expiresAt?: string | null;
  clientAction?: BillFnClientAction;
  metadata?: Record<string, unknown>;
  /** As on `BillFnSubscription`. Internal. */
  lifecycleEventIds?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillFnEntitlementSnapshot {
  id: string;
  billingAccountId: string;
  planKey: string;
  status: EntitlementStatus;
  features: Record<string, boolean>;
  limits: Record<string, number>;
  effectiveAt: string;
  expiresAt?: string;
  sourceEventId?: string;
  /** As on `BillFnSubscription`. Internal. */
  lifecycleEventIds?: string | null;
  /**
   * Set when an active entitlement grant, not the account's paid subscription,
   * supplies this snapshot (`trialing` for a trial, `active` for a comp) until
   * `expiresAt`. Never stored: every read derives it from the grant.
   */
  grant?: BillFnEntitlementSnapshotGrant;
  createdAt: string;
  updatedAt: string;
}

export interface BillFnEntitlementSnapshotGrant {
  id: string;
  kind: BillFnEntitlementGrantKind;
  expiresAt: string;
}

/** A trial (`trialing` entitlements, once per billing account) or a comp (`active`, revocable). */
export type BillFnEntitlementGrantKind = 'trial' | 'comp';

/** Derived when a grant is read: `revoked` once revoked, otherwise `expired` from `expiresAt` on. */
export type BillFnEntitlementGrantStatus = 'active' | 'expired' | 'revoked';

/**
 * Entitlements granted without payment until `expiresAt`. A paid subscription
 * whose entitlements are not `inactive` supersedes a grant; once the grant
 * expires or is revoked, the account falls back to its paid state, or to
 * `inactive` without one.
 */
export interface BillFnEntitlementGrant {
  id: string;
  billingAccountId: string;
  planKey: string;
  kind: BillFnEntitlementGrantKind;
  /** Derived from `revokedAt` and `expiresAt` when read; not stored. */
  status: BillFnEntitlementGrantStatus;
  startsAt: string;
  expiresAt: string;
  revokedAt?: string | null;
  operator?: BillFnOperator | null;
  reason?: string | null;
  revokedBy?: BillFnOperator | null;
  revokeReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The subject-facing view of a grant, as `getEntitlements` and `GET /entitlements` return it. */
export interface BillFnEntitlementGrantSummary {
  id: string;
  kind: BillFnEntitlementGrantKind;
  planKey: string;
  status: BillFnEntitlementGrantStatus;
  startsAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface BillFnUsageMeter {
  id: string;
  billingAccountId: string;
  resource: string;
  current: number;
  reserved?: number | null;
  /** Start of the period `current` belongs to. Unset while the limit never refilled. */
  periodStart?: string | null;
  updatedAt: string;
}

export interface BillFnUsageLedgerEntry {
  id: string;
  billingAccountId: string;
  resource: string;
  amount: number;
  idempotencyKey?: string;
  createdAt: string;
}

export interface BillFnRecordUsageInput {
  subject: BillableSubject;
  resource: string;
  amount: number;
  idempotencyKey?: string;
}

export interface BillFnReserveUsageInput extends BillFnRecordUsageInput {
  idempotencyKey: string;
  ttlSeconds?: number;
}

export interface BillFnUsageReservationResult {
  reservationId: string;
  /** True only while the reservation is `active`: its units are held for this idempotency key. */
  granted: boolean;
  state: BillFnUsageReservationState;
  /** The units reserved, or asked for when `denied`. They are held only while `active`. */
  amount: number;
  /** When the hold ends unless it is committed or released before. */
  expiresAt: string;
  /**
   * False when this call made the reservation, true when it found it. At most one call gets false for a
   * reservation. The call that made it can get true when the database adapter does not report whether a write applied.
   */
  repeated: boolean;
}

/** `released`, `expired` and `denied` ended without being counted: the same idempotency key can reserve again. */
export type BillFnUsageReservationState = 'active' | 'committed' | 'released' | 'expired' | 'denied';

/** `details.reason` of a `BILLFN_CONFLICT` from a usage call. After `concurrent_writes` the same call can be repeated. */
export type BillFnUsageConflictReason = 'reservation_expired' | 'reservation_inactive' | 'concurrent_writes';

/**
 * Whose hold a reservation ID must be, with the subject and resource it was reserved for. The hold of another billing
 * account or resource is answered like an unknown ID. Give both or neither.
 */
export type BillFnUsageReservationOwner =
  | Pick<BillFnRecordUsageInput, 'subject' | 'resource'>
  | { subject?: never; resource?: never };

/** A reading of one usage limit, not a promise. Only `reserveUsage` admits work. */
export interface BillFnUsageQuota {
  billingAccountId: string;
  /** The name the caller asked for. */
  resource: string;
  /** Below 0: unlimited. */
  limit: number;
  /** Committed or recorded in the current period, or in total when the limit never refills. */
  used: number;
  /** Held by open reservations. A hold that expires during the call can still be included. */
  reserved: number;
  refill: 'never' | BillFnLimitRefill;
  /**
   * The current period, from `start` up to but not including `end`, the moment the
   * limit refills. Null when it never refills. `end` is null when BillFn does not
   * know that moment; for `calendar_month` it is always known.
   */
  period: { start: string; end: string | null } | null;
}

export interface BillFnWebhookReceipt {
  id: string;
  provider: BillingProviderName;
  providerEventId: string;
  eventType: string;
  signatureVerified: boolean;
  rawPayload: Record<string, unknown>;
  createdAt: string;
  processingJobId?: string | null;
  processingClaimedAt?: string | null;
  processedAt?: string | null;
}

/**
 * Why a verified webhook event could not be applied to a subscription:
 * - `billing_account_metadata_missing`: the provider record carries no `billfn_billing_account_id` metadata.
 * - `billing_account_not_found`: the metadata names a billing account that does not exist.
 * - `price_not_found`: the event's product or price is not in the catalog.
 * - `billing_account_unavailable`: a subscription matches the reference but its billing account is gone.
 * - `provider_reference_replaced`: a subscription write (an event, a replay, a provider read or a mutation) dropped the reference, possibly before this event was first delivered, and no subscription holds it.
 * - `subscription_import_pending`: an operator import holds the reference on a subscription it has not accepted yet; the import replays the event once it accepts it, and a refused import leaves it unlinked.
 */
export type BillFnUnlinkedWebhookEventReason =
  | 'billing_account_metadata_missing'
  | 'billing_account_not_found'
  | 'price_not_found'
  | 'billing_account_unavailable'
  | 'provider_reference_replaced'
  | 'subscription_import_pending';

/**
 * `unlinked` waits for its provider reference to be linked to a subscription;
 * `replaying` is claimed by a replay run; `replayed` was applied and `skipped`
 * was older than the subscription's current provider state.
 */
export type BillFnUnlinkedWebhookEventStatus = 'unlinked' | 'replaying' | 'replayed' | 'skipped';

/** A verified webhook event kept until its provider reference is linked to a subscription. */
export interface BillFnUnlinkedWebhookEvent {
  id: string;
  provider: BillingProviderName;
  providerEventId: string;
  /** The provider subscription id, or the provider charge id for a one-time payment. */
  providerReference: string;
  /** The charge of an event that also names its subscription, so linking either reference replays it. */
  providerSecondaryReference?: string | null;
  eventType: string;
  occurredAt?: string | null;
  reason: BillFnUnlinkedWebhookEventReason;
  /** The `billfn_billing_account_id` metadata value, when the provider record carried one. */
  metadataBillingAccountId?: string | null;
  status: BillFnUnlinkedWebhookEventStatus;
  /** The parsed provider event, replayed once the reference is linked. */
  event: Record<string, unknown>;
  replayClaimId?: string | null;
  replayClaimedAt?: string | null;
  replayedAt?: string | null;
  subscriptionId?: string | null;
  error?: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * A provider reference a subscription write dropped (for example the previous
 * charge after a renewal). While no subscription holds it, no event naming it
 * bootstraps another subscription. Rows are never deleted.
 */
export interface BillFnReplacedProviderReference {
  id: string;
  provider: BillingProviderName;
  providerReference: string;
  /** The subscription whose latest write dropped the reference. */
  subscriptionId: string;
  billingAccountId: string;
  replacedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface BillFnBillingEvent {
  id: string;
  billingAccountId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface BillFnRefund {
  id: string;
  billingAccountId: string;
  subscriptionId?: string;
  provider: BillingProviderName;
  providerChargeId?: string;
  providerRefundId?: string;
  /** The caller's idempotency key, unique within the billing account. */
  idempotencyKey?: string;
  /**
   * The provider reference the refund was sent against: `providerChargeId`, or the subscription's
   * `providerSubscriptionId` when the charge has none. A provider refund event is matched to the refund by it.
   */
  dispatchReference?: string;
  /** A token unique to the call that wrote the refund, so that call can tell the row it wrote from another call's. */
  reservationId?: string;
  mode: BillFnRefundMode;
  amount?: number;
  currency?: string;
  reason?: string;
  /**
   * `pending` until the provider confirms an outcome. A provider answer sets `requires_action` when the customer
   * needs to act. A conclusive answer or refund event can set `succeeded` or `failed`.
   */
  status: 'pending' | 'succeeded' | 'failed' | 'requires_action';
  operationStatus: BillFnRefundOperationStatus;
  clientAction?: BillFnClientAction;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface BillFnSubscriptionChangeRequest {
  id: string;
  billingAccountId: string;
  subscriptionId: string;
  provider: BillingProviderName;
  currentPriceId: string;
  targetPriceId: string;
  effectiveAt: BillFnChangeEffectiveAt;
  prorationBehavior: BillFnProrationBehavior;
  status: 'pending' | 'applied' | 'requires_action' | 'failed';
  operationStatus: BillFnOperationStatus;
  clientAction?: BillFnClientAction;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface BillFnReconciliationJob {
  id: string;
  kind: BillFnReconciliationJobKind;
  status: BillFnReconciliationJobStatus;
  provider?: BillingProviderName;
  billingAccountId?: string;
  subscriptionId?: string;
  providerEventId?: string;
  cursor?: string;
  attempts: number;
  error?: string;
  payload?: Record<string, unknown>;
  /**
   * Set on the webhook event job a history backfill records for an event whose refund settlement it deferred:
   * `queued` once it is on the queue, `unqueued` while only a backfill without a queue runs it, or once its queue
   * message reached the delivery cap without the job being marked (a backfill with a queue moves it onto the queue). `exhausted` (on any webhook event or replay job, set only by the service) once its retry
   * budget is spent: its
   * settlement deferred at or after its event's deadline (the earlier of the provider's event time and its receipt's
   * time, or else its first deferral, `firstDeferredAt`, plus the clock skew, the answer window and one retry), or held
   * receipts refusing it too often (`receiptConflicts`), never a run count. A job marked `exhausted` is never claimed
   * to run again, by any caller. `stopped` (on any webhook event or replay job, set only by the service) once its
   * queue message was dead-lettered after another failure: no backfill, queue message or worker `run` runs it again,
   * and `runReconciliationJob` still can.
   */
  deferredHistoryRetry?: 'queued' | 'unqueued' | 'exhausted' | 'stopped';
  /** Queue handoff or stale-redispatch reservation time, independent of the run lease. */
  historyRetryDispatchAt?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface BillFnReconciliationCursor {
  id: string;
  provider: BillingProviderName;
  cursorKey: string;
  cursor?: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export interface BillFnClientAction {
  type: 'redirect' | 'apple-purchase' | 'manage-subscription';
  url?: string;
  productId?: string;
  metadata?: Record<string, unknown>;
}

export interface BillFnProviderCapabilities {
  createCheckout: boolean;
  /** Opts into BillFn-managed catalog trials and supports applying or disabling them. */
  checkoutTrialOverride?: boolean;
  /** Accepted checkout lifetimes, in milliseconds, counted from when the provider creates the session. */
  checkoutExpiry?: { minMs: number; maxMs: number; stepMs: number };
  /** A declined payment leaves its checkout link usable for another attempt. */
  checkoutRetriesPayment?: boolean;
  verifyCheckout: boolean;
  checkoutBindingProofPayment?: boolean;
  cancelSubscription: boolean;
  syncSubscription: boolean;
  /** The adapter can read an existing provider binding without a catalog price. */
  syncLinkedSubscription?: boolean;
  restorePurchases: boolean;
  webhookIngestion: boolean;
  changeSubscription?: boolean;
  resumeSubscription?: boolean;
  refundCharge?: boolean;
  /**
   * The adapter stores `BillFnRefundChargeInput.refundId` with the provider's refund and returns it in every event of
   * that refund (`BillFnParsedRefundSettlement.billfnRefundId`), as Dodo refund metadata does. An event of this provider
   * without it is then never settled onto a refund whose dispatch sent it: only its provider refund id names one.
   */
  refundMarker?: boolean;
  notificationHistory?: boolean;
  importSubscription?: boolean;
}

export interface BillFnProviderCheckoutResult {
  status: CheckoutSessionStatus;
  providerCheckoutId?: string;
  providerSubscriptionId?: string;
  providerChargeId?: string;
  checkoutUrl?: string;
  clientAction?: BillFnClientAction;
  raw?: Record<string, unknown>;
}

export interface BillFnVerifiedBillingState {
  subscriptionStatus: SubscriptionStatus;
  checkoutStatus: CheckoutSessionStatus;
  providerSubscriptionId?: string;
  providerChargeId?: string;
  /**
   * Set `true` only for a succeeded payment above zero that belongs to this customer and this purchase. It is the only
   * proof BillFn dates a purchase from (`purchasedAt`): no status counts as one, `active` included.
   *
   * For a subscription, `true` must prove its first positive payment. Also say openly when nothing is paid yet,
   * because BillFn dates one that it first stored unpaid only from a payment that follows such a state:
   * - `false`: no payment of this subscription is confirmed so far. A charge the state names may still go through, and
   *   then only that charge gives the time.
   * - `'nothing_charged'`: as `false`, and the charge the state names has ended without taking money (a payment of zero,
   *   such as a trial's, or a failed one). The next charge gives the time.
   *
   * Leave it out when the provider record does not tell. A provider package that never sets it leaves its purchases
   * without a paid time.
   */
  paymentConfirmed?: boolean | 'nothing_charged';
  /** The provider checkout named by subscription payment evidence, when the adapter cannot match it to the local checkout. */
  paymentProviderCheckoutId?: string;
  /** An attempted charge the provider verified took nothing and was replaced in the same checkout by the named charge, paid or not yet. */
  replacedUnpaidChargeId?: string;
  /** A verified one-time checkout for this purchase completed, including a checkout with no amount due. */
  accessTermConfirmed?: boolean;
  /** When the adapter knows the confirmed payment was made, independently of when its state was observed. */
  paymentOccurredAt?: string;
  /** The effective time a full refund or lost dispute revoked this charge, if known. */
  accessRevokedAt?: string;
  /**
   * The billing account the confirmed payment names, when `raw` is another record (a refund's). A payment that names
   * another account than the purchase's proves nothing.
   */
  billfnBillingAccountId?: string;
  /**
   * The catalog price or provider product id the provider record names, set
   * by an adapter whose record carries it in a form BillFn cannot read from
   * `raw` (Apple's signed transaction). BillFn reads it before `raw`. A
   * subscription import reads it, like the record's product, as a provider
   * product id only.
   */
  providerProductId?: string;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  autoRenew?: boolean;
  raw?: Record<string, unknown>;
}

export interface BillFnProviderOperationResult {
  operationStatus: BillFnOperationStatus;
  billingState?: BillFnVerifiedBillingState | null;
  clientAction?: BillFnClientAction;
  providerRefundId?: string;
  raw?: Record<string, unknown>;
}

export interface BillFnProviderRefundResult extends Omit<BillFnProviderOperationResult, 'operationStatus'> {
  /**
   * `unknown` when the provider accepted the refund but has yet to confirm its outcome. Return it only
   * when `BillFnRefundChargeInput.acceptsPendingResult` is set.
   */
  operationStatus: BillFnRefundOperationStatus;
}

/**
 * How far a failed refund dispatch got, set by a provider adapter as `details.refundDispatch` on the error its
 * `refundCharge` throws: `not_sent` (it failed before the refund request left), `refused` (the provider answered
 * that it did not create the refund) or `unknown` (the request may have reached the provider). Without it, BillFn
 * treats a `BILLFN_PROVIDER_ERROR` or a non-BillFn error as `unknown` and any other BillFn error as `not_sent`. The
 * error may also carry the provider refund id the provider named while refusing it (`details.providerRefundId`),
 * which BillFn keeps on the refund. A `refused` error whose provider still created the refund, which then failed,
 * sets `details.providerRefundCreated: true`, so that refund's own later event can settle it; without that, BillFn
 * takes a refused refund as never created at the provider.
 */
export type BillFnRefundDispatchPhase = 'not_sent' | 'refused' | 'unknown';

/** A provider refund's settlement carried by a verified refund event. */
export interface BillFnParsedRefundSettlement {
  /** The provider's refund id, when the event names it. */
  providerRefundId?: string;
  outcome: 'succeeded' | 'failed';
  /** The refunded amount in minor units, when the event reports it. */
  amount?: number;
  /** Whether the provider reports the refund as partial (`true`) or of the whole charge (`false`). */
  partial?: boolean;
  /**
   * When the provider issued the event, on the provider's clock: it orders the refund's settlements (an event without
   * it is undated, and a failed one never replaces a succeeded one), and an event naming a refund id BillFn does not know settles a refund only with it,
   * and only one admitted no later than this time (allowing 60 seconds of clock skew). Such an event without
   * `billfnRefundId` settles a full refund only when no other refund of its charge may have reached the provider and it
   * reports the whole charge; otherwise it is ambiguous and the full refund waits for its own marked event. Such an
   * event never settles a refund whose dispatch sent BillFn's refund id to an adapter that returns it
   * (`BillFnProviderCapabilities.refundMarker`): that refund's own events name it.
   */
  occurredAt?: string;
  /**
   * `'transaction'` when the event reports the whole provider transaction refunded (an Apple REFUND whose signed data
   * proves full coverage: its subtype, seat, `revocationType`, `revocationPercentage` and Advanced Commerce refund
   * fields, when present, each have the one well-formed value that does; anything else fails closed): it settles every
   * full refund of that transaction awaiting its outcome. An event without it and without a refund id settles nothing.
   */
  scope?: 'transaction';
  /**
   * The BillFn refund the provider's refund carries in its signed record (`BillFnRefundChargeInput.refundId`, stored
   * by an adapter that can, such as in Dodo refund metadata): BillFn settles that refund, and only when it is a refund
   * of the event's provider, charge and (with `billfnBillingAccountId`) billing account that holds no other provider
   * refund id. A refund the event does not fit is not settled, and no other refund is settled in its place.
   */
  billfnRefundId?: string;
  /** The billing account the provider's refund record carries with `billfnRefundId`. */
  billfnBillingAccountId?: string;
}

export interface BillFnParsedWebhookEvent {
  providerEventId: string;
  type: string;
  signatureVerified: boolean;
  occurredAt?: string;
  planKey?: string;
  priceId?: string;
  providerSubscriptionId?: string;
  providerChargeId?: string;
  checkoutReferenceId?: string;
  /**
   * Where `checkoutReferenceId` came from: `provider` for the provider's own checkout id in its record, `metadata`
   * for a value copied from metadata the payer can set. Only a `provider` reference that equals a session's
   * provider checkout id links without a check; any other link needs the event to pay for the session's product.
   */
  checkoutReferenceSource?: 'provider' | 'metadata';
  billingState?: BillFnVerifiedBillingState;
  /** The provider could not verify payment evidence yet. Retry the delivery before recording it. */
  retryPaymentEvidence?: true;
  /**
   * Set on a refund event: BillFn settles the refund with its provider refund id or, when none has it, the charge's
   * single unsettled refund without a provider refund id that may have reached the provider, when it agrees with the
   * event. An event with `scope: 'transaction'` settles every full refund of that transaction awaiting its outcome.
   */
  refund?: BillFnParsedRefundSettlement;
  raw: Record<string, unknown>;
}

export interface BillFnNotificationHistoryPage {
  events: BillFnParsedWebhookEvent[];
  nextCursor?: string;
}

export interface BillFnCreateCheckoutInput {
  checkoutSessionId: string;
  billingAccount: BillFnBillingAccount;
  plan: BillFnPlanDefinition;
  price: BillFnPriceDefinition;
  /** Trial decision for adapters that opt into BillFn-managed catalog trials. */
  applyTrial?: boolean;
  /** Supplied when the host has enabled single-open checkout and this adapter supports expiry. */
  expiry?: { ttlMs: number };
  metadata?: Record<string, unknown>;
  customer?: {
    email?: string;
    name?: string;
    billing?: Record<string, unknown>;
  };
  returnUrl?: string;
  successUrl?: string;
  cancelUrl?: string;
}

export interface BillFnVerifyCheckoutInput {
  checkoutSession: BillFnCheckoutSession;
  billingAccount: BillFnBillingAccount;
  plan: BillFnPlanDefinition;
  price: BillFnPriceDefinition;
  payload?: Record<string, unknown>;
}

/** A verified purchase to match against the reference and product BillFn recorded at checkout creation. */
export type BillFnVerifyCheckoutBindingInput = {
  providerProductId: string;
  kind: BillingPriceKind;
  providerSubscriptionId?: string;
  providerChargeId?: string;
  includeProofPayment?: boolean;
} & (
  | { providerCheckoutId: string; recordedProviderSubscriptionId?: never }
  | { providerCheckoutId?: never; recordedProviderSubscriptionId: string }
);

/**
 * The signed notice that triggered a read, when it takes access away (a refund or revocation) and names a charge. A
 * provider whose reads can lag behind its signed notices may refuse a read older than the recorded state with a
 * retryable provider error, so the delivery or job is retried once the provider catches up.
 */
export interface BillFnRevocationNotice {
  /** The charge the notice names. */
  providerChargeId: string;
  /** The charges the subscription replaced (recorded or pending), which a read triggered by the notice must not restore. */
  replacedChargeIds: readonly string[];
  /** A partial refund: the charge it names keeps access, so a read showing that charge active is not stale for that reason. */
  partial?: boolean;
}

export interface BillFnSyncSubscriptionInput {
  subscription: BillFnSubscription;
  plan: BillFnPlanDefinition;
  price: BillFnPriceDefinition;
  /** Set when a signed revocation notice triggered the read. */
  revocationNotice?: BillFnRevocationNotice;
}

/** A read of an existing provider binding whose catalog price was retired. */
export interface BillFnLinkedSubscriptionInput {
  subscription: BillFnSubscription;
  priceKind?: BillingPriceKind;
  plan?: undefined;
  price?: undefined;
  /** Set when a signed revocation notice triggered the read. */
  revocationNotice?: BillFnRevocationNotice;
}

export interface BillFnCancelSubscriptionInput {
  subscription: BillFnSubscription;
  reason?: string;
}

export interface BillFnChangeSubscriptionInput {
  subscription: BillFnSubscription;
  currentPlan: BillFnPlanDefinition;
  currentPrice: BillFnPriceDefinition;
  targetPlan: BillFnPlanDefinition;
  targetPrice: BillFnPriceDefinition;
  effectiveAt: BillFnChangeEffectiveAt;
  prorationBehavior: BillFnProrationBehavior;
  reason?: string;
}

export interface BillFnResumeSubscriptionInput {
  subscription: BillFnSubscription;
}

export interface BillFnRefundChargeInput {
  subscription?: BillFnSubscription;
  billingAccount: BillFnBillingAccount;
  providerChargeId?: string;
  mode: BillFnRefundMode;
  amount?: number;
  /**
   * The currency `amount` is in and the refund is recorded in: that of the price the charge paid, or of the
   * subscription's present price when BillFn does not know the paid one or it has left the catalog. A provider
   * refunds a partial amount only when it is the currency the charge was paid in.
   */
  currency?: string;
  reason?: string;
  /**
   * Records the charge's total, in minor units of `currency`, once the adapter has read it from the provider. Await
   * it before sending the refund, and treat its error as a failure before sending: BillFn refuses a full refund once
   * the charge's partial refunds add up to the total, so it must be stored even if the refund's answer is lost.
   */
  recordChargeTotal?: (amount: number) => Promise<void>;
  /**
   * This caller can record an accepted refund as pending. Older core versions interpret an `unknown` adapter
   * result as requiring customer action and release its charge hold, so adapters must not return it to them.
   */
  acceptsPendingResult?: true;
  /**
   * The BillFn refund this dispatch sends. An adapter that can store it with the provider's refund returns it in that
   * refund's events (`BillFnParsedRefundSettlement.billfnRefundId`), so an event names its refund even when the
   * dispatch answer that would have named it was lost.
   */
  refundId?: string;
}

/** The provider refund `BillFnProviderAdapter.getRefund` reads. */
export interface BillFnGetRefundInput {
  providerRefundId: string;
  /** The charge BillFn sent the refund against: an adapter rejects a refund the provider reports for another charge. */
  providerChargeId?: string;
}

/** A provider refund as the provider reports it now. */
export interface BillFnProviderRefundState {
  providerRefundId: string;
  /** `succeeded` or `failed` once the provider settled it; `pending` for every other state. */
  status: 'succeeded' | 'pending' | 'failed';
  raw?: Record<string, unknown>;
}

export interface BillFnRestorePurchasesInput {
  billingAccount: BillFnBillingAccount;
  plan: BillFnPlanDefinition;
  price: BillFnPriceDefinition;
  purchaseReference: string;
  payload?: Record<string, unknown>;
}

/**
 * Reads an existing provider subscription an operator is importing. The
 * adapter checks only that the record is the referenced subscription, not the
 * BillFn ownership metadata (`billfn_*`, `appAccountToken`) a subscription
 * created outside BillFn lacks; BillFn checks its product against `plan`.
 */
export interface BillFnImportSubscriptionInput {
  /** The provider subscription id (Dodo) or original transaction id (Apple). */
  providerReference: string;
  billingAccount: BillFnBillingAccount;
  plan: BillFnPlanDefinition;
}

export interface BillFnParseWebhookInput {
  headers: Headers;
  rawBody: string;
  /**
   * Whether BillFn already processed this delivery. Ask only after the signature is verified: a processed delivery
   * needs no further reads from the provider, because BillFn acknowledges it without using its state.
   */
  isProcessed?(providerEventId: string): Promise<boolean>;
}

/** Checks a webhook signature without parsing the event or calling the provider. */
export type BillFnWebhookVerifier = (input: BillFnParseWebhookInput) => boolean | Promise<boolean>;

export interface BillFnFetchNotificationHistoryInput {
  cursor?: string;
  limit?: number;
}

export interface BillFnProviderAdapter {
  readonly provider: BillingProviderName;
  readonly capabilities: BillFnProviderCapabilities;
  createCheckout?(input: BillFnCreateCheckoutInput): Promise<BillFnProviderCheckoutResult>;
  verifyCheckout?(input: BillFnVerifyCheckoutInput): Promise<BillFnVerifiedBillingState>;
  /**
   * Confirms ownership through provider records for a server-recorded checkout. Does not determine access.
   * An object names the exact proof payment. With bare `true`, core checks only the known references.
   */
  verifyCheckoutBinding?(input: BillFnVerifyCheckoutBindingInput): Promise<boolean | { providerChargeId: string }>;
  fetchSubscription?(input: BillFnSyncSubscriptionInput): Promise<BillFnVerifiedBillingState | null>;
  /** Reads a stored binding without a catalog price; used only when `capabilities.syncLinkedSubscription` is set. */
  fetchLinkedSubscription?(input: BillFnLinkedSubscriptionInput): Promise<BillFnVerifiedBillingState | null>;
  cancelSubscription?(input: BillFnCancelSubscriptionInput): Promise<BillFnProviderOperationResult | null>;
  changeSubscription?(input: BillFnChangeSubscriptionInput): Promise<BillFnProviderOperationResult>;
  resumeSubscription?(input: BillFnResumeSubscriptionInput): Promise<BillFnProviderOperationResult>;
  /**
   * Refunds a charge. An error it throws may say how far the refund got as `details.refundDispatch`
   * (`BillFnRefundDispatchPhase`); BillFn marks the refund failed only when the request was not sent or was refused,
   * and otherwise keeps it pending for the provider's refund event.
   */
  refundCharge?(input: BillFnRefundChargeInput): Promise<BillFnProviderRefundResult>;
  /**
   * Reads one refund's current status from the provider. BillFn reads it only before refusing a full refund because
   * of a refund an earlier release stored as `succeeded` or `pending` without following the provider's settlement:
   * the refusal stands unless the provider reports that refund `failed`. It throws when the refund cannot be read.
   */
  getRefund?(input: BillFnGetRefundInput): Promise<BillFnProviderRefundState>;
  restorePurchases?(input: BillFnRestorePurchasesInput): Promise<BillFnVerifiedBillingState[]>;
  /** Returns null when the provider has no such subscription. */
  importSubscription?(input: BillFnImportSubscriptionInput): Promise<BillFnVerifiedBillingState | null>;
  parseWebhook?(input: BillFnParseWebhookInput): Promise<BillFnParsedWebhookEvent[]>;
  fetchNotificationHistory?(input: BillFnFetchNotificationHistoryInput): Promise<BillFnNotificationHistoryPage>;
}

export interface BillFnWebhookQueuedJob {
  type: 'webhook-event';
  jobId?: string;
  provider: BillingProviderName;
  providerEventId: string;
}

export interface BillFnSubscriptionSyncQueuedJob {
  type: 'subscription-sync';
  jobId?: string;
  provider: BillingProviderName;
  subscriptionId: string;
}

export interface BillFnAccountScanQueuedJob {
  type: 'account-scan';
  jobId?: string;
  provider?: BillingProviderName;
  billingAccountId: string;
}

export interface BillFnNotificationHistoryQueuedJob {
  type: 'notification-history-backfill';
  jobId?: string;
  provider: BillingProviderName;
  cursor?: string;
}

export interface BillFnWebhookReplayQueuedJob {
  type: 'webhook-replay';
  jobId?: string;
  provider: BillingProviderName;
  providerEventId: string;
}

/** Records `grant.expiring` (and `entitlement.changed` for grants that expired), then dispatches due lifecycle events. */
export interface BillFnLifecycleEventsQueuedJob {
  type: 'lifecycle-events';
  jobId?: string;
}

export type BillFnQueuedJob =
  | BillFnWebhookQueuedJob
  | BillFnSubscriptionSyncQueuedJob
  | BillFnAccountScanQueuedJob
  | BillFnNotificationHistoryQueuedJob
  | BillFnWebhookReplayQueuedJob
  | BillFnLifecycleEventsQueuedJob;

/**
 * The queue operations BillFn calls, declared structurally so the published
 * declarations do not import the optional `@superfunctions/queue` peer. A
 * `QueueAdapter<BillFnQueuedJob>` from `@superfunctions/queue` satisfies it.
 */
export interface BillFnQueueAdapter<TPayload = BillFnQueuedJob> {
  enqueue(queueName: string, payload: TPayload, options?: { delayMs?: number; dedupeKey?: string }): Promise<unknown>;
  claim(
    queueName: string,
    options: { leaseMs: number }
  ): Promise<{ id: string; payload: TPayload; attempt: number } | null>;
  ack(id: string, fence?: { attempt?: number }): Promise<void>;
  fail(
    id: string,
    options:
      | { retryAt: Date | number; reason?: string; attempt?: number }
      | { deadLetter: true; reason: string; attempt?: number }
  ): Promise<void>;
  extendLease(id: string, leaseMs: number, fence?: { attempt?: number }): Promise<void>;
}

export interface BillFnRegionConfig {
  /**
   * This deployment's region id. Checkout writes it to the provider record's
   * metadata as `billfn_region` (replacing any caller value), so the webhook
   * ingress can route the record's events here.
   */
  id: string;
  /**
   * The shared internal token the webhook ingress presents as
   * `authorization: Bearer <token>` to `GET <basePath>/ops/owner`. Without
   * one, that endpoint answers every call with 401.
   */
  internalToken?: string;
}

export interface BillFnConfig {
  db: Adapter;
  catalog: BillFnCatalog;
  namespace?: string;
  basePath?: string;
  providers?: Partial<Record<BillingProviderName, BillFnProviderAdapter>>;
  billingAccountResolver?: BillingAccountResolver;
  metrics?: MetricsEmitter;
  queue?: BillFnQueueAdapter<BillFnQueuedJob>;
  auth?: {
    /**
     * Resolves the billing subject of a router request from the host's own
     * session or token check. When it is set, a `subject` in the request body
     * or query string is ignored. A `null` result (or one with no subject
     * field) answers 400; throw `BILLFN_UNAUTHENTICATED` to answer 401.
     */
    resolveSubject?: (request: Request) => Promise<BillableSubject | null> | BillableSubject | null;
    /** Resolves a checkout's billing contact for the resolved subject using host data. */
    resolveCustomer?: (subject: BillableSubject, request: Request) =>
      | BillFnCheckoutContact
      | undefined
      | Promise<BillFnCheckoutContact | undefined>;
    /**
     * Lets the router take the subject from the request body or query string
     * when no `resolveSubject` is configured. Any caller can then act for any
     * account, so set it only when every caller that can reach the router is
     * trusted (a server-to-server deployment behind its own authentication).
     * Without it and without `resolveSubject`, subject routes answer 401.
     */
    allowClientSubject?: boolean;
  };
  /**
   * Router refunds (`POST <basePath>/subscriptions/refund`). The route is off
   * until `authorize` approves the request: refunds move money, so a host
   * decides who may ask for one (an operator check, or a self-service policy
   * such as one refund per charge within a window). In-process
   * `refundCharge` calls and the admin package do not use this hook.
   */
  refunds?: {
    authorize?: (input: BillFnRefundAuthorizationInput) => Promise<boolean> | boolean;
  };
  operations?: {
    authorize?: (request: Request) => Promise<boolean> | boolean;
  };
  /**
   * The region this deployment serves when BillFn runs in several regions
   * behind one webhook ingress per provider (`createWebhookIngress`).
   */
  region?: BillFnRegionConfig;
  checkout?: {
    /**
     * Allow one open Dodo checkout per billing account across all prices for this duration, in milliseconds. Apple
     * takes no part, and any other configured provider is refused at start-up.
     */
    singleOpenCheckout?: { ttlMs: number };
    /** Exact origins permitted for HTTP checkout return URLs, including the port when nondefault. */
    allowedReturnOrigins?: string[];
    /** Permits any valid checkout return origin when `allowedReturnOrigins` is omitted. */
    allowAnyReturnUrl?: boolean;
    /** Uses a supplied HTTP checkout customer in place of the host's contact. Only for trusted callers. */
    allowClientCustomer?: boolean;
    /**
     * Decides whether a price with an `eligibility` tag may be sold to the
     * billing account. Checkout and `changeSubscription` (including the admin
     * operator path) call it only for a tagged target price and treat any
     * result other than `true` as ineligible; without the hook, tagged prices
     * are never sold. It runs once per request, so a hook that limits a price
     * to one purchase should also count the account's pending checkouts.
     */
    isPriceEligible?: (input: BillFnPriceEligibilityInput) => Promise<boolean> | boolean;
  };
  subscriptions?: {
    /** Lets callers of POST <basePath>/subscriptions/change set prorationBehavior. Defaults to false. */
    allowCustomerProration?: boolean;
  };
  /**
   * Receives BillFn's lifecycle events. With a handler, every lifecycle event
   * is first stored in the `lifecycleEvents` outbox, then delivered at least
   * once: right after the call that recorded it (which waits for that
   * delivery at most 10 seconds), and otherwise by
   * `services.events.dispatch` or the `lifecycle-events` reconciliation job. A
   * handler that throws, or does not settle within 5 minutes, is retried with
   * backoff for 24 hours after the event was recorded; then the event is
   * `failed`, as is one whose delivery never completed by then (its dispatcher
   * stopped mid-delivery). Deduplicate by `event.id`.
   * Without a handler no event is recorded, so set it in every process that
   * writes billing state.
   */
  onEvent?: BillFnLifecycleEventHandler;
  now?: () => Date;
  generateId?: (prefix: string) => string;
}

export type BillFnLifecycleEventType =
  | 'entitlement.changed'
  | 'checkout.completed'
  | 'subscription.renewed'
  | 'subscription.canceled'
  | 'grant.started'
  | 'grant.expiring';

/** What changed an account's entitlements. */
export type BillFnEntitlementChangeCause = 'subscription' | 'projection' | 'grant.started' | 'grant.revoked' | 'grant.expired';

export interface BillFnLifecycleEventDataMap {
  /**
   * A paid projection changed effective entitlements, or a grant started or ended.
   * Read `getEntitlements` for the account's current effective entitlements.
   */
  'entitlement.changed': {
    cause: BillFnEntitlementChangeCause;
    planKey: string;
    status: EntitlementStatus;
    subscriptionId?: string;
    grantId?: string;
    /** The projected features and limits for cause `subscription` or `projection`. */
    features?: Record<string, boolean>;
    limits?: Record<string, number>;
    previousPlanKey?: string | null;
    previousStatus?: EntitlementStatus | null;
  };
  /** A checkout session succeeded; recorded once per checkout session. */
  'checkout.completed': {
    checkoutSessionId: string;
    subscriptionId: string;
    provider: BillingProviderName;
    planKey: string;
    priceId: string;
  };
  /** An active subscription's billing period moved later; recorded once per period end. */
  'subscription.renewed': {
    subscriptionId: string;
    provider: BillingProviderName;
    planKey: string;
    priceId: string;
    currentPeriodStart: string | null;
    currentPeriodEnd: string;
    previousPeriodEnd: string;
  };
  /**
   * A renewing subscription stopped renewing: it was canceled now (`status`
   * `canceled`) or will end at `currentPeriodEnd` (auto-renew turned off).
   */
  'subscription.canceled': {
    subscriptionId: string;
    provider: BillingProviderName;
    planKey: string;
    priceId: string;
    status: SubscriptionStatus;
    autoRenew: boolean;
    currentPeriodEnd: string | null;
  };
  'grant.started': {
    grantId: string;
    kind: BillFnEntitlementGrantKind;
    planKey: string;
    startsAt: string;
    expiresAt: string;
  };
  /** A grant that is not revoked expires within 3 days. */
  'grant.expiring': {
    grantId: string;
    kind: BillFnEntitlementGrantKind;
    planKey: string;
    expiresAt: string;
  };
}

/** A lifecycle event as the `onEvent` handler receives it. */
export type BillFnLifecycleEvent<T extends BillFnLifecycleEventType = BillFnLifecycleEventType> = {
  [K in T]: {
    /** Stable across every delivery of the event: deduplicate by it. */
    id: string;
    type: K;
    billingAccountId: string;
    occurredAt: string;
    data: BillFnLifecycleEventDataMap[K];
    /** The delivery attempt, from 1. */
    attempt: number;
  };
}[T];

export type BillFnLifecycleEventHandler = (event: BillFnLifecycleEvent) => Promise<void> | void;

/**
 * `staged`: recorded, without transactions, before the write that causes it;
 * it is delivered only once that write is confirmed (see `services.events.dispatch`).
 */
export type BillFnLifecycleEventStatus = 'staged' | 'pending' | 'delivered' | 'failed';

/** A row of the `lifecycleEvents` outbox. */
export interface BillFnLifecycleEventRecord {
  id: string;
  type: BillFnLifecycleEventType;
  billingAccountId: string;
  occurredAt: string;
  data: Record<string, unknown>;
  status: BillFnLifecycleEventStatus;
  /**
   * Delivery attempts started, including one an interrupted dispatcher never
   * finished; for a `staged` event, the checks of its row's marker so far.
   */
  attempts: number;
  /**
   * When the event is next due; while a dispatcher holds it, when that claim
   * lapses. A `staged` event is checked against its row's marker then.
   */
  nextAttemptAt: string;
  /** The claim of the dispatcher delivering a `pending` event; one still set once it lapsed marks a delivery that did not complete. */
  claimId?: string | null;
  lastError?: string | null;
  deliveredAt?: string | null;
  failedAt?: string | null;
  /**
   * When the event was recorded, or its latest stage or promotion to `pending`;
   * the 24-hour delivery window counts from it.
   */
  createdAt: string;
  updatedAt: string;
}

export interface BillFnDispatchEventsRequest {
  /** At most this many due events (default 100). */
  limit?: number;
}

export interface BillFnDispatchEventsResult {
  delivered: number;
  /** Handler failures scheduled for another attempt. */
  retrying: number;
  /** Handler failures past the 24-hour delivery window, now `failed`. */
  failed: number;
}

export interface BillFnListEventsRequest {
  status?: BillFnLifecycleEventStatus;
  billingAccountId?: string;
  /** At most this many events, newest first (default 100). */
  limit?: number;
}

/** What the host `checkout.isPriceEligible` hook receives for a tagged catalog price. */
export interface BillFnPriceEligibilityInput {
  billingAccountId: string;
  planKey: string;
  /** The catalog price, including its `eligibility` tag. */
  price: BillFnPriceDefinition;
}

/** Checkout metadata: at most 20 entries; keys up to 40 characters; string (up to 500 characters), finite number or boolean values. */
export type BillFnCheckoutMetadata = Record<string, string | number | boolean>;

export interface BillFnCheckoutContact {
  email?: string;
  name?: string;
}

export interface BillFnCheckoutCreateRequest {
  subject?: BillableSubject;
  planKey: string;
  provider: BillingProviderName;
  interval?: BillingInterval;
  /**
   * A catalog price of the plan for the chosen provider (and interval, when
   * given). Without it, checkout uses the plan's first untagged price for the
   * provider and interval.
   */
  priceId?: string;
  metadata?: BillFnCheckoutMetadata;
  customer?: {
    email?: string;
    name?: string;
    billing?: Record<string, unknown>;
  };
  returnUrl?: string;
  successUrl?: string;
  cancelUrl?: string;
}

export interface BillFnCheckoutVerifyRequest {
  subject?: BillableSubject;
  checkoutSessionId: string;
  payload?: Record<string, unknown>;
}

export type BillFnVerifyCheckoutRequest = BillFnCheckoutVerifyRequest;

export interface BillFnCancelSubscriptionRequest {
  subject?: BillableSubject;
  subscriptionId?: string;
  reason?: string;
}

export interface BillFnChangeSubscriptionRequest {
  subject?: BillableSubject;
  subscriptionId?: string;
  targetPriceId: string;
  effectiveAt?: BillFnChangeEffectiveAt;
  prorationBehavior?: BillFnProrationBehavior;
  reason?: string;
}

export interface BillFnResumeSubscriptionRequest {
  subject?: BillableSubject;
  subscriptionId?: string;
}

export interface BillFnRefundChargeRequest {
  subject?: BillableSubject;
  subscriptionId?: string;
  providerChargeId?: string;
  mode?: BillFnRefundMode;
  amount?: number;
  reason?: string;
  /**
   * 1 to 200 printable ASCII characters, scoped to the billing account. A call with a key that already has a refund
   * returns that refund without calling the provider when the charge, mode and amount match (a target the call
   * leaves out matches), and fails with `409 BILLFN_CONFLICT` when they differ.
   */
  idempotencyKey?: string;
}

/**
 * What `refunds.authorize` sees for a router refund request: the target the
 * refund will act on, resolved before the hook runs (the subscription and
 * charge the request named, or the account's active subscription and its
 * latest charge), so an approval cannot apply to another charge.
 * `purchasedAt` is present only for a one-time purchase, when known.
 */
export interface BillFnRefundAuthorizationInput extends Partial<Pick<BillFnAccountSubscription,
  'planKey' | 'priceId' | 'priceKind' | 'interval' | 'purchasedAt'
>> {
  request: Request;
  /** The subject the router resolved for the request. */
  subject: BillableSubject;
  billingAccountId: string;
  subscriptionId: string;
  /**
   * The provider's subscription reference. A provider refunds by it when the
   * subscription has no charge id (Apple revokes the original transaction).
   */
  providerSubscriptionId?: string;
  providerChargeId?: string;
  mode: BillFnRefundMode;
  /** For a partial refund: the amount in minor units of `currency`. */
  amount?: number;
  /**
   * The currency BillFn records the refund in: that of the price the charge paid, or of the subscription's present
   * price when BillFn does not know the paid one or it has left the catalog.
   */
  currency: string;
  reason?: string;
  /**
   * The request's idempotency key, on the call that dispatches the refund and on every call that answers a stored
   * refund. Such a call is authorized with the stored refund's target before BillFn returns it.
   */
  idempotencyKey?: string;
}

export interface BillFnRestorePurchasesRequest {
  subject?: BillableSubject;
  planKey: string;
  provider: BillingProviderName;
  priceId?: string;
  purchaseReference: string;
  payload?: Record<string, unknown>;
}

/** The operator or service that granted or revoked entitlements; recorded on the grant and its billing event. */
export interface BillFnOperator {
  id: string;
  type?: string;
  /** The operator request, for audit correlation. */
  requestId?: string;
}

/** Who imported a subscription; recorded on the import's billing event. */
export interface BillFnImportOperator {
  id: string;
  type?: string;
  /**
   * The operator request that ran the import, for audit correlation. It also
   * identifies the run: calling import again with the same request records no
   * new `billfn.subscription.imported` event for a state it already recorded.
   */
  requestId?: string;
}

/**
 * The subscription an import binds: the provider subscription id, or for Apple
 * the original transaction id (both may be given when they are equal).
 */
export type BillFnImportSubscriptionReference =
  | { provider: 'apple'; providerSubscriptionId: string; originalTransactionId?: string }
  | { provider: Exclude<BillingProviderName, 'apple'>; providerSubscriptionId: string; originalTransactionId?: never }
  | {
      provider: 'apple';
      providerSubscriptionId?: string;
      /** Apple only: the subscription's original transaction id. */
      originalTransactionId: string;
    };

/** Binds an existing provider subscription to a billing account. */
export type BillFnImportSubscriptionRequest = BillFnImportSubscriptionRequestFields & BillFnImportSubscriptionReference;

export interface BillFnImportSubscriptionRequestFields {
  provider: BillingProviderName;
  billingAccountId: string;
  /**
   * When set, the billing account is created for this subject if it does not
   * exist yet; the subject must resolve to `billingAccountId`. Without it the
   * billing account must already exist.
   */
  subject?: BillableSubject;
  planKey: string;
  operator: BillFnImportOperator;
  reason?: string;
}

export interface BillFnCreateGrantRequest {
  billingAccountId: string;
  /**
   * When set, the billing account is created for this subject if it does not
   * exist yet; the subject must resolve to `billingAccountId`. Without it the
   * billing account must already exist.
   */
  subject?: BillableSubject;
  planKey: string;
  kind: BillFnEntitlementGrantKind;
  /** An ISO 8601 time after now. */
  expiresAt: string;
  operator?: BillFnOperator;
  reason?: string;
}

export interface BillFnRevokeGrantRequest {
  /** The billing account the grant belongs to; a grant of another account is not found. */
  billingAccountId: string;
  grantId: string;
  operator?: BillFnOperator;
  reason?: string;
}

export interface BillFnSyncSubscriptionRequest {
  subject?: BillableSubject;
  subscriptionId?: string;
}

export interface BillFnWebhookRequest {
  provider: BillingProviderName;
  rawBody: string;
  headers: Headers;
}

export interface BillFnEnqueueReconciliationJobRequest {
  kind: BillFnReconciliationJobKind;
  provider?: BillingProviderName;
  billingAccountId?: string;
  subscriptionId?: string;
  providerEventId?: string;
  cursor?: string;
  payload?: Record<string, unknown>;
}

export interface BillFnRunReconciliationJobRequest {
  jobId: string;
}

export interface BillFnGetReconciliationJobRequest {
  jobId: string;
}

export interface BillFnStatus {
  ok: true;
  version: number;
  namespace: string;
  providers: BillingProviderName[];
  capabilities: string[];
}

export interface BillFnSubscriptionOperationResponseData {
  subscription: BillFnSubscription;
  entitlements: BillFnEntitlementSnapshot;
  operationStatus: BillFnOperationStatus;
  clientAction?: BillFnClientAction;
}

export interface BillFnRefundChargeResponseData {
  refund: BillFnRefund;
  subscription: BillFnSubscription | null;
  entitlements: BillFnEntitlementSnapshot | null;
  operationStatus: BillFnRefundOperationStatus;
  clientAction?: BillFnClientAction;
}

export interface BillFnReconciliationJobResponseData {
  job: BillFnReconciliationJob;
}

export interface BillFnCreateCheckoutResponseData {
  checkoutSession: BillFnCheckoutSession;
  billingAccount: BillFnBillingAccount;
  plan: Pick<BillFnPlanDefinition, 'planKey' | 'productKey' | 'displayName'>;
  /** Whether BillFn applied the catalog trial to this checkout. */
  trialApplied: boolean;
}

export interface BillFnVerifyCheckoutResponseData {
  checkoutSession: BillFnCheckoutSession;
  subscription: BillFnSubscription;
  entitlements: BillFnEntitlementSnapshot;
}

export interface BillFnCancelSubscriptionResponseData extends BillFnSubscriptionOperationResponseData {}

export interface BillFnChangeSubscriptionResponseData extends BillFnSubscriptionOperationResponseData {
  changeRequest: BillFnSubscriptionChangeRequest;
}

export interface BillFnResumeSubscriptionResponseData extends BillFnSubscriptionOperationResponseData {}

export interface BillFnSyncSubscriptionResponseData {
  subscription: BillFnSubscription;
  entitlements: BillFnEntitlementSnapshot;
}

export interface BillFnImportSubscriptionResponseData {
  subscription: BillFnSubscription;
  entitlements: BillFnEntitlementSnapshot;
  /**
   * The `billfn.subscription.imported` billing event for the subscription state
   * this import returns, after its replay. A rerun of the same request
   * (`operator.requestId`) that finds a state the request already recorded
   * returns the event an earlier call recorded for it.
   */
  billingEvent: BillFnBillingEvent;
}

export interface BillFnRestorePurchasesResponseData {
  subscription: BillFnSubscription;
  entitlements: BillFnEntitlementSnapshot;
}

export interface BillFnEntitlementsResponseData {
  billingAccount: BillFnBillingAccount;
  entitlements: BillFnEntitlementSnapshot | null;
  subscription: BillFnSubscription | null;
  /**
   * The account's entitlement grants, newest first, with their kind, expiry and
   * derived status. The operator and reasons stay on the operator grant
   * results and the billing events.
   */
  grants: BillFnEntitlementGrantSummary[];
}

export interface BillFnGrantResponseData {
  grant: BillFnEntitlementGrant;
  /** The account's entitlements after the write. */
  entitlements: BillFnEntitlementSnapshot | null;
}

export interface BillFnUsageResponseData {
  billingAccount: BillFnBillingAccount;
  usage: Array<{
    resource: string;
    current: number;
    limit: number;
  }>;
}

export interface BillFnWebhookResponseData {
  accepted: boolean;
  processed: number;
}

export type BillFnEnvelope<T> = Envelope<T>;

export type BillFnCreateCheckoutResponse = BillFnEnvelope<BillFnCreateCheckoutResponseData>;
export type BillFnVerifyCheckoutResponse = BillFnEnvelope<BillFnVerifyCheckoutResponseData>;
export type BillFnCancelSubscriptionResponse = BillFnEnvelope<BillFnCancelSubscriptionResponseData>;
export type BillFnChangeSubscriptionResponse = BillFnEnvelope<BillFnChangeSubscriptionResponseData>;
export type BillFnResumeSubscriptionResponse = BillFnEnvelope<BillFnResumeSubscriptionResponseData>;
export type BillFnRefundChargeResponse = BillFnEnvelope<BillFnRefundChargeResponseData>;
export type BillFnSyncSubscriptionResponse = BillFnEnvelope<BillFnSyncSubscriptionResponseData>;
export type BillFnRestorePurchasesResponse = BillFnEnvelope<BillFnRestorePurchasesResponseData>;
export type BillFnImportSubscriptionResponse = BillFnEnvelope<BillFnImportSubscriptionResponseData>;
export type BillFnEntitlementsResponse = BillFnEnvelope<BillFnEntitlementsResponseData>;
export type BillFnGrantResponse = BillFnEnvelope<BillFnGrantResponseData>;
export type BillFnUsageResponse = BillFnEnvelope<BillFnUsageResponseData>;
export type BillFnWebhookResponse = BillFnEnvelope<BillFnWebhookResponseData>;
export type BillFnReconciliationJobResponse = BillFnEnvelope<BillFnReconciliationJobResponseData>;

export interface BillFnInstance {
  router: Router;
  getSchema(): { version: number; schemas: TableSchema[] };
  getCatalog(): Promise<BillFnCatalog>;
  createCheckout(input: BillFnCheckoutCreateRequest): Promise<BillFnCreateCheckoutResponse>;
  verifyCheckout(input: BillFnCheckoutVerifyRequest): Promise<BillFnVerifyCheckoutResponse>;
  cancelSubscription(input: BillFnCancelSubscriptionRequest): Promise<BillFnCancelSubscriptionResponse>;
  changeSubscription(input: BillFnChangeSubscriptionRequest): Promise<BillFnChangeSubscriptionResponse>;
  resumeSubscription(input: BillFnResumeSubscriptionRequest): Promise<BillFnResumeSubscriptionResponse>;
  refundCharge(input: BillFnRefundChargeRequest): Promise<BillFnRefundChargeResponse>;
  syncSubscription(input: BillFnSyncSubscriptionRequest): Promise<BillFnSyncSubscriptionResponse>;
  restorePurchases(input: BillFnRestorePurchasesRequest): Promise<BillFnRestorePurchasesResponse>;
  /** Rebuilds the account's paid snapshot from stored subscriptions and returns it with the current grant overlay. */
  recomputeEntitlements(billingAccountId: string): Promise<BillFnEntitlementSnapshot | null>;
  getEntitlements(subject: BillableSubject): Promise<BillFnEntitlementsResponse>;
  getUsage(subject: BillableSubject, resource?: string): Promise<BillFnUsageResponse>;
  /**
   * Limit, use, holds and current period of one usage limit. Null when there is no
   * quota to use: no billing account, no active entitlement, or a plan without this
   * limit. Throws when the account, its entitlements or its usage cannot be read.
   * Never creates an account or starts a refill, but like every meter read it completes
   * an interrupted reservation, which can refill the meter.
   */
  getUsageQuota(input: Pick<BillFnRecordUsageInput, 'subject' | 'resource'>): Promise<BillFnUsageQuota | null>;
  /** Server-side usage accounting in non-negative whole units up to 2,147,483,647. */
  recordUsage(input: BillFnRecordUsageInput): Promise<void>;
  reserveUsage(input: BillFnReserveUsageInput): Promise<BillFnUsageReservationResult>;
  commitUsage(reservationId: string, input?: { amount?: number } & BillFnUsageReservationOwner): Promise<void>;
  releaseUsage(reservationId: string, input?: BillFnUsageReservationOwner): Promise<void>;
  handleWebhook(input: BillFnWebhookRequest): Promise<BillFnWebhookResponse>;
  enqueueReconciliationJob(input: BillFnEnqueueReconciliationJobRequest): Promise<BillFnReconciliationJobResponse>;
  getReconciliationJob(input: BillFnGetReconciliationJobRequest): Promise<BillFnReconciliationJobResponse>;
  runReconciliationJob(input: BillFnRunReconciliationJobRequest): Promise<BillFnReconciliationJobResponse>;
  /** Operator services; none of them is exposed as a public route. */
  services: {
    subscriptions: {
      /** Lists the subject's subscriptions and purchases in every state, most recently updated first. */
      list(input: { subject: BillableSubject }): Promise<BillFnAccountSubscription[]>;
      /**
       * Binds an existing provider subscription to a billing account, syncs its
       * state from the provider and replays its unlinked webhook events. Idempotent
       * per provider reference; a reference bound to another billing account fails
       * with `BILLFN_CONFLICT`. Every successful import records a `billfn.subscription.imported`
       * billing event with the operator before each write that leaves a subscription
       * usable (accepting a new binding, a re-import's change, or adding its import
       * marker), and before its replay. A state the replay writes is recorded after
       * the replay, when the call gets that far.
       */
      import(input: BillFnImportSubscriptionRequest): Promise<BillFnImportSubscriptionResponse>;
    };
    grants: {
      /**
       * Grants a plan's entitlements until `expiresAt`: `trialing` for a trial,
       * `active` for a comp. A billing account gets one trial ever (a second fails
       * with `BILLFN_CONFLICT`, reason `trial_already_granted`) and one active comp
       * at a time (`active_comp_exists`). Records a `billfn.grant.created` billing event.
       */
      create(input: BillFnCreateGrantRequest): Promise<BillFnGrantResponse>;
      /**
       * Revokes a comp (a trial cannot be revoked); revoking a revoked comp
       * returns it unchanged. Records a `billfn.grant.revoked` billing event.
       */
      revoke(input: BillFnRevokeGrantRequest): Promise<BillFnGrantResponse>;
    };
    events: {
      /**
       * Delivers the due lifecycle events to `onEvent`, oldest due first. A
       * dispatcher claims an event before calling the handler, so of two
       * racing dispatchers one delivers it. A claim lasts 5 minutes: an event
       * a dispatcher claimed and never finished, or whose handler still runs,
       * is due again after that. It first settles each `staged` event whose
       * write did not confirm it 5 minutes ago or more: one its row's
       * `lifecycleEventIds` names becomes `pending`; any other is checked
       * again later, since its write may still apply, and is deleted once 24
       * hours passed since its stage.
       */
      dispatch(input?: BillFnDispatchEventsRequest): Promise<BillFnDispatchEventsResult>;
      /** The outbox's events, newest first; `status: 'failed'` lists the events that ran out of retries. */
      list(input?: BillFnListEventsRequest): Promise<BillFnLifecycleEventRecord[]>;
    };
  };
  subscriptionProvider: {
    getActiveSubscription(subject: BillableSubject): Promise<BillFnSubscription | null>;
    getEntitlementSnapshot(subject: BillableSubject): Promise<BillFnEntitlementSnapshot | null>;
    isActive(subject: BillableSubject): Promise<boolean>;
    hasFeature(subject: BillableSubject, feature: string): Promise<boolean>;
  };
  quotaProvider: {
    checkQuota(input: {
      principalId?: string;
      tenantId?: string;
      requestedBytes: number;
      resource?: string;
    }): Promise<{
      allowed: boolean;
      current: number;
      limit: number;
      warning?: string;
      reason?: string;
    }>;
    recordUsage(input: {
      principalId?: string;
      tenantId?: string;
      bytes: number;
      resource?: string;
    }): Promise<void>;
    getUsage(principalId?: string, tenantId?: string, resource?: string): Promise<{ current: number; limit: number }>;
  };
}
