import { createHash, randomUUID } from 'node:crypto';
import { DuplicateKeyError, type Adapter, type WhereClause } from '@superfunctions/db';
import { ok } from '@superfunctions/envelope';
import { createNamespacedEmitter, createMetricsEmitter, type MetricsEmitter } from '@superfunctions/metrics';
import {
  compareCodeUnits,
  entitlementStatus,
  PRICE_KIND_METADATA_KEY,
  PURCHASED_AT_METADATA_KEY,
  selectEntitlementSource,
  storedPriceKind
} from './entitlement-source.js';
import {
  accessTermEnd, assertAccessTerms, isAccessTerm, scheduleAccessTerms, type StoredAccessTerm
} from './access-term.js';
import { createBillFnError } from './errors.js';
import { BILLFN_REGION_METADATA_KEY } from './ingress.js';
import { hasUsedTrial, recordVerifiedTrial } from './trial-history.js';
import { assertNonNegativeFiniteAmount, assertUsageUnits, createUsageStorage, pendingWrite, usageFits, usageMeterId } from './usage.js';
import type { ReadLimitRefill, ReadUsageLimit, StoredUsageMeter } from './usage.js';
import { assertLegacyQuotaResource, assertLimitRefills, catalogRefills, countInPeriod, limitRefill, samePeriod } from './usage-period.js';
import {
  applyGrants,
  insertGrant,
  listGrants,
  listRepairedGrants,
  readCreateGrantInput,
  repairGrantEvents,
  repairPendingGrantEvents,
  requireFutureExpiry,
  revokeGrant,
  toGrantSummary,
  type GrantDeps
} from './grants.js';
import {
  createLifecycleEvents,
  grantLifecycleEvents,
  lifecycleEventId,
  type LifecycleEventInput,
  type LifecycleEvents
} from './lifecycle.js';
import {
  createDefaultBillingAccountResolver,
  defaultIdFactory,
  isSameAccountId,
  resolvePlan,
  isRestrictedPrice,
  resolvePrice,
  toIsoString
} from './helpers.js';
import type {
  BillFnAccountSubscription,
  BillFnBillingAccount,
  BillFnBillingEvent,
  BillFnCancelSubscriptionRequest,
  BillFnCancelSubscriptionResponse,
  BillFnCatalog,
  BillFnChangeSubscriptionRequest,
  BillFnChangeSubscriptionResponse,
  BillFnCheckoutMetadata,
  BillFnCheckoutCreateRequest,
  BillFnCheckoutSession,
  BillFnLifecycleEventType,
  BillFnDispatchEventsRequest,
  BillFnConfig,
  BillFnCreateCheckoutResponse,
  BillFnCreateCheckoutResponseData,
  BillFnCreateGrantRequest,
  BillFnEnqueueReconciliationJobRequest,
  BillFnEntitlementSnapshot,
  BillFnLifecycleEventRecord,
  BillFnEntitlementsResponse,
  BillFnEntitlementsResponseData,
  BillFnFetchNotificationHistoryInput,
  BillFnGetReconciliationJobRequest,
  BillFnGrantResponse,
  BillFnImportSubscriptionInput,
  BillFnImportSubscriptionRequest,
  BillFnImportSubscriptionResponse,
  BillFnPriceDefinition,
  BillFnProviderCheckoutResult,
  BillFnProviderOperationResult,
  BillFnProviderRefundResult,
  BillFnProviderAdapter,
  BillFnQueueAdapter,
  BillFnQueuedJob,
  BillFnReconciliationCursor,
  BillFnReconciliationJob,
  BillFnReconciliationJobKind,
  BillFnReconciliationJobResponse,
  BillFnRecordUsageInput,
  BillFnReserveUsageInput,
  BillFnParsedRefundSettlement,
  BillFnRefundDispatchPhase,
  BillFnRefund,
  BillFnRefundAuthorizationInput,
  BillFnRefundChargeRequest,
  BillFnRefundMode,
  BillFnRefundChargeResponse,
  BillFnRestorePurchasesRequest,
  BillFnRestorePurchasesResponse,
  BillFnRestorePurchasesResponseData,
  BillFnResumeSubscriptionRequest,
  BillFnResumeSubscriptionResponse,
  BillFnRevokeGrantRequest,
  BillFnRunReconciliationJobRequest,
  BillFnSubscription,
  BillFnSubscriptionChangeRequest,
  BillFnSyncSubscriptionRequest,
  BillFnSyncSubscriptionResponse,
  BillFnSyncSubscriptionResponseData,
  BillFnReplacedProviderReference,
  BillFnRevocationNotice,
  BillFnUnlinkedWebhookEvent,
  BillFnUnlinkedWebhookEventReason,
  BillFnUsageLedgerEntry,
  BillFnUsageMeter,
  BillFnUsageQuota,
  BillFnUsageReservationOwner,
  BillFnUsageResponse,
  BillFnUsageResponseData,
  BillFnVerifyCheckoutRequest,
  BillFnVerifyCheckoutResponse,
  BillFnWebhookReceipt,
  BillFnWebhookRequest,
  BillFnWebhookResponse,
  BillFnWebhookResponseData,
  BillableSubject,
  BillingAccountResolver,
  BillingPriceKind,
  BillingProviderName,
  SubscriptionStatus
} from './types.js';

const TABLES = {
  billingAccounts: 'billingAccounts',
  subscriptions: 'subscriptions',
  checkoutSessions: 'checkoutSessions',
  entitlementSnapshots: 'entitlementSnapshots',
  usageMeters: 'usageMeters',
  usageLedger: 'usageLedger',
  webhookReceipts: 'webhookReceipts',
  billingEvents: 'billingEvents',
  refunds: 'refunds',
  refundLedgers: 'refundLedgers',
  subscriptionChangeRequests: 'subscriptionChangeRequests',
  reconciliationJobs: 'reconciliationJobs',
  reconciliationCursors: 'reconciliationCursors',
  unlinkedWebhookEvents: 'unlinkedWebhookEvents',
  replacedProviderReferences: 'replacedProviderReferences'
} as const;

const PROVIDER_EVENT_OCCURRED_AT_METADATA_KEY = 'billfnProviderEventOccurredAt';
/** When a message last named the plan and the charge. Absent: the row's provider-state time stands for them. */
const PLAN_OCCURRED_AT_METADATA_KEY = 'billfnPlanOccurredAt';
const CHARGE_OCCURRED_AT_METADATA_KEY = 'billfnChargeOccurredAt';
/** Refund metadata naming the provider event that settled the refund. */
const REFUND_SETTLEMENT_METADATA_KEY = 'billfnSettlement';
const REFUND_TARGET_PRICE_METADATA_KEY = 'billfnRefundTargetPrice';
const PURCHASE_TIME_ATTESTATION = 'billfn.purchase_time.attested';
const RECURRING_PURCHASE_KEY = 'billfnRecurringPurchase';
const RECURRING_PURCHASE_ATTESTATION = 'billfn.recurring_purchase.attested';
const ACCESS_TERM_METADATA_KEY = 'billfnAccessTerm';
const ACCESS_TERM_ATTESTATION = 'billfn.access_term.attested';
/** Subscription metadata naming the price its charge paid, kept while a later price holds the same charge. */
const CHARGE_PRICE_METADATA_KEY = 'billfnChargePrice';
const CHARGE_PRICE_ATTESTATION = 'billfn.charge_price.attested';
const SETTLED_CHECKOUT_METADATA_KEY = 'billfnSettledCheckoutId';
/** When the committed provider mutation that set the provider-state time started; it opens that mutation's window. */
const PROVIDER_MUTATION_STARTED_AT_METADATA_KEY = 'billfnProviderMutationStartedAt';
/** References a committed mutation's write dropped but could not record as replaced (`replacedReferencesPending`). */
const PENDING_REPLACED_REFERENCES_METADATA_KEY = 'billfnPendingReplacedReferences';
const WEBHOOK_RECEIPT_CLAIM_LEASE_MS = 15 * 60 * 1000;
const WEBHOOK_RUN_CLAIM_SEPARATOR = ':attempt:';
const WEBHOOK_DELIVERY_HANDOFF = 'webhookDeliveryHandedOff';
const RECONCILIATION_JOB_CLAIM_LEASE_MS = 15 * 60 * 1000;
const QUEUED_HISTORY_RETRY_STALE_MS = 2 * RECONCILIATION_JOB_CLAIM_LEASE_MS;
const ENTITLEMENT_EVENT_GRANT_READ_TIMEOUT_MS = 500;
/** Unlinked webhook events are kept this long for a later link to replay them. */
const UNLINKED_WEBHOOK_EVENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const UNLINKED_WEBHOOK_EVENT_REPLAY_LEASE_MS = 15 * 60 * 1000;
/** Bounds the events one replay run applies; the rest are left for the retried operation's next run. */
const UNLINKED_WEBHOOK_EVENT_REPLAY_MAX_EVENTS = 500;
/** Provider metadata key naming the billing account that owns a provider record. */
const BILLING_ACCOUNT_METADATA_KEY = 'billfn_billing_account_id';
/**
 * Subscription metadata key set when an operator imported the subscription:
 * when it was first imported. Its binding to the billing account is the
 * operator's, so a provider adapter does not expect the BillFn ownership
 * metadata a subscription created outside BillFn lacks.
 */
export const BILLFN_IMPORTED_AT_METADATA_KEY = 'billfnImportedAt';
/**
 * Subscription metadata key set on the row an import creates until its
 * binding is accepted (`settleImportBinding`). A pending row is not usable:
 * webhooks and replays leave events for it unlinked, other writes refuse it
 * (retryably) and subject, account and sync lookups skip it. A refusal deletes
 * it, on the import's first run or on any rerun, so it never becomes durable.
 */
export const BILLFN_IMPORT_PENDING_METADATA_KEY = 'billfnImportPending';
/** `details.reason` of the retryable `BILLFN_CONFLICT` an import raises when its replay did not finish. */
export const BILLFN_IMPORT_REPLAY_UNFINISHED_REASON = 'import_replay_unfinished';
/** Deliveries of one queue message refused by lease conflicts before it is dead-lettered. */
const RECONCILIATION_QUEUE_MAX_LEASE_CONFLICT_ATTEMPTS = 5;
const CHECKOUT_WRITE_ATTEMPTS = 3;

/** Lease conflicts are retryable by the worker. Domain conflicts can share their error code. */
const reconciliationLeaseConflicts = new WeakSet<object>();

function reconciliationLeaseConflict(message: string, retryable?: boolean) {
  const error = createBillFnError({ code: 'BILLFN_CONFLICT', message, retryable });
  reconciliationLeaseConflicts.add(error);
  return error;
}

function isReconciliationLeaseConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && reconciliationLeaseConflicts.has(error);
}

/** Only failures BillFn can identify as permanent for this stored webhook job. */
const terminalWebhookJobFailures = new WeakSet<object>();

function terminalWebhookJobFailure(code: 'BILLFN_VALIDATION_ERROR' | 'BILLFN_NOT_FOUND', message: string) {
  const error = createBillFnError({ code, message });
  terminalWebhookJobFailures.add(error);
  return error;
}

function isTerminalWebhookJobFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && terminalWebhookJobFailures.has(error);
}

type RecordedReconciliationFailure = {
  error: unknown;
  attempts: number;
  updatedAt: string;
};

function trackReconciliationCleanupFailure(
  metrics: MetricsEmitter,
  step: 'receipt-release' | 'run-record' | 'retry-record',
  id: string
) {
  try {
    metrics.track('reconciliation.job.cleanup_failed', { step, ...(step === 'receipt-release' ? { receiptId: id } : { jobId: id }) });
  } catch {
    // A host's telemetry sink cannot replace the original failure either.
  }
}

function validateReconciliationJobId(id: string) {
  if (id.includes(WEBHOOK_RUN_CLAIM_SEPARATOR)) {
    throw createBillFnError({
      code: 'BILLFN_INTERNAL_ERROR',
      message: 'Generated reconciliation job ID contains the reserved webhook run claim separator'
    });
  }
  return id;
}

const DUPLICATE_RECORD_ERROR_CODES = new Set([
  'P2002',
  '23505',
  'ER_DUP_ENTRY',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
  '11000'
]);

const MAX_QUOTA_READ_ATTEMPTS = 5;

function nextCalendarMonth(start: string) {
  const at = new Date(start);
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1)).toISOString();
}

type ServiceDeps = {
  db: Adapter;
  namespace: string;
  catalog: BillFnCatalog;
  providers: Partial<Record<BillingProviderName, BillFnProviderAdapter>>;
  resolveBillingAccount: BillingAccountResolver;
  readUsageLimit: ReadUsageLimit;
  readLimitRefill: ReadLimitRefill;
  now: () => Date;
  generateId: (prefix: string) => string;
  metrics: MetricsEmitter;
  queue?: BillFnQueueAdapter<BillFnQueuedJob>;
  isPriceEligible?: NonNullable<BillFnConfig['checkout']>['isPriceEligible'];
  /** The lifecycle event outbox; records nothing without an `onEvent` handler. */
  lifecycle: LifecycleEvents;
  /**
   * Reconciles an event inside a committed mutation's window with an inline
   * provider read. A failed read without a queue throws a window-read error.
   */
  reconcileProviderState?: (subscription: BillFnSubscription, event: WindowEvent) => Promise<void>;
  /** Records the missing events of grant changes flagged pending (`repairPendingGrantEvents`), for the `lifecycle-events` job. */
  repairPendingGrantEvents?: (beforeWrite?: () => Promise<void>) => Promise<void>;
};
type OwnershipEvidenceDeps = Pick<ServiceDeps, 'db' | 'namespace' | 'catalog' | 'providers'>;
type CatalogSelection = { plan: ReturnType<typeof requirePlan>; price: BillFnPriceDefinition };
type ProviderStateReference = 'providerSubscriptionId' | 'providerChargeId';
/** The event's lifecycle key, catalog selection and reference required for revocation. */
type WindowEvent = {
  providerEventId?: string;
  selection?: CatalogSelection;
  requiredReference?: ProviderStateReference;
  /** The charge the signed event names; a read that confirms it as the current charge is a verified renewal. */
  eventChargeId?: string;
  /** When the signed event occurred; a read for an event no window covered is ordered by it, like the event itself. */
  occurredAt?: string;
  /** The signed time a whole refund or lost dispute took effect. */
  accessRevokedAt?: string;
  /** When BillFn received the event, and the status it reported then; it dates only a read that shows that status. */
  received?: { at: string; status: SubscriptionStatus };
  /** The window that covered the event when it was classified; a read for such an event is ordered by when it was observed. */
  windowStartedAt?: string;
  /** Set when the signed event takes access away: its read may at most confirm that (`BillFnRevocationNotice`). */
  revocation?: boolean;
  /** With `revocation`: an Apple REFUND that does not cover the whole transaction. */
  partialRevocation?: boolean;
  /** With `revocation`: the charge the row held when the event was classified (null for none). */
  chargeBinding?: string | null;
};

type VerifiedBillingState = NonNullable<Awaited<ReturnType<NonNullable<BillFnProviderAdapter['verifyCheckout']>>>>;
type ApplyVerificationStateInput = {
  requiredReference?: ProviderStateReference;
  billingAccount: BillFnBillingAccount;
  plan: ReturnType<typeof requirePlan>;
  price: BillFnPriceDefinition;
  checkoutSession?: BillFnCheckoutSession;
  /** The checkout the event's own record names, for the trial history only. */
  trialCheckoutReference?: string;
  /** Takes the error of a trial that could not be written while the state, or an older event's plan and charge, lands anyway. */
  onTrialError?: (error: unknown) => void;
  subscription?: BillFnSubscription;
  provider?: BillingProviderName;
  state: VerifiedBillingState;
  occurredAt?: string;
  /** Whether `price` is the plan the state names. False keeps the row's plan; unset, the state's product decides. */
  namesPlan?: boolean;
  /** The signed time a whole refund or lost dispute took effect, separately from the state-ordering clock. */
  accessRevokedAt?: string;
  /** When BillFn first received the event that reported `state`, by its own clock and the same on every retry. */
  receivedAt?: string;
  /** The event gave no time of its own; `occurredAt` is when it was stored. */
  untimed?: boolean;
  /**
   * When `state` comes from a live provider read or a provider mutation
   * response (verification, restore, sync, cancel, change, resume, refund),
   * the time that provider call started. A read saves it as the
   * subscription's provider-state time (a committed mutation saves
   * `committedAt`), never moving it backwards, so a later replay or delivery of
   * an event that occurred before it is skipped.
   */
  liveStateObservedAt?: string;
  /**
   * Set only for the state a committed provider mutation returned: when the
   * provider call returned. An event applied after the call started but not
   * after this time does not supersede the committed state, which is saved
   * with this provider-state time.
   */
  committedAt?: string;
  /** The applied provider event, which keys its lifecycle billing event so a redelivery or replay records it once. */
  providerEventId?: string;
  /** The type of the applied provider event, unset for a live read. */
  providerEventType?: string;
  refundOrDispute?: boolean;
  /** Keeps an open mutation window; the caller closes it once this write's effects are recorded. */
  keepMutationWindow?: boolean;
  /**
   * The charge the row held when the read started (null for none). A write, including a retry after a lost write,
   * lands only on a row that still holds it, so a renewal bound during the read is never overwritten.
   */
  chargeBinding?: string | null;
  /**
   * Set for an Apple read a signed revocation triggered: a write, including a retry after a lost write, never gives
   * access back to a row that lost it after the read started, unless the read shows a later period start, and never
   * takes access away from a row that regained it after the read started.
   */
  revocationRead?: boolean;
  /** An Apple REFUND that does not cover the whole transaction: the charge it names keeps access. */
  partialRevocation?: boolean;
  /** Metadata keys written only when the subscription lacks them (the provider record's keys still win). */
  metadataDefaults?: Record<string, unknown>;
  /**
   * Set by an import: the provider subscription reference it binds. The write
   * only ever lands on a row that holds the reference (a lost ordered write
   * looks the reference up again rather than rereading the row, so it never
   * moves the reference back onto a row a writer took it from), and after the
   * write the reference is checked against the ones subscription writes
   * retired (`settleImportBinding`), before any entitlement or event. A row the
   * import creates is pending until that check accepts it.
   */
  importReference?: string;
  /**
   * With `importReference`: the import run's audit event for a row state, recorded before every write that
   * leaves the row usable (`updateSubscriptionAfterImportAudit`).
   */
  importAudit?: (subscription: BillFnSubscription) => BillFnBillingEvent;
};
type RetiredPriceStateInput = Omit<ApplyVerificationStateInput, 'plan' | 'price' | 'subscription'> & {
  plan?: undefined;
  price?: undefined;
  subscription: BillFnSubscription;
  requiredReference: ProviderStateReference;
  chargeUnconfirmed?: boolean;
};
type ProjectionResult = {
  checkoutSession: BillFnCheckoutSession | undefined;
  subscription: BillFnSubscription;
  entitlements: BillFnEntitlementSnapshot;
  /** Set when a provider event was applied while a committed provider mutation was in flight: the price it had written. */
  providerStateRaced?: { priceId: string };
};
type ReconciliationLeaseGuard = () => Promise<void>;
type ParsedProviderEvent = {
  providerEventId: string;
  type: string;
  signatureVerified: boolean;
  occurredAt?: string;
  /** When BillFn first received the state this event reports. */
  receivedAt?: string;
  /** See `ApplyVerificationStateInput`. */
  untimed?: boolean;
  planKey?: string;
  priceId?: string;
  providerSubscriptionId?: string;
  providerChargeId?: string;
  checkoutReferenceId?: string;
  checkoutReferenceSource?: 'provider' | 'metadata';
  /** The checkout reference as the event gave it, even when it was not trusted to link the event. Only the trial history reads it. */
  trialCheckoutReference?: string;
  billingState?: VerifiedBillingState;
  refund?: BillFnParsedRefundSettlement;
  raw: Record<string, unknown>;
};
type ProviderProjectionContext = NonNullable<Awaited<ReturnType<typeof resolveProjectionContextForProviderState>>>;

const REFUND_MODES: ReadonlySet<string> = new Set<BillFnRefundMode>(['full', 'prorated_remaining_period', 'custom']);

/**
 * A full refund takes no amount; a partial one (`custom`, or `prorated_remaining_period` with the amount the
 * host computed) needs a positive integer amount in the currency minor unit. Checked before any provider call,
 * so a partial request is never sent as a full refund.
 */
function assertRefundModeAndAmount(mode: unknown, amount: unknown): asserts mode is BillFnRefundMode {
  if (typeof mode !== 'string' || !REFUND_MODES.has(mode)) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: "Refund mode must be 'full', 'prorated_remaining_period' or 'custom'"
    });
  }
  if (mode === 'full') {
    if (amount !== undefined) {
      throw createBillFnError({
        code: 'BILLFN_VALIDATION_ERROR',
        message: 'A full refund takes no amount'
      });
    }
    return;
  }
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: 'A partial refund needs a positive integer amount in the currency minor unit'
    });
  }
}

/** Internal options for `refundCharge`; the public instance method takes none. */
export interface RefundChargeOptions {
  /** Runs once the refund target is resolved and before the provider is called; throws to refuse. */
  authorize?: (target: Omit<BillFnRefundAuthorizationInput, 'request'>) => Promise<void>;
}

/** What a keyed refund call asked for, compared with the refund its key already names. */
interface KeyedRefundRequest {
  subject: BillableSubject;
  requestedSubscriptionId?: string;
  requestedChargeId?: string;
  mode: BillFnRefundMode;
  amount?: number;
}

export function createBillFnService(config: BillFnConfig) {
  return createBillFnServiceWithInternals(config).service;
}

/** Limits on caller checkout metadata, which is stored and sent to the provider. */
const MAX_CHECKOUT_METADATA_KEYS = 20;
const MAX_CHECKOUT_METADATA_KEY_LENGTH = 40;
const MAX_CHECKOUT_METADATA_VALUE_LENGTH = 500;

/** Throws unless `metadata` is absent or valid checkout metadata; narrows it to that type. */
export function assertCheckoutMetadata(metadata: unknown): asserts metadata is BillFnCheckoutMetadata | undefined {
  if (metadata === undefined) {
    return;
  }
  const entries = metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata) ? Object.entries(metadata) : null;
  const valid =
    entries !== null &&
    entries.length <= MAX_CHECKOUT_METADATA_KEYS &&
    entries.every(
      ([key, value]) =>
        key.length > 0 &&
        key.length <= MAX_CHECKOUT_METADATA_KEY_LENGTH &&
        (typeof value === 'boolean' ||
          (typeof value === 'number' && Number.isFinite(value)) ||
          (typeof value === 'string' && value.length <= MAX_CHECKOUT_METADATA_VALUE_LENGTH))
    );
  if (!valid) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: `Checkout metadata must be an object of at most ${MAX_CHECKOUT_METADATA_KEYS} keys (each up to ${MAX_CHECKOUT_METADATA_KEY_LENGTH} characters) with string, number or boolean values (strings up to ${MAX_CHECKOUT_METADATA_VALUE_LENGTH} characters)`
    });
  }
}

function createBillFnServiceWithInternals(config: BillFnConfig) {
  assertLimitRefills(config.catalog);
  const namespace = config.namespace ?? 'billfn';
  const now = config.now ?? (() => new Date());
  assertAccessTerms(config.catalog, now);
  const generateId = config.generateId ?? defaultIdFactory;
  const resolveBillingAccount = config.billingAccountResolver ?? createDefaultBillingAccountResolver();
  const metrics = createNamespacedEmitter('billfn', config.metrics ?? createMetricsEmitter());
  const regionId = config.region?.id;
  const checkoutTtl = config.checkout?.singleOpenCheckout?.ttlMs;
  if (config.checkout?.singleOpenCheckout !== undefined) {
    validateSingleOpenCheckout(checkoutTtl, now(), config.providers ?? {});
  }

  const deps: ServiceDeps = {
    db: config.db,
    namespace,
    catalog: config.catalog,
    providers: config.providers ?? {},
    resolveBillingAccount,
    readUsageLimit,
    readLimitRefill,
    now,
    generateId,
    metrics,
    queue: config.queue,
    isPriceEligible: config.checkout?.isPriceEligible,
    lifecycle: createLifecycleEvents({
      db: config.db,
      namespace,
      now,
      generateId,
      metrics,
      onEvent: config.onEvent,
      isDuplicateRecordError,
      isStagedEventApplied: (event) => isStagedEventApplied(deps, event)
    })
  };
  deps.reconcileProviderState = (subscription, event) => reconcileWindowEvent(subscription, event);
  const usageStorage = createUsageStorage({ ...deps, isDuplicateRecordError });
  const grantDeps: GrantDeps = {
    ...deps,
    // A grant's lifecycle events are stored before its billing event, so a repair that finds the billing event
    // missing records them too (once: their ids derive from the grant). A grant change whose billing event is
    // stored already (a refused duplicate create or a repeated revoke finding it, also one made before lifecycle
    // events existed) records none.
    // A repair passes the job's lease check, which runs before each lifecycle row and before the billing event.
    // A creation's `grant.expiring` is written only while the stored grant, read again right before that row, is
    // not revoked; one whose grant a racing revoke ends after that read is dropped at delivery.
    recordBillingEvent: async (event, { db, revoked, beforeWrite } = {}) => {
      const eventDb = db ?? deps.db;
      if (deps.lifecycle.enabled && !(await findBillingEvent(eventDb, deps.namespace, event.id))) {
        const events = grantLifecycleEvents(event, deps.now(), revoked);
        const expiring = events.filter((lifecycleEvent) => lifecycleEvent.type === 'grant.expiring');
        await deps.lifecycle.record(
          events.filter((lifecycleEvent) => lifecycleEvent.type !== 'grant.expiring'),
          db,
          beforeWrite
        );
        await deps.lifecycle.recordForUnrevokedGrant(expiring, event.payload.grantId as string, eventDb, beforeWrite);
      }
      await beforeWrite?.();
      await recordBillingEvent(db ? { ...deps, db } : deps, event);
    },
    recordPassedGrantExpiry: (grant, beforeWrite) => deps.lifecycle.recordPassedGrantExpiry(grant, beforeWrite),
    isDuplicateRecordError,
    flagsPendingEvents: deps.lifecycle.enabled
  };
  deps.repairPendingGrantEvents = (beforeWrite) => repairPendingGrantEvents(grantDeps, beforeWrite);
  /**
   * The account's entitlements: its paid snapshot, or an active grant while that snapshot is `inactive`, and the
   * grants they were derived from. The grants' missing events are repaired on every read (see
   * `repairGrantEvents`). While the paid snapshot decides and the grants are not asked for, that repair is all
   * that reads them, and it never fails the read; otherwise their status is derived after the paid snapshot read
   * and the repair (see `listRepairedGrants`).
   */
  async function readEntitlements(billingAccountId: string, withGrantList = false) {
    const snapshot = await findEntitlementSnapshot(deps, billingAccountId);
    const at = deps.now();
    const paid = snapshot && isPaidSnapshotDue(snapshot, at) ? await upsertEntitlements(deps, billingAccountId, { at }) : snapshot;
    if (!withGrantList && paid && paid.status !== 'inactive') {
      await repairGrantEvents(grantDeps, billingAccountId);
      return { entitlements: paid, grants: [] };
    }
    const grants = await listRepairedGrants(grantDeps, billingAccountId);
    return { entitlements: await applyGrants(grantDeps, billingAccountId, paid, grants), grants };
  }
  async function findEffectiveEntitlements(billingAccountId: string) {
    return (await readEntitlements(billingAccountId)).entitlements;
  }
  /** The refill rule of a meter's stored resource name in the plan the entitlements name. */
  function entitledRefill(entitlements: BillFnEntitlementSnapshot | null, resource: string) {
    return entitlements ? limitRefill(resolvePlan(deps.catalog, entitlements.planKey), resource) : undefined;
  }
  /** What the meter counts in the current period. Reading it never writes a refill. */
  function shownUsage(entitlements: BillFnEntitlementSnapshot | null, meter: StoredUsageMeter | null, at = now()) {
    return countInPeriod(meter, meter ? entitledRefill(entitlements, meter.resource) : undefined, at).current;
  }
  async function readLimitRefill(billingAccountId: string, resource: string) {
    return catalogRefills(deps.catalog, resource)
      ? entitledRefill(await findEffectiveEntitlements(billingAccountId), resource)
      : undefined;
  }
  async function readUsageLimit(billingAccountId: string, resource: string, requestedResource: string) {
    const entitlements = await findEffectiveEntitlements(billingAccountId);
    return {
      limit: selectUsageLimit(entitlements, resource, requestedResource),
      refill: entitledRefill(entitlements, resource)
    };
  }
  function selectUsageLimit(entitlements: BillFnEntitlementSnapshot | null, resource: string, requestedResource: string) {
    const limits = entitlements?.limits ?? {};
    const entitled = entitlements && entitlements.status !== 'inactive';
    // The requested spelling decides, as in `checkQuota`. The stored one can
    // differ in case when the database compares resources without it.
    if (Object.hasOwn(limits, requestedResource)) {
      return entitled ? limits[requestedResource] : null;
    }
    if (Object.hasOwn(limits, resource)) {
      return entitled ? limits[resource] : null;
    }
    const configured = deps.catalog.plans.some((plan) =>
      Object.hasOwn(plan.limits, resource) || Object.hasOwn(plan.limits, requestedResource)
    );
    return configured ? null : undefined;
  }
  /** The limit to use, or null without one. Refuses a resource that neither the entitlements nor any plan lists, as a reservation does. */
  function requireConfiguredLimit(limit: number | null | undefined) {
    if (limit === undefined) {
      throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'resource must resolve to a configured usage scope' });
    }
    return limit;
  }
  /** A write's paid snapshot as the account's entitlements (see `applyGrants`). */
  async function withGrants(billingAccountId: string, paid: BillFnEntitlementSnapshot) {
    return (await applyGrants(grantDeps, billingAccountId, paid)) ?? paid;
  }

  const subscriptionProvider = {
    getActiveSubscription: async (subject: BillableSubject) => {
      const billingAccount = await findBillingAccountForSubject(deps, requireSubject(subject));
      if (!billingAccount) {
        return null;
      }
      return findActiveSubscription(deps, billingAccount.id);
    },
    getEntitlementSnapshot: async (subject: BillableSubject) => {
      const billingAccount = await findBillingAccountForSubject(deps, requireSubject(subject));
      if (!billingAccount) {
        return null;
      }
      return findEffectiveEntitlements(billingAccount.id);
    },
    isActive: async (subject: BillableSubject) => {
      const snapshot = await subscriptionProvider.getEntitlementSnapshot(subject);
      return snapshot?.status === 'active' || snapshot?.status === 'trialing' || snapshot?.status === 'grace';
    },
    hasFeature: async (subject: BillableSubject, feature: string) => {
      const snapshot = await subscriptionProvider.getEntitlementSnapshot(subject);
      return Boolean(
        snapshot &&
        (snapshot.status === 'active' || snapshot.status === 'trialing' || snapshot.status === 'grace') &&
        snapshot.features[feature]
      );
    }
  };

  const quotaProvider = {
    checkQuota: async (input: {
      principalId?: string;
      tenantId?: string;
      requestedBytes: number;
      resource?: string;
    }) => {
      assertLegacyQuotaResource(deps.catalog, input.resource ?? 'storage');
      assertNonNegativeFiniteAmount(input.requestedBytes, 'requestedBytes');
      const subject = {
        principalId: input.principalId,
        tenantId: input.tenantId
      };
      const resource = input.resource ?? 'storage';
      // Status and limit come from one entitlements read, so a grant ending between reads cannot mix them.
      const billingAccount = await findBillingAccountForSubject(deps, requireSubject(subject));
      const entitlements = billingAccount ? await findEffectiveEntitlements(billingAccount.id) : null;
      if (!billingAccount || !entitlements || entitlements.status === 'inactive') {
        return {
          allowed: false,
          current: 0,
          limit: 0,
          reason: 'subscription_inactive'
        };
      }
      const meter = await usageStorage.get({ billingAccountId: billingAccount.id, resource });
      if (meter) {
        assertLegacyQuotaResource(deps.catalog, meter.resource);
      }
      const current = meter?.current ?? 0;
      const limit = entitlements.limits[resource] ?? 0;
      if (!usageFits(current, meter?.reserved ?? 0, input.requestedBytes, limit)) {
        return {
          allowed: false,
          current,
          limit,
          reason: 'quota_exceeded'
        };
      }
      return {
        allowed: true,
        current,
        limit
      };
    },
    recordUsage: async (input: {
      principalId?: string;
      tenantId?: string;
      bytes: number;
      resource?: string;
    }) => {
      assertLegacyQuotaResource(deps.catalog, input.resource ?? 'storage');
      const subject = {
        principalId: input.principalId,
        tenantId: input.tenantId
      };
      const { billingAccount } = await getOrCreateBillingAccount(deps, requireSubject(subject));
      await incrementUsage(deps, billingAccount.id, input.resource ?? 'storage', input.bytes);
    },
    getUsage: async (principalId?: string, tenantId?: string, resource = 'storage') => {
      const subject = {
        principalId,
        tenantId
      };
      const billingAccount = await findBillingAccountForSubject(deps, requireSubject(subject));
      const meter = billingAccount ? await usageStorage.get({ billingAccountId: billingAccount.id, resource }) : null;
      const entitlements = billingAccount ? await findEffectiveEntitlements(billingAccount.id) : null;
      return {
        current: shownUsage(entitlements, meter),
        limit: entitlements?.limits[resource] ?? 0
      };
    }
  };

  /** Reads the subscription from the provider (see `fetchLiveSubscription`). */
  async function readProviderSubscription(
    subscriptionId: string, candidate?: CatalogSelection, eventChargeId?: string, revocation: false | 'whole' | 'partial' = false
  ) {
    const subscription = await getSubscriptionById(deps, subscriptionId);
    if (!subscription) {
      throw createBillFnError({
        code: 'BILLFN_NOT_FOUND',
        message: 'Subscription not found'
      });
    }
    const billingAccount = await getBillingAccountById(deps, subscription.billingAccountId);
    if (!billingAccount) {
      throw createBillFnError({
        code: 'BILLFN_NOT_FOUND',
        message: 'Billing account not found'
      });
    }
    const revocationNotice = revocation && eventChargeId
      ? {
          providerChargeId: eventChargeId,
          replacedChargeIds: await replacedReferencesOf(deps, subscription),
          ...(revocation === 'partial' ? { partial: true } : {})
        }
      : undefined;
    const live = await fetchLiveSubscription(deps, subscription, candidate, eventChargeId, revocationNotice);
    if (!live) {
      throw createBillFnError({
        code: 'BILLFN_NOT_FOUND',
        message: 'Provider did not return subscription state'
      });
    }
    return { billingAccount, subscription, ...live };
  }

  async function syncSubscriptionById(subscriptionId: string): Promise<ProjectionResult> {
    return applyLiveProviderState(deps, await readProviderSubscription(subscriptionId));
  }

  /**
   * Reconciles an event inside a committed mutation's window with a provider
   * read for the committed plan and price, or for the event's price when that
   * fails and the live record confirms it (`fetchLiveSubscription`). When no
   * read succeeds, the committed state stands: with a queue a subscription-sync
   * job carrying the event's price is enqueued, otherwise a window-read error is
   * thrown so the delivery, job or replay trigger is retried. A retired-price
   * notice stays with its original receipt or replay until the read succeeds.
   * The window stays
   * open until the read's entitlements and its lifecycle entry, keyed by the
   * event, are written, so a retry after a failure there reconciles again.
   */
  async function reconcileWindowEvent(subscription: BillFnSubscription, event: WindowEvent) {
    let read: Awaited<ReturnType<typeof readProviderSubscription>>;
    try {
      read = await readProviderSubscription(
        subscription.id, event.selection, event.eventChargeId,
        event.revocation ? (event.partialRevocation ? 'partial' : 'whole') : false
      );
      if (!read.price && read.chargeUnconfirmed) {
        // A mutation may have committed while the provider was being read.
        const latest = await getSubscriptionById(deps, subscription.id);
        if (!readMutationStartedAt(latest ?? read.subscription)) {
          // Outside a window another charge is current, so a notice for this one needs no action.
          deps.metrics.track('reconciliation.event.skipped', { provider: subscription.provider, providerEventId: event.providerEventId, reason: 'not_current_charge' });
          return;
        }
        throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Provider did not confirm the current charge state' });
      }
    } catch (error_) {
      deps.metrics.track('subscription.mutation.window_event_unreconciled', {
        provider: subscription.provider,
        subscriptionId: subscription.id,
        reason: 'read_failed',
        error: error_ instanceof Error ? error_.message : String(error_)
      });
      // Keep an unconfirmed Apple refund with its original receipt and charge.
      // A refused stale read of an Apple revocation stays with it too: a queued sync would read without the notice.
      if (!deps.queue || !event.selection || (subscription.provider === 'apple' && (event.requiredReference === 'providerChargeId' || event.revocation))) {
        throw windowReadFailed(error_);
      }
      await scheduleSubscriptionSync(subscription, event.selection, event.eventChargeId);
      return;
    }
    try {
      // An event no window covered is ordered by its signed time. Once a window covered it, the read is ordered by when
      // it was observed, even if a concurrent write closed the window and moved the provider-state time past the event.
      const windowed = Boolean(event.windowStartedAt || readMutationStartedAt(read.subscription));
      const applied = await applyVerificationState(deps, {
        ...read,
        ...(windowed || read.state.providerChargeId !== event.eventChargeId ? {} : { occurredAt: event.occurredAt }),
        ...(event.eventChargeId && read.state.providerChargeId === event.eventChargeId
          ? { accessRevokedAt: event.accessRevokedAt, ...(event.received?.status === read.state.subscriptionStatus ? { receivedAt: event.received.at } : {}) }
          : {}),
        // An Apple revocation read that is not tied to the stored charge lands only while the row holds the charge it held
        // when the notice was classified (or the charge the read confirmed), so a renewal bound meanwhile survives a
        // retry of the write.
        ...(event.revocation && read.subscription.provider === 'apple'
          ? {
              revocationRead: true,
              ...(read.requiredReference !== 'providerChargeId'
                ? { chargeBinding: event.chargeBinding !== undefined ? event.chargeBinding : read.subscription.providerChargeId ?? null }
                : {})
            }
          : {}),
        keepMutationWindow: true,
        providerEventId: event.providerEventId ? `${event.providerEventId}#window-read` : undefined
      });
      await closeMutationWindow(deps, read.subscription, read, applied);
    } catch (error) {
      if ((read.price && !read.requiredReference) || isWindowReadFailure(error) || isReconciliationLeaseConflict(error)) throw error;
      throw windowReadFailed(error);
    }
  }

  /**
   * Applies the provider state a committed provider mutation (cancel, change,
   * resume, refund) returned. `committedAt` is taken as soon as the provider
   * call returns, before any other write.
   * Retained events that cannot be replayed now do not fail the mutation; with a
   * queue and a provider that supports sync, a subscription-sync job is enqueued
   * to replay them. When a provider event was applied while the mutation was in
   * flight, the subscription is reconciled with an authoritative provider read.
   */
  async function applyMutationProviderState(
    input: ApplyVerificationStateInput & { occurredAt?: undefined; liveStateObservedAt: string; committedAt: string }
  ) {
    const projection = await applyLiveProviderState(deps, input, { onReplayDeferred: scheduleSubscriptionSync });
    if (!projection.providerStateRaced) {
      return projection;
    }
    deps.metrics.track('subscription.mutation.raced_event', {
      provider: projection.subscription.provider,
      subscriptionId: projection.subscription.id
    });
    return (await reconcileCommittedMutation(projection.subscription, projection.providerStateRaced.priceId)) ?? projection;
  }

  /**
   * Answers a refund call whose idempotency key already names a refund, without calling the provider. A router call
   * is authorized again for the stored refund's target first, so nothing about the refund reaches a caller the host
   * refuses. The call must then ask for the same refund: a subscription or charge it names, its mode and its amount
   * must match the stored refund's.
   */
  async function replayKeyedRefund(
    stored: BillFnRefund,
    billingAccount: BillFnBillingAccount,
    request: KeyedRefundRequest,
    authorize?: RefundChargeOptions['authorize']
  ): Promise<BillFnRefundChargeResponse> {
    const subscription = stored.subscriptionId
      ? await getSubscriptionForAccount(deps, billingAccount.id, stored.subscriptionId)
      : null;
    if (authorize) {
      const targetPrice = await refundTargetPrice(deps, stored, subscription);
      await authorize({
        ...targetPrice,
        subject: request.subject,
        billingAccountId: billingAccount.id,
        subscriptionId: stored.subscriptionId ?? '',
        providerSubscriptionId: subscription?.providerSubscriptionId,
        providerChargeId: stored.providerChargeId ?? undefined,
        mode: stored.mode,
        amount: stored.amount ?? undefined,
        currency: stored.currency ?? '',
        reason: stored.reason ?? undefined,
        idempotencyKey: stored.idempotencyKey ?? undefined
      });
    }
    if (
      (request.requestedSubscriptionId !== undefined && request.requestedSubscriptionId !== stored.subscriptionId) ||
      (request.requestedChargeId !== undefined && request.requestedChargeId !== stored.providerChargeId) ||
      request.mode !== stored.mode ||
      request.amount !== (stored.amount ?? undefined)
    ) {
      throw createBillFnError({
        code: 'BILLFN_CONFLICT',
        message: 'The idempotency key was already used for a different refund',
        details: { reason: 'idempotency_key_reused', refundId: stored.id }
      });
    }
    // The row may lag its ledger entry, or belong to a call that stopped before admitting it (`reconcileStoredRefund`).
    const refund = refundForResponse(await reconcileStoredRefund(deps, stored));
    deps.metrics.track('refund.idempotent_replay', { provider: refund.provider, status: refund.status });
    return ok({
      refund,
      subscription,
      entitlements: await applyGrants(grantDeps, billingAccount.id, await findEntitlementSnapshot(deps, billingAccount.id)),
      operationStatus: refund.operationStatus,
      ...(refund.clientAction ? { clientAction: refund.clientAction } : {})
    });
  }

  /**
   * Reads the subscription from the provider after a mutation an event raced:
   * a queued sync job when a queue is configured, otherwise an inline sync. It
   * never repeats the mutation and never fails it. Returns the inline result.
   * The price the raced event wrote is the read's candidate (`fetchLiveSubscription`).
   */
  async function reconcileCommittedMutation(subscription: BillFnSubscription, racedPriceId: string): Promise<ProjectionResult | null> {
    const candidate = findCatalogPriceReference(deps.catalog, subscription.provider, [racedPriceId]) ?? undefined;
    try {
      if (deps.queue) {
        await scheduleSubscriptionSync(subscription, candidate);
        return null;
      }
      if (typeof deps.providers[subscription.provider]?.fetchSubscription !== 'function') {
        return null;
      }
      return await applyLiveProviderState(deps, await readProviderSubscription(subscription.id, candidate));
    } catch (error) {
      deps.metrics.track('subscription.mutation.reconcile_failed', {
        provider: subscription.provider,
        subscriptionId: subscription.id,
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  }

  /** Loads the caller's subscription, plan and price for a subscription mutation. */
  async function loadMutationSubscription(input: { subject?: BillableSubject; subscriptionId?: string }) {
    const subject = requireSubject(input.subject);
    // A mutation never creates a billing account: an account without one has no subscription to change.
    const billingAccount = await findBillingAccountForSubject(deps, subject);
    const subscription = billingAccount ? await getSubscriptionForAccount(deps, billingAccount.id, input.subscriptionId) : null;
    if (!billingAccount || !subscription) {
      throw createBillFnError({
        code: 'BILLFN_NOT_FOUND',
        message: 'Subscription not found'
      });
    }
    const plan = requirePlan(deps.catalog, subscription.planKey);
    const price = requirePriceById(plan, subscription.priceId);
    return { billingAccount, subscription, plan, price };
  }

  /**
   * Completes a committed cancel, change or resume: applies the state the
   * provider returned (or keeps the stored subscription and entitlements when it
   * returned none) and records the requested billing event.
   */
  async function finishSubscriptionMutation(input: {
    billingAccount: BillFnBillingAccount;
    subscription: BillFnSubscription;
    plan: ReturnType<typeof requirePlan>;
    price: BillFnPriceDefinition;
    operation: Pick<BillFnProviderOperationResult, 'operationStatus' | 'billingState'> &
      Partial<Pick<BillFnProviderOperationResult, 'clientAction'>>;
    liveStateObservedAt: string;
    /** When the provider call returned, taken before any other write; the mutation's commit time. */
    timestamp: string;
    eventType: string;
    eventPayload: Record<string, unknown>;
    namesPlan?: boolean;
  }) {
    const { billingAccount, subscription, operation } = input;
    const projection = operation.billingState
      ? await applyMutationProviderState({
          billingAccount,
          plan: input.plan,
          price: input.price,
          subscription,
          state: operation.billingState,
          namesPlan: input.namesPlan === true,
          liveStateObservedAt: input.liveStateObservedAt,
          committedAt: input.timestamp
        })
      : {
          subscription,
          // The provider already applied a stateless mutation. A failed projection must not hide that, so the
          // readable stored snapshot answers when it cannot be refreshed.
          entitlements: await projectSubscriptionEntitlements(deps, billingAccount.id).catch(async (error) => {
            const stored = await findEntitlementSnapshot(deps, billingAccount.id).catch(() => null);
            if (!stored) throw error;
            return stored;
          })
        };
    await recordBillingEvent(deps, {
      id: deps.generateId('evt'),
      billingAccountId: billingAccount.id,
      type: input.eventType,
      payload: { subscriptionId: subscription.id, ...input.eventPayload, operationStatus: operation.operationStatus },
      createdAt: input.timestamp
    });
    return {
      subscription: projection.subscription,
      entitlements: await withGrants(billingAccount.id, projection.entitlements),
      operationStatus: operation.operationStatus,
      clientAction: operation.clientAction
    };
  }

  /** `candidate` is the catalog price an unreconciled window event names; the job reads it if the stored one fails. */
  async function scheduleSubscriptionSync(subscription: BillFnSubscription, candidate?: CatalogSelection, eventChargeId?: string) {
    if (!deps.queue || typeof deps.providers[subscription.provider]?.fetchSubscription !== 'function') {
      return;
    }
    await enqueueReconciliationJobInternal({
      kind: 'subscription-sync',
      provider: subscription.provider,
      billingAccountId: subscription.billingAccountId,
      subscriptionId: subscription.id,
      payload: candidate || eventChargeId
        ? { ...(candidate ? { candidatePriceId: candidate.price.priceId } : {}), ...(eventChargeId ? { eventChargeId } : {}) }
        : undefined
    });
  }

  async function createReconciliationJobRecord(input: {
    jobId?: string;
    kind: BillFnReconciliationJobKind;
    provider?: BillingProviderName;
    billingAccountId?: string;
    subscriptionId?: string;
    providerEventId?: string;
    cursor?: string;
    payload?: Record<string, unknown>;
    deferredHistoryRetry?: BillFnReconciliationJob['deferredHistoryRetry'];
  }) {
    const timestamp = toIsoString(deps.now());
    const job: BillFnReconciliationJob = {
      id: input.jobId ?? validateReconciliationJobId(deps.generateId('rcj')),
      kind: input.kind,
      status: 'pending',
      provider: input.provider,
      billingAccountId: input.billingAccountId,
      subscriptionId: input.subscriptionId,
      providerEventId: input.providerEventId,
      cursor: input.cursor,
      attempts: 0,
      payload: input.payload,
      ...(input.deferredHistoryRetry ? { deferredHistoryRetry: input.deferredHistoryRetry } : {}),
      createdAt: timestamp,
      updatedAt: timestamp
    };
    await deps.db.create({
      model: TABLES.reconciliationJobs,
      data: job,
      namespace: deps.namespace
    });
    return job;
  }

  async function enqueueReconciliationJobInternal(
    input: BillFnEnqueueReconciliationJobRequest & {
      deferredHistoryRetry?: BillFnReconciliationJob['deferredHistoryRetry'];
    },
    options?: { delayMs?: number }
  ) {
    const job = await createReconciliationJobRecord(input);
    await dispatchReconciliationJob(job, options);
    return job;
  }

  async function enqueueRequestedReconciliationJob(input: BillFnEnqueueReconciliationJobRequest, delayMs?: number) {
    if (input.kind === 'webhook-event') {
      throw createBillFnError({
        code: 'BILLFN_VALIDATION_ERROR',
        message: 'webhook-event jobs are created by webhook ingestion; use webhook-replay for operations reprocessing'
      });
    }
    // The service keeps the job's retry budget and whether it is spent.
    return enqueueReconciliationJobInternal({
      kind: input.kind,
      provider: input.provider,
      billingAccountId: input.billingAccountId,
      subscriptionId: input.subscriptionId,
      providerEventId: input.providerEventId,
      cursor: input.cursor,
      // A signed charge is evidence only a webhook's own sync may carry.
      ...(input.payload ? { payload: { ...withoutWebhookJobState(input.payload), eventChargeId: undefined } } : {})
    }, { delayMs });
  }

  async function dispatchReconciliationJob(job: BillFnReconciliationJob, options?: { delayMs?: number }) {
    const queuedJob = jobToQueuePayload(job);
    if (deps.queue) {
      await (options?.delayMs ? deps.queue.enqueue(RECONCILIATION_QUEUE, queuedJob, options) : deps.queue.enqueue(RECONCILIATION_QUEUE, queuedJob));
    }
    await recordBillingEvent(deps, {
      id: deps.generateId('evt'),
      billingAccountId: job.billingAccountId ?? 'ops',
      type: `billfn.reconciliation.${job.kind}.queued`,
      payload: {
        jobId: job.id,
        provider: job.provider,
        subscriptionId: job.subscriptionId,
        providerEventId: job.providerEventId
      },
      createdAt: toIsoString(deps.now())
    });
  }

  /**
   * The jobs a history backfill recorded for events it could not process, least recently tried first
   * (one that fails, or that a runner holds, moves behind the others), read by their own index. Without a queue nothing
   * else runs them, so every backfill runs them first, whatever its cursor: a deferred or contended settlement, or a
   * held receipt, waits for the next. Settlement deferred while waiting for a refund answer retries until its
   * `settleBy` (`webhookRetryExhausted`), which no run count or later refund moves, so backfills close together spend
   * none of it. A recorded missing receipt or missing event identity exhausts the job. With a queue, a backfill dispatches
   * unqueued jobs and recovers queued jobs after two leases without a run or a dispatch, keeping their budget.
   */
  async function runDeferredHistoryRetries(provider: BillingProviderName, assertLease: ReconciliationLeaseGuard) {
    const query = {
      model: TABLES.reconciliationJobs,
      orderBy: [{ field: 'updatedAt', direction: 'asc' as const }],
      namespace: deps.namespace
    };
    const active: WhereClause[] = [
      { field: 'provider', operator: 'eq', value: provider },
      // A running one whose runner was interrupted is claimed again once its lease expires.
      { field: 'status', operator: 'in', value: ['pending', 'failed', 'running'] }
    ];
    const retries = await deps.db.findMany<BillFnReconciliationJob>({
      ...query,
      where: [
        deps.queue
          ? { field: 'deferredHistoryRetry', operator: 'eq', value: 'unqueued' }
          : { field: 'deferredHistoryRetry', operator: 'in', value: ['queued', 'unqueued'] },
        ...active
      ],
      limit: DEFERRED_HISTORY_RETRY_LIMIT
    });
    if (deps.queue) {
      const staleBefore = toIsoString(new Date(deps.now().getTime() - QUEUED_HISTORY_RETRY_STALE_MS));
      const stale = await deps.db.findMany<BillFnReconciliationJob>({
        ...query,
        where: [
          // The adapter combines clauses left to right. Group the legacy null with the cooldown comparison first.
          { field: 'historyRetryDispatchAt', operator: 'eq', value: null },
          { field: 'historyRetryDispatchAt', operator: 'lte', value: staleBefore, connector: 'OR' },
          { field: 'deferredHistoryRetry', operator: 'eq', value: 'queued' },
          ...active,
          { field: 'updatedAt', operator: 'lte', value: staleBefore }
        ],
        // Reserve room for unqueued jobs even when many queued jobs have gone stale.
        limit: Math.floor(DEFERRED_HISTORY_RETRY_LIMIT / 2)
      });
      retries.splice(DEFERRED_HISTORY_RETRY_LIMIT - stale.length);
      retries.push(...stale);
      retries.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    }
    for (const retry of retries) {
      await assertLease();
      if (deps.queue) {
        const redispatch = retry.deferredHistoryRetry === 'queued';
        // Reserve stale redispatch before enqueue. Concurrent backfills skip this job, and an interruption
        // leaves it eligible again when the reservation expires. Keep the run's lease timestamp independent.
        if (redispatch && await moveWebhookRetry(retry, 'queued') !== 1) continue;
        await deps.queue.enqueue(RECONCILIATION_QUEUE, jobToQueuePayload(retry));
        // An interrupted first enqueue leaves an unqueued retry visible to the next backfill.
        if (!redispatch) await moveWebhookRetry(retry, 'queued');
        continue;
      }
      let failure: RecordedReconciliationFailure | undefined;
      await runReconciliationJobInternal(retry.id, undefined, (recorded) => {
        failure = recorded;
      }, true).catch(async (error: unknown) => {
        const budgeted = isRefundSettlementDeferred(error) || isReconciliationLeaseConflict(error);
        const terminal = isTerminalWebhookJobFailure(error);
        deps.metrics.track('reconciliation.event.skipped', {
          provider,
          jobId: retry.id,
          reason: terminal ? 'deferred_retry_terminal' : 'deferred_retry_pending'
        });
        const trigger = budgeted ? 'retry-budget' : terminal ? 'terminal' : undefined;
        if (trigger) {
          await recordWebhookRetryDisposition(retry.id, error, trigger, failure).catch(() =>
            trackReconciliationCleanupFailure(deps.metrics, 'retry-record', retry.id)
          );
        }
      });
    }
  }

  /**
   * Record exhaustion, or stop automatic dispatch of a dead-lettered webhook job (`stopped`, still runnable by ID).
   * Only the failure recorded by this run can change the marker. Advancing updatedAt fences it against a new run's claim.
   */
  async function recordWebhookRetryDisposition(
    jobId: string,
    error: unknown,
    trigger: 'retry-budget' | 'delivery-cap' | 'terminal' | 'dead-letter',
    failure?: RecordedReconciliationFailure
  ) {
    const job = await getReconciliationJobRecord(deps, jobId);
    const queuedDeadLetter = trigger === 'dead-letter';
    if (job?.deferredHistoryRetry === 'exhausted') {
      return true;
    }
    if (!job || (queuedDeadLetter && job.deferredHistoryRetry === 'stopped')) {
      return Boolean(job);
    }
    if (
      job.status !== 'failed' ||
      !failure || !Object.is(failure.error, error) ||
      failure.attempts !== job.attempts || failure.updatedAt !== job.updatedAt ||
      (trigger === 'retry-budget' && !webhookRetryExhausted(job, error))
    ) {
      return false;
    }
    // A dead letter stops backfill and worker dispatch and leaves run-by-ID available. A history retry's terminal
    // failure spends it instead.
    const marker = queuedDeadLetter && !(activeHistoryRetry(job) && isTerminalWebhookJobFailure(error)) ? 'stopped' : 'exhausted';
    const where: WhereClause[] = [
      { field: 'id', operator: 'eq', value: job.id },
      { field: 'status', operator: 'eq', value: 'failed' },
      { field: 'attempts', operator: 'eq', value: job.attempts },
      { field: 'updatedAt', operator: 'eq', value: job.updatedAt }
    ];
    if (queuedDeadLetter) {
      where.push({ field: 'deferredHistoryRetry', operator: 'eq', value: job.deferredHistoryRetry ?? null });
    }
    const marked = await deps.db.updateMany({
      model: TABLES.reconciliationJobs,
      where,
      data: {
        deferredHistoryRetry: marker,
        // Always a different value than the one a claimant read, even on a clock that did not move.
        updatedAt: toIsoString(new Date(Math.max(deps.now().getTime(), (Date.parse(job.updatedAt) || 0) + 1)))
      },
      namespace: deps.namespace
    });
    if (marked === 1 && marker === 'exhausted') {
      deps.metrics.track('refund.settlement.unmatched', { provider: job.provider, jobId, reason: 'deferred_retry_exhausted' });
    }
    return marked === 1 || (!queuedDeadLetter && Boolean(await exhaustedWebhookRetry(jobId)));
  }

  /**
   * A capped message can end once the job is settled, spent, or visible to backfills. The
   * handback updates only the history marker, so a concurrent run keeps its own lease and record.
   */
  async function finishWebhookDeliveryCap(
    jobId: string,
    error: unknown,
    failure: RecordedReconciliationFailure | undefined,
    holdsMessage: () => Promise<boolean>
  ) {
    if (failure && await recordWebhookRetryDisposition(jobId, error, 'delivery-cap', failure)) {
      return true;
    }
    const job = await getReconciliationJobRecord(deps, jobId);
    if (webhookRetryCanLeaveQueue(job)) {
      return true;
    }
    // Only the delivery that still holds the message hands the job back. One whose lease a later delivery took leaves
    // the job to it: that delivery may already have dead-lettered it. Renewing the lease keeps it for the write.
    // A job another message dead-lettered is `stopped` and leaves above; any other failure still needs a carrier.
    if (job && await holdsMessage() && await moveWebhookRetry(job, 'unqueued') === 1) {
      return true;
    }
    // A concurrent change can defeat the update. Confirm its durable result before discarding the message.
    return webhookRetryCanLeaveQueue(await getReconciliationJobRecord(deps, jobId));
  }

  /**
   * A dead letter can end a webhook job's message once nothing will dispatch the job again: it is stopped or spent.
   * Otherwise a stale delivery or a backfill could still mark or run it. A failed write or an unrecorded failure keeps
   * the message.
   */
  async function finishWebhookDeadLetter(jobId: string, error: unknown, failure?: RecordedReconciliationFailure) {
    if (failure && await recordWebhookRetryDisposition(jobId, error, 'dead-letter', failure)) {
      return true;
    }
    const job = await getReconciliationJobRecord(deps, jobId);
    return !job || job.status === 'succeeded' || job.deferredHistoryRetry === 'stopped' || job.deferredHistoryRetry === 'exhausted';
  }

  /** A history retry a backfill can still dispatch. */
  function activeHistoryRetry(job: BillFnReconciliationJob) {
    return job.deferredHistoryRetry === 'queued' || job.deferredHistoryRetry === 'unqueued';
  }

  function webhookRetryCanLeaveQueue(job: BillFnReconciliationJob | null) {
    return job?.status === 'succeeded' || job?.deferredHistoryRetry === 'exhausted' ||
      job?.deferredHistoryRetry === 'stopped' || job?.deferredHistoryRetry === 'unqueued';
  }

  async function moveWebhookRetry(job: BillFnReconciliationJob, to: 'queued' | 'unqueued') {
    return deps.db.updateMany({
      model: TABLES.reconciliationJobs,
      where: [
        { field: 'id', operator: 'eq', value: job.id },
        { field: 'status', operator: 'in', value: ['pending', 'running', 'failed'] },
        { field: 'deferredHistoryRetry', operator: 'eq', value: job.deferredHistoryRetry ?? null },
        // A new run advances attempts and a renewing run updates its timestamp. A delayed enqueue
        // mark must match the run state its dispatcher saw before enqueue.
        ...(to === 'queued' ? [
          { field: 'attempts', operator: 'eq' as const, value: job.attempts },
          { field: 'updatedAt', operator: 'eq' as const, value: job.updatedAt },
          { field: 'historyRetryDispatchAt', operator: 'eq' as const, value: job.historyRetryDispatchAt ?? null }
        ] : [
          // A handback keeps a concurrent owner's run, but not a run that claimed or failed after the read.
          { field: 'status', operator: 'eq' as const, value: job.status },
          { field: 'attempts', operator: 'eq' as const, value: job.attempts }
        ])
      ],
      data: to === 'queued'
        ? { deferredHistoryRetry: to, historyRetryDispatchAt: toIsoString(deps.now()) }
        : { deferredHistoryRetry: to },
      namespace: deps.namespace
    });
  }

  async function retainContendedWebhookRetry(jobId: string, failure?: RecordedReconciliationFailure) {
    const job = await getReconciliationJobRecord(deps, jobId);
    // A delivery that lost its queue lease can resume after the cap returned this job to backfill, or after a later
    // delivery dead-lettered it. Only the run that recorded the job's latest failure may mark it, and only backfill
    // dispatch may move an unqueued retry back to queued.
    if (
      job && failure && job.deferredHistoryRetry == null &&
      job.status === 'failed' && job.attempts === failure.attempts && job.updatedAt === failure.updatedAt
    ) {
      await moveWebhookRetry(job, 'queued');
    }
  }

  /** The job record of a webhook event or replay job already marked spent; otherwise null. */
  async function exhaustedWebhookRetry(jobId: string) {
    const job = await getReconciliationJobRecord(deps, jobId);
    return job?.deferredHistoryRetry === 'exhausted' ? job : null;
  }

  /** Report a lease renewal or a failed attempt only after its store write completes. */
  async function runReconciliationJobInternal(
    jobId: string,
    onLeaseRenewed?: ReconciliationLeaseGuard,
    onFailureRecorded?: (failure: RecordedReconciliationFailure) => void,
    dispatched = false
  ) {
    let job = await getReconciliationJobRecord(deps, jobId);
    if (!job) {
      throw createBillFnError({
        code: 'BILLFN_NOT_FOUND',
        message: 'Reconciliation job not found'
      });
    }
    if (job.status === 'succeeded') {
      return job;
    }
    if (job.deferredHistoryRetry === 'exhausted') {
      // A spent webhook retry is never run again, whoever asks; the claim below fences on the
      // `updatedAt` its marking moves, so one marked after this read is not claimed either.
      throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'Webhook event retry is exhausted' });
    }
    if (dispatched && job.deferredHistoryRetry === 'stopped') {
      // A dead-lettered history retry runs again only by ID. A message or backfill dispatched before it stopped
      // does not run it: the claim below fences on the `updatedAt` the stop moves.
      throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'Webhook event retry is stopped' });
    }
    const claimTime = deps.now();
    const previousUpdatedAt = Date.parse(job.updatedAt);
    const runningClaimIsFresh =
      job.status === 'running' &&
      Number.isFinite(previousUpdatedAt) &&
      claimTime.getTime() - previousUpdatedAt < RECONCILIATION_JOB_CLAIM_LEASE_MS;
    if (runningClaimIsFresh) {
      throw reconciliationLeaseConflict('Reconciliation job is already running');
    }

    const runningAt = toIsoString(claimTime);
    const attempts = job.attempts + 1;
    const claimed = await deps.db.updateMany({
      model: TABLES.reconciliationJobs,
      where: [
        { field: 'id', operator: 'eq', value: job.id },
        { field: 'status', operator: 'eq', value: job.status },
        // A spent mark is written only on a failed record of this attempt, and moves its `updatedAt` past the one read
        // here: claims raise `attempts`, so that record never repeats, whatever clock wrote it.
        { field: 'attempts', operator: 'eq', value: job.attempts },
        { field: 'updatedAt', operator: 'eq', value: job.updatedAt }
      ],
      data: {
        status: 'running',
        attempts,
        error: undefined,
        updatedAt: runningAt
      },
      namespace: deps.namespace
    });
    if (claimed !== 1) {
      const current = await getReconciliationJobRecord(deps, job.id);
      if (current?.status === 'succeeded') {
        return current;
      }
      throw reconciliationLeaseConflict('Reconciliation job was claimed by another runner');
    }
    job = {
      ...job,
      status: 'running',
      attempts,
      error: undefined,
      updatedAt: runningAt
    };

    const assertLease = async () => {
      await renewReconciliationJobLease(deps, job.id, attempts);
      await onLeaseRenewed?.();
    };
    try {
      await assertLease();
      await processReconciliationJob(
        deps,
        job,
        assertLease,
        async (provider, providerEventId) => {
          // A history event whose refund settlement was deferred is retried as its own webhook event job, until its
          // event's settlement deadline (`webhookRetryExhausted`), whatever the history cursor does. It is recorded
          // unqueued and marked queued only once it is on the queue: a failed enqueue leaves it for the next backfill
          // to queue (`runDeferredHistoryRetries`).
          const retry = await enqueueReconciliationJobInternal(
            { kind: 'webhook-event', provider, providerEventId, deferredHistoryRetry: 'unqueued' },
            { delayMs: REFUND_SETTLEMENT_RETRY_MS }
          );
          if (deps.queue) {
            await moveWebhookRetry(retry, 'queued');
          }
        },
        (provider) => runDeferredHistoryRetries(provider, assertLease)
      );
      await assertLease();
      const completedAt = toIsoString(deps.now());
      const finalized = await deps.db.updateMany({
        model: TABLES.reconciliationJobs,
        where: [
          { field: 'id', operator: 'eq', value: job.id },
          { field: 'status', operator: 'eq', value: 'running' },
          { field: 'attempts', operator: 'eq', value: attempts }
        ],
        data: {
          status: 'succeeded',
          completedAt,
          updatedAt: completedAt
        },
        namespace: deps.namespace
      });
      if (finalized !== 1) {
        throw reconciliationLeaseConflict('Reconciliation job processing lease was lost before finalization');
      }
      const completedJob: BillFnReconciliationJob = {
        ...job,
        status: 'succeeded',
        completedAt,
        updatedAt: completedAt
      };
      return completedJob;
    } catch (error) {
      try {
        const failedAt = toIsoString(deps.now());
        const payload =
          job.kind === 'webhook-event' || job.kind === 'webhook-replay' ? webhookRetryPayload(job, error, failedAt) : undefined;
        const failed = await deps.db.updateMany({
          model: TABLES.reconciliationJobs,
          where: [
            { field: 'id', operator: 'eq', value: job.id },
            { field: 'status', operator: 'eq', value: 'running' },
            { field: 'attempts', operator: 'eq', value: attempts }
          ],
          data: {
            status: 'failed',
            error: error instanceof Error ? error.message : String(error),
            updatedAt: failedAt,
            ...(payload ? { payload } : {})
          },
          namespace: deps.namespace
        });
        if (failed === 1) {
          onFailureRecorded?.({ error, attempts, updatedAt: failedAt });
        }
      } catch {
        trackReconciliationCleanupFailure(deps.metrics, 'run-record', job.id);
      }
      throw error;
    }
  }

  const service = {
    namespace,
    async getCatalog() {
      return deps.catalog;
    },
    async createCheckout(input: BillFnCheckoutCreateRequest): Promise<BillFnCreateCheckoutResponse> {
      const subject = requireSubject(input.subject);
      assertCheckoutMetadata(input.metadata);
      const { billingAccount } = await getOrCreateBillingAccount(deps, subject);
      const plan = requirePlan(deps.catalog, input.planKey);
      // One copy for the whole checkout: the host may edit its catalog while this awaits, and the product the session
      // records must be the one the provider is asked to sell.
      const price = copyPrice(requireCheckoutPrice(plan, input));
      const provider = requireProvider(deps, input.provider, 'createCheckout');
      const family = plan.family ?? plan.planKey;
      const managesCatalogTrials = price.provider !== 'apple' && provider.capabilities.checkoutTrialOverride === true;
      const hasCatalogTrial = managesCatalogTrials &&
        price.kind === 'subscription' &&
        typeof price.trialDays === 'number' && Number.isSafeInteger(price.trialDays) && price.trialDays > 0;
      // Without a reservation, keep checking eligibility before allocating a checkout ID.
      const checkEligibility = async () => {
        await requirePriceEligible(deps, billingAccount.id, plan, price);
        return hasCatalogTrial && !(await hasUsedTrial(deps, trialStorage, billingAccount.id, family));
      };
      // Apple checkouts take no part in the reservation.
      const reservedTtl = price.provider === 'apple' ? undefined : checkoutTtl;
      let applyTrial = reservedTtl === undefined ? await checkEligibility() : false;
      const reservation = reservedTtl === undefined ? undefined : {
        checkoutSessionId: deps.generateId('chk'),
        expiresAt: checkoutExpiry(deps.now(), reservedTtl)
      };
      if (reservation) {
        await reserveCheckout(deps, billingAccount, reservation);
        try {
          applyTrial = await checkEligibility();
        } catch (error) {
          await releaseCheckoutReservation(deps, { billingAccountId: billingAccount.id, ...reservation });
          throw error;
        }
      }
      const checkoutSessionId = reservation?.checkoutSessionId ?? deps.generateId('chk');
      const timestamp = toIsoString(deps.now());
      const metadata = withRegionMetadata(input.metadata, regionId);

      const created = await createCheckoutSessionRecord(deps, {
        checkoutSessionId,
        billingAccountId: billingAccount.id,
        planKey: plan.planKey,
        priceId: price.priceId,
        providerProductId: price.providerProductId,
        provider: price.provider,
        status: 'pending',
        ...(reservation ? { expiresAt: reservation.expiresAt } : {}),
        metadata,
        createdAt: timestamp,
        updatedAt: timestamp
      });

      if (applyTrial) {
        // Store the decision separately from checkout metadata, which callers can supply.
        await recordBillingEvent(deps, {
          id: `trial_offer_${checkoutSessionId}`,
          billingAccountId: billingAccount.id,
          type: 'checkout.trial_offered',
          payload: { family, providerProductId: price.providerProductId },
          createdAt: timestamp
        });
      }

      if (reservation) await requireCheckoutReservation(deps, created, reservation);
      const providerInput = {
        checkoutSessionId,
        billingAccount,
        plan,
        price,
        ...(managesCatalogTrials ? { applyTrial } : {}),
        ...(reservation && provider.capabilities.checkoutExpiry && reservedTtl !== undefined
          ? { expiry: { ttlMs: reservedTtl } }
          : {}),
        metadata,
        customer: input.customer,
        returnUrl: input.returnUrl,
        successUrl: input.successUrl,
        cancelUrl: input.cancelUrl
      };
      let providerResult: BillFnProviderCheckoutResult;
      try {
        providerResult = await provider.createCheckout(providerInput);
      } catch (error) {
        if (reservation) await failReservedCheckout(deps, created);
        throw error;
      }

      const patch: Partial<BillFnCheckoutSession> = {
        providerCheckoutId: providerResult.providerCheckoutId,
        providerSubscriptionId: providerResult.providerSubscriptionId,
        providerChargeId: providerResult.providerChargeId,
        status: providerResult.status,
        checkoutUrl: providerResult.checkoutUrl,
        clientAction: providerResult.clientAction,
        metadata: mergeJson(created.metadata, providerResult.raw),
        updatedAt: timestamp
      };
      const checkoutSession = reservation
        ? await writeReservedCheckoutResult(
            deps, created, patch, reservation, provider.capabilities.checkoutExpiry ? reservedTtl : undefined
          )
        : await updateCheckoutSession(deps, checkoutSessionId, patch);

      deps.metrics.track('checkout.created', {
        provider: input.provider,
        planKey: input.planKey
      });

      const response: BillFnCreateCheckoutResponseData = {
        checkoutSession,
        billingAccount,
        trialApplied: applyTrial,
        plan: {
          planKey: plan.planKey,
          productKey: plan.productKey,
          displayName: plan.displayName
        }
      };

      return ok(response);
    },
    async verifyCheckout(input: BillFnVerifyCheckoutRequest): Promise<BillFnVerifyCheckoutResponse> {
      const checkoutSession = await getCheckoutSession(deps, input.checkoutSessionId);
      if (!checkoutSession) {
        throw createBillFnError({
          code: 'BILLFN_NOT_FOUND',
          message: 'Checkout session not found'
        });
      }

      const subject = requireSubject(input.subject);
      const { billingAccount } = await getOrCreateBillingAccount(deps, subject);
      if (billingAccount.id !== checkoutSession.billingAccountId) {
        throw createBillFnError({
          code: 'BILLFN_CONFLICT',
          message: 'Checkout session does not belong to the resolved billing account'
        });
      }

      const plan = requirePlan(deps.catalog, checkoutSession.planKey);
      const price = requirePriceById(plan, checkoutSession.priceId);
      const provider = requireProvider(deps, checkoutSession.provider, 'verifyCheckout');
      // Events that occurred before this live read are already reflected in its state.
      const verificationObservedAt = toIsoString(deps.now());
      const verification = await provider.verifyCheckout({
        checkoutSession,
        billingAccount,
        plan,
        price,
        payload: input.payload
      });

      const result = await applyLiveProviderState(deps, {
        billingAccount,
        plan,
        price,
        checkoutSession,
        state: verification,
        liveStateObservedAt: verificationObservedAt
      });

      if (!result.checkoutSession) {
        throw createBillFnError({
          code: 'BILLFN_INTERNAL_ERROR',
          message: 'Checkout verification completed without a checkout session snapshot'
        });
      }

      return ok({
        checkoutSession: result.checkoutSession,
        subscription: result.subscription,
        entitlements: await withGrants(billingAccount.id, result.entitlements)
      });
    },
    async cancelSubscription(input: BillFnCancelSubscriptionRequest): Promise<BillFnCancelSubscriptionResponse> {
      const { billingAccount, subscription, plan, price } = await loadMutationSubscription(input);
      const provider = requireProvider(deps, subscription.provider, 'cancelSubscription');
      const liveStateObservedAt = toIsoString(deps.now());
      const operation = (await provider.cancelSubscription({
        subscription,
        reason: input.reason
      })) ?? {
        operationStatus: 'applied',
        billingState: {
          subscriptionStatus: 'canceled',
          checkoutStatus: 'succeeded',
          providerSubscriptionId: subscription.providerSubscriptionId,
          providerChargeId: subscription.providerChargeId,
          autoRenew: false,
          currentPeriodStart: subscription.currentPeriodStart,
          currentPeriodEnd: subscription.currentPeriodEnd
        }
      };
      const committedAt = toIsoString(deps.now());

      return ok(
        await finishSubscriptionMutation({
          billingAccount,
          subscription,
          plan,
          price,
          operation,
          liveStateObservedAt,
          timestamp: committedAt,
          eventType: 'billfn.subscription.cancel.requested',
          eventPayload: { reason: input.reason }
        })
      );
    },
    async changeSubscription(input: BillFnChangeSubscriptionRequest): Promise<BillFnChangeSubscriptionResponse> {
      const {
        billingAccount,
        subscription,
        plan: currentPlan,
        price: currentPrice
      } = await loadMutationSubscription(input);
      const target = requirePriceReference(deps.catalog, input.targetPriceId);
      if (target.price.provider !== subscription.provider) {
        throw createBillFnError({
          code: 'BILLFN_VALIDATION_ERROR',
          message: 'Target price provider must match the active subscription provider',
          details: {
            subscriptionProvider: subscription.provider,
            targetProvider: target.price.provider,
            targetPriceId: target.price.priceId
          }
        });
      }
      // A plan change sells the target price just as checkout does, so a tagged target needs the host's approval
      // before the provider is asked or a change request is written. The admin operator path calls this same method
      // and is gated the same way; there is no operator override.
      await requirePriceEligible(deps, billingAccount.id, target.plan, target.price);
      const provider = requireProvider(deps, subscription.provider, 'changeSubscription');
      const effectiveAt = input.effectiveAt ?? 'immediate';
      const prorationBehavior = input.prorationBehavior ?? 'provider_default';
      const liveStateObservedAt = toIsoString(deps.now());
      const operation = await provider.changeSubscription({
        subscription,
        currentPlan,
        currentPrice,
        targetPlan: target.plan,
        targetPrice: target.price,
        effectiveAt,
        prorationBehavior,
        reason: input.reason
      });

      const timestamp = toIsoString(deps.now());
      const changeRequest = await createSubscriptionChangeRequestRecord(deps, {
        billingAccountId: billingAccount.id,
        subscriptionId: subscription.id,
        provider: subscription.provider,
        currentPriceId: subscription.priceId,
        targetPriceId: target.price.priceId,
        effectiveAt,
        prorationBehavior,
        status: operation.operationStatus === 'applied' ? 'applied' : 'requires_action',
        operationStatus: operation.operationStatus,
        clientAction: operation.clientAction,
        metadata: operation.raw,
        createdAt: timestamp,
        updatedAt: timestamp
      });

      const appliesTargetImmediately = operation.operationStatus === 'applied' && effectiveAt === 'immediate';
      const result = await finishSubscriptionMutation({
        billingAccount,
        subscription,
        plan: appliesTargetImmediately ? target.plan : currentPlan,
        price: appliesTargetImmediately ? target.price : currentPrice,
        operation,
        liveStateObservedAt,
        timestamp,
        namesPlan: appliesTargetImmediately,
        eventType: 'billfn.subscription.change.requested',
        eventPayload: { currentPriceId: currentPrice.priceId, targetPriceId: target.price.priceId }
      });
      return ok({ ...result, changeRequest });
    },
    async resumeSubscription(input: BillFnResumeSubscriptionRequest): Promise<BillFnResumeSubscriptionResponse> {
      const { billingAccount, subscription, plan, price } = await loadMutationSubscription(input);
      const provider = requireProvider(deps, subscription.provider, 'resumeSubscription');
      const liveStateObservedAt = toIsoString(deps.now());
      const operation = await provider.resumeSubscription({
        subscription
      });
      const committedAt = toIsoString(deps.now());

      return ok(
        await finishSubscriptionMutation({
          billingAccount,
          subscription,
          plan,
          price,
          operation,
          liveStateObservedAt,
          timestamp: committedAt,
          eventType: 'billfn.subscription.resume.requested',
          eventPayload: {}
        })
      );
    },
    async refundCharge(
      input: BillFnRefundChargeRequest,
      options: RefundChargeOptions = {}
    ): Promise<BillFnRefundChargeResponse> {
      const subject = requireSubject(input.subject);
      // Read the caller's input once: the validated values are the ones dispatched and recorded, even if the
      // caller's object changes while the refund awaits.
      const { amount, reason } = input;
      const requestedChargeId = input.providerChargeId;
      const requestedSubscriptionId = input.subscriptionId;
      // Only an absent mode means a full refund; an explicit null or other value is refused below.
      const mode = input.mode === undefined ? 'full' : input.mode;
      assertRefundModeAndAmount(mode, amount);
      const idempotencyKey = readRefundIdempotencyKey(input.idempotencyKey);
      // A refund never creates a billing account: an account without one has nothing to refund.
      const billingAccount = await findBillingAccountForSubject(deps, subject);
      const request: KeyedRefundRequest = { subject, requestedSubscriptionId, requestedChargeId, mode, amount };
      // Resolves the subscription and charge this call refunds and, through the router, has the host approve them.
      const resolveTarget = async () => {
        // A charge named without a subscription is the account's subscription that holds it, in any status (a full
        // refund may have ended it), before the active one.
        const subscription = billingAccount
          ? await findRefundSubscription(deps, billingAccount.id, requestedSubscriptionId, requestedChargeId)
          : null;
        if (!billingAccount || !subscription) {
          throw createBillFnError({
            code: 'BILLFN_NOT_FOUND',
            message: 'Subscription not found for refund'
          });
        }
        if (requestedChargeId && requestedChargeId !== subscription.providerChargeId) {
          throw createBillFnError({
            code: 'BILLFN_CONFLICT',
            message: 'Refund charge does not belong to the resolved subscription'
          });
        }
        const providerChargeId = requestedChargeId ?? subscription.providerChargeId;
        const { price, targetPrice } = await describeChargePrice(deps, subscription);
        // The state a refund returns is applied with the subscription's own price, so it must be there before anything is sent.
        const ownPrice = requirePriceById(requirePlan(deps.catalog, subscription.planKey), subscription.priceId);
        const currency = price?.currency ?? ownPrice.currency;
        let liveStateObservedAt = toIsoString(deps.now());
        if (options.authorize) {
          // The router's host check sees the exact account, subscription and charge this call refunds.
          await options.authorize({
            ...targetPrice,
            subject,
            billingAccountId: billingAccount.id,
            subscriptionId: subscription.id,
            providerSubscriptionId: subscription.providerSubscriptionId,
            providerChargeId,
            mode,
            amount,
            currency,
            reason,
            ...(idempotencyKey ? { idempotencyKey } : {})
          });
          // The approval covers the subscription as it was read; one that changed meanwhile (a renewal, a
          // cancellation) is refused rather than refunded from a stale snapshot. The provider-state clock restarts
          // before the re-read, so a write that lands after it is newer than the refund's projection.
          liveStateObservedAt = toIsoString(deps.now());
          const current = await getSubscriptionForAccount(deps, billingAccount.id, subscription.id);
          if (
            !current ||
            current.updatedAt !== subscription.updatedAt ||
            current.providerChargeId !== subscription.providerChargeId ||
            current.status !== subscription.status
          ) {
            throw createBillFnError({
              code: 'BILLFN_CONFLICT',
              message: 'The subscription changed while the refund was being authorized; retry the refund'
            });
          }
        }
        return { subscription, providerChargeId, currency, liveStateObservedAt, targetPrice };
      };
      // A key that already names a refund answers it, authorized again for its target, before anything is resolved
      // again: the refund may have canceled the subscription a fresh resolution would look for.
      const answerStoredKey = async () => {
        const stored = billingAccount && idempotencyKey ? await findKeyedRefund(deps, billingAccount.id, idempotencyKey) : null;
        return stored && billingAccount ? replayKeyedRefund(stored, billingAccount, request, options.authorize) : null;
      };
      const replayed = await answerStoredKey();
      if (replayed) {
        return replayed;
      }
      let target: Awaited<ReturnType<typeof resolveTarget>>;
      try {
        target = await resolveTarget();
      } catch (error) {
        // A concurrent call with this key may have refunded meanwhile and changed or ended the subscription this call
        // resolves: its refund is the answer, not the resolution's 404 or 409.
        const code = readBillFnErrorShape(error)?.code;
        const raced = code === 'BILLFN_NOT_FOUND' || code === 'BILLFN_CONFLICT' ? await answerStoredKey() : null;
        if (raced) {
          return raced;
        }
        throw error;
      }
      const { subscription, providerChargeId, currency, liveStateObservedAt, targetPrice } = target;
      if (!billingAccount) {
        throw createBillFnError({ code: 'BILLFN_NOT_FOUND', message: 'Subscription not found for refund' });
      }
      const providerName = subscription.provider;
      const provider = requireProvider(deps, providerName, 'refundCharge');
      // The refund is written before the provider sees it, so a retry with its key finds it. Its charge's ledger is
      // that of the reference the adapter refunds: the charge, or the subscription's reference without one.
      const dispatchReference = providerChargeId ?? subscription.providerSubscriptionId ?? `subscription:${subscription.id}`;
      const ledgerKey = buildRefundLedgerKey(providerName, dispatchReference);
      // A full refund the ledger already refuses is answered without writing a refund (or with the refund a
      // concurrent call with this key wrote); the admission below decides again for one that passes. A refusal that
      // rests only on refunds an earlier release stored without following their settlement asks the provider first.
      if (mode === 'full') {
        await releaseFailedLegacyFullRefunds(deps, ledgerKey, provider, providerChargeId);
      }
      const repeated = mode === 'full' ? await findLedgerRepeatedFullRefund(deps, ledgerKey) : null;
      if (repeated) {
        const raced = await answerStoredKey();
        if (raced) {
          return raced;
        }
        throw repeatedFullRefundError(repeated);
      }
      const reservedAt = toIsoString(deps.now());
      const reservation = await reserveRefundRecord(deps, ledgerKey, {
        billingAccountId: billingAccount.id,
        subscriptionId: subscription.id,
        provider: providerName,
        providerChargeId,
        dispatchReference,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        mode,
        amount,
        currency,
        reason,
        ...(idempotencyKey && targetPrice ? { metadata: { [REFUND_TARGET_PRICE_METADATA_KEY]: targetPrice } } : {}),
        operationStatus: 'unknown',
        createdAt: reservedAt,
        updatedAt: reservedAt
      });
      if ('stored' in reservation) {
        // A concurrent call with this key reserved it first: its refund is authorized for this caller before it answers.
        return replayKeyedRefund(reservation.stored, billingAccount, request, options.authorize);
      }
      let operation: BillFnProviderRefundResult;
      try {
        // The ledger write that admits the refund is the decision to send it; a refused refund is failed and not sent.
        await admitRefund(deps, ledgerKey, reservation.refund, provider.capabilities.refundMarker === true);
        // The provider is sent only the subscription and charge as they still are once the refund is admitted; one that
        // changed meanwhile (a renewal, a cancellation) releases the refund unsent.
        try {
          const current = await getSubscriptionForAccount(deps, billingAccount.id, subscription.id);
          if (
            !current ||
            current.updatedAt !== subscription.updatedAt ||
            current.providerChargeId !== subscription.providerChargeId ||
            current.status !== subscription.status
          ) {
            throw createBillFnError({
              code: 'BILLFN_CONFLICT',
              message: 'The subscription changed before the refund was sent; retry the refund',
              details: { reason: 'refund_target_changed', refundDispatch: 'not_sent' },
              retryable: true
            });
          }
        } catch (error) {
          await abandonRefundEntry(deps, ledgerKey, reservation.refund, error);
          throw error;
        }
        try {
          operation = await provider.refundCharge({
            subscription,
            billingAccount,
            providerChargeId,
            mode,
            amount,
            currency,
            reason,
            recordChargeTotal: (total) => recordRefundChargeTotal(deps, ledgerKey, reservation.refund, total),
            acceptsPendingResult: true,
            refundId: reservation.refund.id
          });
        } catch (error) {
          await recordRefundDispatchFailure(deps, ledgerKey, reservation.refund, error);
          throw error;
        }
      } catch (error) {
        // A keyed refund recorded as not sent answers its key with that failed refund from now on: only a new key
        // sends it.
        throw idempotencyKey ? adviseNewRefundKey(error) : error;
      }

      const timestamp = toIsoString(deps.now());
      const refund = refundForResponse(await recordRefundDispatchResult(deps, ledgerKey, reservation.refund, operation));

      let projectedSubscription: BillFnSubscription | null = subscription;
      let projectedEntitlements = await findEntitlementSnapshot(deps, billingAccount.id);
      if (subscription && operation.billingState) {
        const plan = requirePlan(deps.catalog, subscription.planKey);
        const price = requirePriceById(plan, subscription.priceId);
        const projection = await applyMutationProviderState({
          billingAccount,
          plan,
          price,
          subscription,
          state: operation.billingState,
          namesPlan: false,
          liveStateObservedAt,
          committedAt: timestamp
        });
        projectedSubscription = projection.subscription;
        projectedEntitlements = projection.entitlements;
      }

      await recordBillingEvent(deps, {
        id: deps.generateId('evt'),
        billingAccountId: billingAccount.id,
        type: 'billfn.refund.requested',
        payload: {
          refundId: refund.id,
          subscriptionId: subscription?.id,
          operationStatus: operation.operationStatus,
          mode
        },
        createdAt: timestamp
      });

      return ok({
        refund,
        subscription: projectedSubscription,
        entitlements: await applyGrants(grantDeps, billingAccount.id, projectedEntitlements),
        operationStatus: refund.operationStatus,
        ...(refund.clientAction ? { clientAction: refund.clientAction } : {})
      });
    },
    async syncSubscription(input: BillFnSyncSubscriptionRequest): Promise<BillFnSyncSubscriptionResponse> {
      const subject = requireSubject(input.subject);
      const billingAccount = await findBillingAccountForSubject(deps, subject);
      const subscription = billingAccount ? await getSubscriptionForAccount(deps, billingAccount.id, input.subscriptionId) : null;
      if (!billingAccount || !subscription) {
        throw createBillFnError({
          code: 'BILLFN_NOT_FOUND',
          message: 'Subscription not found'
        });
      }

      const applied = await syncSubscriptionById(subscription.id);

      const response: BillFnSyncSubscriptionResponseData = {
        subscription: applied.subscription,
        entitlements: await withGrants(billingAccount.id, applied.entitlements)
      };
      return ok(response);
    },
    async restorePurchases(input: BillFnRestorePurchasesRequest): Promise<BillFnRestorePurchasesResponse> {
      const subject = requireSubject(input.subject);
      const { billingAccount } = await getOrCreateBillingAccount(deps, subject);
      const plan = requirePlan(deps.catalog, input.planKey);
      const checkoutSession = await findCheckoutSessionByProviderRef(
        deps,
        input.provider,
        undefined,
        undefined,
        input.purchaseReference
      );
      const matchingPrices = plan.prices.filter((candidate) => candidate.provider === input.provider);
      const price = input.priceId
        ? requirePriceById(plan, input.priceId)
        : checkoutSession
          ? requirePriceById(plan, checkoutSession.priceId)
          : matchingPrices.length === 1
            ? matchingPrices[0]
            : undefined;
      if (!price || price.provider !== input.provider) {
        throw createBillFnError({
          code: 'BILLFN_VALIDATION_ERROR',
          message: 'Restore purchases requires a priceId when the provider has multiple matching prices',
          details: {
            provider: input.provider,
            priceId: input.priceId,
            matchingPriceIds: matchingPrices.map((candidate) => candidate.priceId)
          }
        });
      }
      const provider = requireProvider(deps, input.provider, 'restorePurchases');
      // Events that occurred before this live read are already reflected in its state.
      const restoreObservedAt = toIsoString(deps.now());
      const states = await provider.restorePurchases({
        billingAccount,
        plan,
        price,
        purchaseReference: input.purchaseReference,
        payload: input.payload
      });

      if (states.length === 0) {
        throw createBillFnError({
          code: 'BILLFN_NOT_FOUND',
          message: 'No purchases were restored'
        });
      }

      for (const state of states) {
        let projection = await resolveProjectionContextForProviderState(deps, {
          provider: input.provider,
          state,
          checkoutReferenceId: input.purchaseReference
        });
        if (projection && projection.billingAccount.id !== billingAccount.id) continue;
        const candidate = projection?.checkoutSession;
        const namedCheckout = Boolean(candidate?.providerCheckoutId && state.raw?.checkout_session_id === candidate.providerCheckoutId);
        const holdsProviderReference = candidate && (
          (state.providerSubscriptionId && candidate.providerSubscriptionId === state.providerSubscriptionId) ||
          (state.providerChargeId && candidate.providerChargeId === state.providerChargeId)
        );
        const verifiedOpenCheckout = candidate && projection?.price &&
          projection.planKey === candidate.planKey && projection.priceId === candidate.priceId &&
          !candidate.providerSubscriptionId && !candidate.providerChargeId &&
          (projection.price.kind === 'one_time'
            ? state.providerChargeId && !state.providerSubscriptionId
            : input.provider !== 'apple' && input.provider !== 'dodo' && (state.providerSubscriptionId || state.providerChargeId)) &&
          await checkoutReferenceMatchesSession(deps, input.provider, { type: '', raw: {}, billingState: state }, state, candidate);
        const boundElsewhere = !(namedCheckout && candidate?.status !== 'succeeded') && candidate?.providerSubscriptionId && state.providerSubscriptionId &&
          candidate.providerSubscriptionId !== state.providerSubscriptionId;
        if (candidate && (candidate.billingAccountId !== billingAccount.id || candidate.provider !== input.provider || boundElsewhere ||
          (!namedCheckout && !holdsProviderReference && !verifiedOpenCheckout))) {
          // A caller's hint must not complete or bind a checkout that the restored purchase did not pay for.
          projection = await resolveProjectionContextForProviderState(deps, { provider: input.provider, state });
          if (projection?.checkoutSession?.checkoutSessionId === candidate.checkoutSessionId) {
            projection = projection.subscription ? { ...projection, checkoutSession: null } : null;
          }
        }
        const reservedCheckout = checkoutTtl !== undefined
          ? await findPaidReservedCheckout(deps, billingAccount.id, { plan, price }, state)
          : undefined;

        if (!projection) {
          const applied = await applyLiveProviderState(deps, {
            billingAccount,
            plan,
            price,
            checkoutSession: reservedCheckout,
            state,
            liveStateObservedAt: restoreObservedAt
          });
          const response: BillFnRestorePurchasesResponseData = {
            subscription: applied.subscription,
            entitlements: await withGrants(billingAccount.id, applied.entitlements)
          };
          return ok(response);
        }

        if (projection.billingAccount.id !== billingAccount.id) {
          continue;
        }

        const applied = await applyLiveProviderState(deps, {
          billingAccount: projection.billingAccount,
          provider: input.provider,
          ...(reservedCheckout ? { plan, price } : requireProjectionSelection(deps, projection)),
          checkoutSession: reservedCheckout ?? projection.checkoutSession ?? undefined,
          subscription: projection.subscription ?? undefined,
          state,
          liveStateObservedAt: restoreObservedAt
        });

        const response: BillFnRestorePurchasesResponseData = {
          subscription: applied.subscription,
          entitlements: await withGrants(billingAccount.id, applied.entitlements)
        };
        return ok(response);
      }

      throw createBillFnError({
        code: 'BILLFN_CONFLICT',
        message: 'No restored purchase could be linked to the resolved billing account'
      });
    },
    async listAccountSubscriptions(input: { subject: BillableSubject }): Promise<BillFnAccountSubscription[]> {
      // A subject the host resolves to no account has no purchases; a resolver or database failure still throws.
      const resolved = await deps.resolveBillingAccount.resolve(requireSubject(input.subject));
      const account = resolved && await getBillingAccountById(deps, resolved.billingAccountId);
      if (!account) return [];
      const subscriptions = await deps.db.findMany<BillFnSubscription>({
        model: TABLES.subscriptions,
        where: [{ field: 'billingAccountId', operator: 'eq', value: account.id }],
        orderBy: [{ field: 'updatedAt', direction: 'desc' }],
        namespace: deps.namespace
      });
      return Promise.all(subscriptions.filter((subscription) => !isImportPending(subscription)).map(async (subscription) => ({
        ...await describeSubscriptionPrice(deps, subscription, findSubscriptionPrice(deps.catalog, subscription)),
        ...await describeRecurringPaidTime(deps, subscription),
        id: subscription.id,
        provider: subscription.provider,
        status: subscription.status,
        autoRenew: subscription.autoRenew,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        cancelAt: subscription.cancelAt,
        canceledAt: subscription.canceledAt,
        createdAt: subscription.createdAt
      })));
    },
    async importSubscription(input: BillFnImportSubscriptionRequest): Promise<BillFnImportSubscriptionResponse> {
      const { provider: providerName, reference, operator } = readImportRequest(input);
      const plan = requirePlan(deps.catalog, input.planKey);
      if (!plan.prices.some((price) => price.provider === providerName && price.kind === 'subscription')) {
        throw createBillFnError({
          code: 'BILLFN_VALIDATION_ERROR',
          message: `Plan ${plan.planKey} has no ${providerName} subscription price`
        });
      }
      const provider = requireProvider(deps, providerName, 'importSubscription');
      // A reference replaced by a subscription write, or bound to another billing account, fails before the provider is read.
      // A pending row (an import not yet accepted, perhaps interrupted) is checked like an unbound reference and
      // removed when the reference is retired, so a rerun of a refused import converges to no binding.
      const bound = await findSubscriptionByProviderRef(deps, providerName, reference);
      if (!bound || isImportPending(bound)) {
        await refuseRetiredImportReference(deps, providerName, reference, bound);
      }
      if (bound && bound.billingAccountId !== input.billingAccountId) {
        throw importBoundElsewhere(providerName);
      }
      // Resolved after the checks above, so an import they refuse never creates the subject's billing account;
      // one refused after the provider read keeps it.
      const billingAccount = await resolveOperatorBillingAccount(deps, input);

      // Events that occurred before this live read are already reflected in its state.
      const importObservedAt = toIsoString(deps.now());
      const state = await readImportState(provider, providerName, { providerReference: reference, billingAccount, plan });
      if (!state) {
        throw createBillFnError({
          code: 'BILLFN_NOT_FOUND',
          message: 'Provider did not return the subscription to import'
        });
      }
      if (state.providerSubscriptionId !== reference) {
        throw createBillFnError({
          code: 'BILLFN_PROVIDER_ERROR',
          message: 'The provider record does not match the imported reference'
        });
      }
      const selection = requireImportPrice(plan, providerName, state);
      // One audit event per import run and state it records, never changed once written. The run is the operator's
      // request (a rerun of it that records a state it already recorded adds none, even after another state) or,
      // without a requestId, this call. The state is every field the event shows and whether the row carries the
      // import marker (not its value, which a rerun that adds it sets to its own read time).
      const run = operator.requestId ? ['request', operator.requestId] : ['call', deps.generateId('run')];
      const importAudit = (subscription: BillFnSubscription): BillFnBillingEvent => ({
        id: `evt_import_${createHash('sha256')
          .update(
            JSON.stringify([
              providerName,
              reference,
              billingAccount.id,
              operator.id,
              operator.type ?? null,
              ...run,
              plan.planKey,
              input.reason ?? null,
              subscription.id,
              subscription.planKey,
              subscription.priceId,
              subscription.status,
              subscription.currentPeriodStart ?? null,
              subscription.currentPeriodEnd ?? null,
              subscription.autoRenew,
              subscription.metadata?.[BILLFN_IMPORTED_AT_METADATA_KEY] !== undefined
            ])
          )
          .digest('base64url')}`,
        billingAccountId: billingAccount.id,
        type: 'billfn.subscription.imported',
        payload: {
          subscriptionId: subscription.id,
          provider: providerName,
          providerReference: reference,
          planKey: subscription.planKey,
          priceId: subscription.priceId,
          status: subscription.status,
          currentPeriodStart: subscription.currentPeriodStart ?? null,
          currentPeriodEnd: subscription.currentPeriodEnd ?? null,
          autoRenew: subscription.autoRenew,
          operator,
          ...(input.reason ? { reason: input.reason } : {})
        },
        createdAt: toIsoString(deps.now())
      });
      let applied: ProjectionResult;
      try {
        // Racing imports end with one row: the loser of the unique reference insert applies an ordered update,
        // or fails as bound elsewhere when the winner bound another billing account.
        applied = await applyVerificationState(deps, {
          billingAccount,
          provider: providerName,
          plan: selection.plan,
          price: selection.price,
          namesPlan: true,
          state,
          liveStateObservedAt: importObservedAt,
          // A rerun or a racing import keeps the first import's time.
          metadataDefaults: { [BILLFN_IMPORTED_AT_METADATA_KEY]: importObservedAt },
          // A write may retire the reference while the provider is read (the check above ran before the read).
          importReference: reference,
          importAudit
        });
      } catch (error) {
        if (hasErrorCode(error, 'BILLFN_CONFLICT') && (await isBoundElsewhere(deps, providerName, state, billingAccount.id))) {
          throw importBoundElsewhere(providerName);
        }
        throw error;
      }

      // Each write that left the row usable recorded its state's audit first. A run that wrote nothing (a read an
      // event superseded, or another run's accepted row) records the state it applied here, before the replay
      // changes anything, so a replay that does not finish still leaves this operator's event.
      await recordBillingEvent(deps, importAudit(applied.subscription));
      // A replay that does not finish fails the import; calling it again finishes the replay.
      try {
        await replayUnlinkedWebhookEventsOrThrow(deps, applied.subscription);
      } catch (error) {
        if (isReconciliationLeaseConflict(error)) {
          throw importReplayUnfinished();
        }
        throw error;
      }
      const refreshed = await refreshProjectionAfterReplay(deps, applied);
      // The event returned is the one for the state returned (after the replay), recorded here when the replay
      // changed it. The first write wins, so a rerun returns it as recorded.
      const recorded = importAudit(refreshed.subscription);
      await recordBillingEvent(deps, recorded);
      const billingEvent =
        (await deps.db.findOne<BillFnBillingEvent>({
          model: TABLES.billingEvents,
          where: [{ field: 'id', operator: 'eq', value: recorded.id }],
          namespace: deps.namespace
        })) ?? recorded;
      deps.metrics.track('subscription.imported', { provider: providerName });
      return ok({
        subscription: refreshed.subscription,
        entitlements: await withGrants(refreshed.subscription.billingAccountId, refreshed.entitlements),
        billingEvent
      });
    },
    async createGrant(input: BillFnCreateGrantRequest): Promise<BillFnGrantResponse> {
      const grantInput = readCreateGrantInput(grantDeps, input);
      // Before the expiry check, so a refused request still records events an interrupted call left unrecorded.
      await repairGrantEvents(grantDeps, input.billingAccountId);
      requireFutureExpiry(grantDeps, grantInput);
      const billingAccount = await resolveOperatorBillingAccount(deps, input);
      const grant = await insertGrant(grantDeps, billingAccount.id, grantInput);
      return ok({ grant, entitlements: await findEffectiveEntitlements(billingAccount.id) });
    },
    async revokeGrant(input: BillFnRevokeGrantRequest): Promise<BillFnGrantResponse> {
      const grant = await revokeGrant(grantDeps, input);
      return ok({ grant, entitlements: await findEffectiveEntitlements(grant.billingAccountId) });
    },
    async recomputeEntitlements(billingAccountId: string): Promise<BillFnEntitlementSnapshot | null> {
      if (typeof billingAccountId !== 'string' || billingAccountId.trim().length === 0) {
        throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'billingAccountId must be a non-empty string' });
      }
      if (!(await getBillingAccountById(deps, billingAccountId))) {
        throw createBillFnError({ code: 'BILLFN_NOT_FOUND', message: 'Billing account not found' });
      }
      const paid = await upsertEntitlements(deps, billingAccountId);
      return applyGrants(grantDeps, billingAccountId, paid);
    },
    async getEntitlements(subject: BillableSubject): Promise<BillFnEntitlementsResponse> {
      const resolved = await resolveBillingAccountReference(deps, requireSubject(subject));
      const billingAccount = await getBillingAccountById(deps, resolved.billingAccountId);
      if (!billingAccount) {
        return ok({
          billingAccount: buildVirtualBillingAccount(resolved, deps),
          entitlements: null,
          subscription: null,
          grants: []
        });
      }
      const { entitlements, grants } = await readEntitlements(billingAccount.id, true);
      const subscription = await findActiveSubscription(deps, billingAccount.id);
      const response: BillFnEntitlementsResponseData = {
        billingAccount,
        entitlements,
        subscription,
        grants: grants.map(toGrantSummary)
      };
      return ok(response);
    },
    async reserveUsage(input: BillFnReserveUsageInput) {
      assertUsageUnits(input.amount);
      const { billingAccount } = await getOrCreateBillingAccount(deps, requireSubject(input.subject));
      return usageStorage.reserve(
        { billingAccountId: billingAccount.id, resource: input.resource }, input.amount, input.idempotencyKey, input.ttlSeconds
      );
    },
    async commitUsage(reservationId: string, input?: { amount?: number } & BillFnUsageReservationOwner) {
      await usageStorage.commit(reservationId, input?.amount, await resolveReservationOwner(deps, input));
    },
    async releaseUsage(reservationId: string, input?: BillFnUsageReservationOwner) {
      await usageStorage.release(reservationId, await resolveReservationOwner(deps, input));
    },
    async recordUsage(input: BillFnRecordUsageInput) {
      assertUsageUnits(input.amount);
      const { billingAccount } = await getOrCreateBillingAccount(deps, requireSubject(input.subject));
      await usageStorage.record({ billingAccountId: billingAccount.id, resource: input.resource }, input.amount, input.idempotencyKey);
    },
    async getUsage(subject: BillableSubject, resource?: string): Promise<BillFnUsageResponse> {
      const resolved = await resolveBillingAccountReference(deps, requireSubject(subject));
      const billingAccount = await getBillingAccountById(deps, resolved.billingAccountId);
      const readEntitled = async () => billingAccount ? findEffectiveEntitlements(billingAccount.id) : null;
      // When a limit can refill, the entitlements are read after the meters.
      const refills = deps.catalog.plans.some((plan) => resource ? limitRefill(plan, resource) : plan.limitRefills);
      const early = refills ? null : await readEntitled();
      const meters = !billingAccount ? [] : resource
        ? [await usageStorage.get({ billingAccountId: billingAccount.id, resource })]
        : await usageStorage.list(billingAccount.id);
      const entitlements = refills ? await readEntitled() : early;
      const at = now();
      const usage = meters.flatMap((meter) => meter ? [{
        resource: meter.resource,
        current: shownUsage(entitlements, meter, at),
        limit: entitlements?.limits[meter.resource] ?? 0
      }] : []);
      const response: BillFnUsageResponseData = {
        billingAccount: billingAccount ?? buildVirtualBillingAccount(resolved, deps),
        usage
      };
      return ok(response);
    },
    async getUsageQuota({ subject, resource }: Pick<BillFnRecordUsageInput, 'subject' | 'resource'>): Promise<BillFnUsageQuota | null> {
      const billingAccount = await findBillingAccountForSubject(deps, requireSubject(subject));
      if (!billingAccount) {
        requireConfiguredLimit(selectUsageLimit(null, resource, resource));
        return null;
      }
      const billingAccountId = billingAccount.id;
      // Limit and rule are the same before and after the meter is read, and the
      // month does not end in between. Comparing the plan and not the meter lets a
      // busy meter answer at the first attempt. A plan that changes and changes back
      // in between goes unnoticed, and so does a hold that expires (see the docs).
      // As in a reservation, the stored spelling also finds the limit and its rule. It
      // is known after the first meter read, and both reads compared must use it.
      let name = resource;
      let before = await readUsageLimit(billingAccountId, name, resource);
      for (let attempt = 0; attempt < MAX_QUOTA_READ_ATTEMPTS; attempt += 1) {
        const since = now();
        const meter = await usageStorage.get({ billingAccountId, resource });
        const stored = meter?.resource ?? resource;
        const after = await readUsageLimit(billingAccountId, stored, resource);
        if (stored === name && after.limit === before.limit && after.refill === before.refill && samePeriod(since, now())) {
          const limit = requireConfiguredLimit(after.limit);
          if (limit === null) {
            return null;
          }
          const { current, periodStart } = countInPeriod(meter, after.refill, since);
          // Without a new start, the count belongs to the period the row already has.
          const start = after.refill && (periodStart ?? meter?.periodStart);
          return {
            billingAccountId,
            resource,
            limit,
            used: current,
            reserved: meter?.reserved ?? 0,
            refill: after.refill ?? 'never',
            period: start ? { start, end: nextCalendarMonth(start) } : null
          };
        }
        name = stored;
        before = after;
      }
      throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'The usage limit kept changing while it was read; try again' });
    },
    async handleWebhook(input: BillFnWebhookRequest): Promise<BillFnWebhookResponse> {
      const provider = requireProvider(deps, input.provider, 'parseWebhook');
      const isProcessed = async (providerEventId: string) => Boolean((await deps.db.findOne<BillFnWebhookReceipt>({
        model: TABLES.webhookReceipts,
        where: [{ field: 'id', operator: 'eq', value: buildWebhookReceiptId(input.provider, providerEventId) }],
        namespace: deps.namespace
      }))?.processedAt);
      const events = await provider.parseWebhook({
        headers: input.headers,
        rawBody: input.rawBody,
        isProcessed
      });
      let processed = 0;

      for (const event of events) {
        if (!event.signatureVerified) {
          deps.metrics.track('webhook.signature.invalid', {
            provider: input.provider
          });
          throw createBillFnError({
            code: 'BILLFN_WEBHOOK_SIGNATURE_INVALID',
            message: 'Webhook signature verification failed'
          });
        }

        const receiptId = buildWebhookReceiptId(input.provider, event.providerEventId);
        if (event.retryPaymentEvidence) {
          if (await isProcessed(event.providerEventId)) continue;
          throw createBillFnError({
            code: 'BILLFN_PROVIDER_ERROR',
            message: 'Payment evidence could not be read. Retry the webhook delivery.',
            retryable: true
          });
        }
        const receipt: BillFnWebhookReceipt = {
          id: receiptId,
          provider: input.provider,
          providerEventId: event.providerEventId,
          eventType: event.type,
          signatureVerified: event.signatureVerified,
          rawPayload: {
            raw: event.raw,
            parsed: serializeParsedWebhookEvent(event)
          },
          createdAt: toIsoString(deps.now()),
          processingJobId: null,
          processingClaimedAt: null,
          processedAt: null
        };
        let existingReceipt: BillFnWebhookReceipt | null = null;
        try {
          await deps.db.create({
            model: TABLES.webhookReceipts,
            data: receipt,
            namespace: deps.namespace
          });
        } catch (error) {
          if (!isDuplicateRecordError(error)) {
            throw error;
          }
          existingReceipt = await deps.db.findOne<BillFnWebhookReceipt>({
            model: TABLES.webhookReceipts,
            where: [{ field: 'id', operator: 'eq', value: receiptId }],
            namespace: deps.namespace
          });
          if (!existingReceipt) {
            throw error;
          }
          if (existingReceipt.processedAt) {
            continue;
          }
        }

        const jobId = validateReconciliationJobId(deps.generateId('rcj'));
        if (!(await claimWebhookReceipt(deps, receiptId, jobId))) {
          if ((await classifyRefusedWebhookClaim(deps, receiptId)) === 'retry') {
            throw reconciliationLeaseConflict('Webhook receipt is held by another runner', true);
          }
          continue;
        }

        const outcome = await withWebhookReceiptClaim(deps, receiptId, jobId, async () => {
          if (existingReceipt) {
            await updateWebhookReceiptPayload(deps, receipt, jobId, existingReceipt);
          }
          const job = await createReconciliationJobRecord({
            jobId,
            kind: 'webhook-event',
            provider: input.provider,
            providerEventId: event.providerEventId,
            payload: {
              parsedEvent: serializeParsedWebhookEvent(event)
            }
          });

          const pending: WhereClause[] = [
            { field: 'id', operator: 'eq', value: job.id },
            { field: 'status', operator: 'eq', value: 'pending' },
            { field: 'attempts', operator: 'eq', value: 0 }
          ];
          try {
            await dispatchReconciliationJob(job);
            if (deps.queue) {
              // A refused claimant can rely on this job only after the queue accepted it. A worker may
              // already have claimed the job, in which case it owns its record and we leave it alone.
              await deps.db.updateMany({
                model: TABLES.reconciliationJobs,
                where: pending,
                data: { payload: { ...job.payload, [WEBHOOK_DELIVERY_HANDOFF]: true } },
                namespace: deps.namespace
              });
            }
          } catch (error) {
            try {
              await deps.db.updateMany({
                model: TABLES.reconciliationJobs,
                where: pending,
                data: {
                  status: 'failed',
                  error: error instanceof Error ? error.message : String(error),
                  updatedAt: toIsoString(deps.now())
                },
                namespace: deps.namespace
              });
            } catch {
              trackReconciliationCleanupFailure(deps.metrics, 'run-record', job.id);
            }
            throw error;
          }
          if (!deps.queue) {
            await runReconciliationJobInternal(job.id);
          }
        });
        if (outcome.status !== 'completed') {
          throw outcome.error;
        }

        processed += 1;
      }

      const response: BillFnWebhookResponseData = {
        accepted: true,
        processed
      };
      return ok(response);
    },
    async enqueueReconciliationJob(input: BillFnEnqueueReconciliationJobRequest): Promise<BillFnReconciliationJobResponse> {
      const job = await enqueueRequestedReconciliationJob(input);
      return ok({ job });
    },
    async getReconciliationJob(input: BillFnGetReconciliationJobRequest): Promise<BillFnReconciliationJobResponse> {
      const job = await getReconciliationJobRecord(deps, input.jobId);
      if (!job) {
        throw createBillFnError({
          code: 'BILLFN_NOT_FOUND',
          message: 'Reconciliation job not found'
        });
      }
      return ok({ job });
    },
    async runReconciliationJob(input: BillFnRunReconciliationJobRequest): Promise<BillFnReconciliationJobResponse> {
      const job = await runReconciliationJobInternal(input.jobId);
      return ok({ job });
    },
    /** Whether a subscription, checkout session or replaced-reference row here holds the provider reference. */
    async ownsProviderReference(provider: BillingProviderName, reference: string): Promise<boolean> {
      return ownsProviderReference(deps, provider, reference);
    },
    async dispatchEvents(input?: BillFnDispatchEventsRequest) {
      const result = await deps.lifecycle.dispatch(input);
      try {
        await usageStorage.cleanup();
      } catch (error) {
        deps.metrics.track('usage.cleanup_failed', { error: error instanceof Error ? error.name : 'unknown' });
      }
      return result;
    },
    listEvents: deps.lifecycle.list,
    subscriptionProvider,
    quotaProvider
  };
  return {
    service: deliveringLifecycleEvents(deps.lifecycle, service),
    now,
    metrics,
    enqueueReconciliationJob: (input: BillFnEnqueueReconciliationJobRequest, delayMs?: number) =>
      deps.lifecycle.deliverAfter(() => enqueueRequestedReconciliationJob(input, delayMs)),
    runReconciliationJob: (
      jobId: string, onLeaseRenewed?: ReconciliationLeaseGuard, onFailureRecorded?: (failure: RecordedReconciliationFailure) => void
    ) =>
      deps.lifecycle.deliverAfter(() => runReconciliationJobInternal(jobId, onLeaseRenewed, onFailureRecorded, true)),
    recordWebhookRetryDisposition,
    exhaustedWebhookRetry,
    finishWebhookDeliveryCap,
    finishWebhookDeadLetter,
    retainContendedWebhookRetry
  };
}

/**
 * Wraps each of the service's methods, and those of the provider objects it holds, so that once a call settles
 * the lifecycle events it recorded are delivered (see `deliverAfter`). A delivery failure never fails the call:
 * the event stays in the outbox for a later dispatch.
 */
function deliveringLifecycleEvents<T extends object>(lifecycle: LifecycleEvents, target: T): T {
  return Object.fromEntries(Object.entries(target).map(([key, value]) => [key, deliveringMember(lifecycle, value)])) as T;
}

/** A method delivers once its call settles, a plain object of methods is wrapped in turn, and any other value is kept. */
function deliveringMember(lifecycle: LifecycleEvents, value: unknown): unknown {
  if (typeof value === 'function') {
    return (...args: unknown[]) => lifecycle.deliverAfter(async () => (value as (...args: unknown[]) => unknown)(...args));
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return deliveringLifecycleEvents(lifecycle, value);
  }
  return value;
}

/** Thrown inside a transaction to roll back a write that lost its ordering race. */
const LOST_WRITE = Symbol('billfn.lostWrite');

/**
 * What a write without transactions adds to its row update: the `lifecycleEventIds` marker naming the events it
 * causes, and a condition that the marker it replaces is still the one it read.
 */
type LifecycleMarker = { where: WhereClause[]; data: { lifecycleEventIds?: string } };
const NO_LIFECYCLE_MARKER: LifecycleMarker = { where: [], data: {} };

/**
 * Applies a state write together with the lifecycle events it causes, so a committed write always has its
 * events and a write that does not apply has none. Where the adapter supports transactions both commit in one,
 * and a write that loses its race (`write` returns false) or fails records none. Without transactions the events
 * are first staged, so no dispatcher delivers them yet, and the write stores their ids on its row in the same
 * single-row update; once it applied they become pending. A write that failed (perhaps after it applied), lost
 * its race or was stopped leaves them staged: a dispatch after the stage lapsed delivers each only while its row
 * names it. Before a write replaces a marker it makes the events that marker names pending, as the row proves
 * their write applied, and its update applies only over the marker it read. An event's id derives from the
 * change it reports, so a retry of the write, also after a lost race, records the same id. Returns whether
 * `write` applied.
 */
async function writeWithLifecycleEvents(
  deps: ServiceDeps,
  events: LifecycleEventInput[],
  previous: { lifecycleEventIds?: string | null } | null,
  write: (db: Adapter, marker: LifecycleMarker) => Promise<boolean>
): Promise<boolean> {
  if (events.length === 0 || !deps.lifecycle.enabled) {
    return write(deps.db, NO_LIFECYCLE_MARKER);
  }
  if (!deps.db.capabilities.transactions.supported) {
    await deps.lifecycle.promote(previous?.lifecycleEventIds?.split(' ') ?? []);
    await deps.lifecycle.stage(events);
    const applied = await write(deps.db, {
      where: [{ field: 'lifecycleEventIds', operator: 'eq', value: previous?.lifecycleEventIds ?? null }],
      data: { lifecycleEventIds: events.map((event) => event.id).join(' ') }
    });
    if (applied) {
      // Events left staged by a failure here are settled by a later dispatch.
      await deps.lifecycle.confirm(events).catch(() => deps.metrics.track('event.stage_unsettled', {}));
    }
    return applied;
  }
  try {
    return await deps.db.transaction(async (transaction) => {
      const db = transaction as unknown as Adapter;
      if (!(await write(db, NO_LIFECYCLE_MARKER))) {
        throw LOST_WRITE;
      }
      await deps.lifecycle.record(events, db);
      return true;
    });
  } catch (error) {
    if (error === LOST_WRITE) {
      return false;
    }
    throw error;
  }
}

const RECONCILIATION_QUEUE = 'billfn-reconciliation';

function hasErrorCode(error: unknown, code: string): boolean {
  return (error as { code?: unknown } | null)?.code === code;
}

function isQueueLeaseLost(error: unknown): boolean {
  return hasErrorCode(error, 'FLOWFN_QUEUE_JOB_NOT_LEASED');
}

export function createBillFnReconciliationWorker(config: BillFnConfig) {
  const {
    enqueueReconciliationJob, now, metrics, runReconciliationJob, recordWebhookRetryDisposition, exhaustedWebhookRetry,
    finishWebhookDeliveryCap, finishWebhookDeadLetter, retainContendedWebhookRetry
  } = createBillFnServiceWithInternals(config);
  const queue = config.queue;

  async function enqueueQueuedJob(job: BillFnQueuedJob, delayMs?: number) {
    const enqueued = await enqueueReconciliationJob({
      kind: job.type,
      provider: 'provider' in job ? job.provider : undefined,
      billingAccountId: 'billingAccountId' in job ? job.billingAccountId : undefined,
      subscriptionId: 'subscriptionId' in job ? job.subscriptionId : undefined,
      providerEventId: 'providerEventId' in job ? job.providerEventId : undefined,
      cursor: 'cursor' in job ? job.cursor : undefined
    }, delayMs);
    return enqueued.id;
  }

  return {
    async run(job: BillFnQueuedJob) {
      const jobId = job.jobId || await enqueueQueuedJob(job);
      return runReconciliationJob(jobId);
    },
    async runNext() {
      if (!queue) {
        return null;
      }
      const claimed = await queue.claim(RECONCILIATION_QUEUE, { leaseMs: RECONCILIATION_JOB_CLAIM_LEASE_MS });
      if (!claimed) {
        return null;
      }
      const fence = { attempt: claimed.attempt };
      // Every renewal of the job's processing lease also extends the queue
      // lease, so the message stays leased at least as long as the job is.
      const holdsQueueLease = async () => {
        try {
          await queue.extendLease(claimed.id, RECONCILIATION_JOB_CLAIM_LEASE_MS, fence);
          return true;
        } catch (error) {
          // Another worker reclaimed the message; it retries until this run ends.
          if (!isQueueLeaseLost(error)) {
            throw error;
          }
          return false;
        }
      };
      const extendQueueLease = async () => {
        await holdsQueueLease();
      };

      // A redelivered message of a job marked spent before its dead-lettering was interrupted: dead-lettered without
      // running. Its job record is returned, not null, which would read as an empty queue.
      const webhookJobId =
        (claimed.payload.type === 'webhook-event' || claimed.payload.type === 'webhook-replay') && claimed.payload.jobId
          ? claimed.payload.jobId
          : undefined;
      const atWebhookDeliveryCap = Boolean(webhookJobId) && claimed.attempt >= WEBHOOK_EVENT_MAX_QUEUE_ATTEMPTS;
      const retryMessage = (reason: string, delayMs: number) =>
        queue.fail(claimed.id, { retryAt: now().getTime() + delayMs, reason, ...fence });
      const spent = webhookJobId
        ? await exhaustedWebhookRetry(webhookJobId).catch(async (lookupError: unknown) => {
            if (atWebhookDeliveryCap) {
              trackReconciliationCleanupFailure(metrics, 'retry-record', webhookJobId);
              const reason = (lookupError instanceof Error && lookupError.message) || 'webhook retry lookup failed';
              await retryMessage(reason, RECONCILIATION_JOB_CLAIM_LEASE_MS).catch((queueError: unknown) => {
                if (!isQueueLeaseLost(queueError)) {
                  trackReconciliationCleanupFailure(metrics, 'retry-record', webhookJobId);
                }
              });
            }
            throw lookupError;
          })
        : null;
      if (spent) {
        await queue.fail(claimed.id, { deadLetter: true, reason: 'Webhook event retry is exhausted', ...fence });
        return spent;
      }
      let result: BillFnReconciliationJob | null;
      let jobId: string | undefined;
      let failure: RecordedReconciliationFailure | undefined;
      try {
        // A legacy replay without a job ID runs now. Its durable follow-up must wait out the settlement delay.
        const followUpDelay = claimed.payload.type === 'webhook-replay' ? REFUND_SETTLEMENT_RETRY_MS : undefined;
        jobId = claimed.payload.jobId || await enqueueQueuedJob(claimed.payload, followUpDelay);
        result = await runReconciliationJob(jobId, extendQueueLease, (recorded) => { failure = recorded; });
      } catch (error) {
        // The queue rejects an empty dead-letter reason, which would mask the run's error.
        const reason =
          (error instanceof Error ? error.message || error.name : String(error)) || 'reconciliation run failed';
        const leaseConflict = isReconciliationLeaseConflict(error);
        const contended = isRefundSettlementContended(error);
        const settlementRetry = isRefundSettlementDeferred(error) || contended;
        const webhookRetry = settlementRetry || leaseConflict;
        try {
          if (isProductiveReplayBound(error)) {
            // A replay that finished events before its bound continues in a fresh message, so a long
            // backlog never uses up the lease-conflict budget; one that finished none counts against it.
            await queue.enqueue(RECONCILIATION_QUEUE, claimed.payload);
            await queue.ack(claimed.id, fence);
          } else if (
            (webhookRetry || isWindowReadFailure(error)) && claimed.payload.type === 'webhook-replay' && !claimed.payload.jobId && jobId
          ) {
            // The enqueued replay with a job ID owns the retries. Redelivering the original would create another job.
            await queue.ack(claimed.id, fence);
          } else if (webhookJobId && (webhookRetry || (atWebhookDeliveryCap && isTerminalWebhookJobFailure(error)))) {
            // A capped delivery must settle the job's retry state before it can discard its message.
            const canDiscard = (atWebhookDeliveryCap || !contended) && await (atWebhookDeliveryCap
              ? finishWebhookDeliveryCap(webhookJobId, error, failure, holdsQueueLease)
              : recordWebhookRetryDisposition(webhookJobId, error, 'retry-budget', failure)).catch(() => {
              if (!atWebhookDeliveryCap) trackReconciliationCleanupFailure(metrics, 'retry-record', webhookJobId);
              return false;
            });
            if (canDiscard) {
              await queue.fail(claimed.id, { deadLetter: true, reason, ...fence });
            } else {
              if (atWebhookDeliveryCap) trackReconciliationCleanupFailure(metrics, 'retry-record', webhookJobId);
              if (contended && !atWebhookDeliveryCap) {
                // Make the retry discoverable if a subsequent backfill runs without a queue.
                await retainContendedWebhookRetry(webhookJobId, failure).catch(() =>
                  trackReconciliationCleanupFailure(metrics, 'retry-record', webhookJobId)
                );
              }
              const delayMs = settlementRetry ? REFUND_SETTLEMENT_RETRY_MS : RECONCILIATION_JOB_CLAIM_LEASE_MS;
              await retryMessage(reason, delayMs);
            }
          } else if (
            (isWindowReadFailure(error) && claimed.attempt < WEBHOOK_EVENT_MAX_QUEUE_ATTEMPTS) ||
            (leaseConflict && claimed.attempt < RECONCILIATION_QUEUE_MAX_LEASE_CONFLICT_ATTEMPTS)
          ) {
            // Retry an unread mutation window or wait for a competing runner's lease.
            await queue.fail(claimed.id, {
              retryAt: now().getTime() + RECONCILIATION_JOB_CLAIM_LEASE_MS,
              reason,
              ...fence
            });
          } else {
            if (!webhookJobId && claimed.payload.type === 'webhook-replay' && jobId && failure) {
              // A legacy replay's queued follow-up carries the job it created, so stop that job. If the write fails,
              // the follow-up runs it again, as any retry would. Retrying this message would create another job.
              const legacyJobId = jobId;
              await recordWebhookRetryDisposition(legacyJobId, error, 'dead-letter', failure).catch(() =>
                trackReconciliationCleanupFailure(metrics, 'retry-record', legacyJobId)
              );
            }
            const canDeadLetter = !webhookJobId || await finishWebhookDeadLetter(webhookJobId, error, failure).catch(() => false);
            if (canDeadLetter) {
              await queue.fail(claimed.id, { deadLetter: true, reason, ...fence });
            } else {
              // A backfill redispatches a stale queued retry, so this message keeps the job until its marker moves.
              trackReconciliationCleanupFailure(metrics, 'retry-record', webhookJobId);
              await retryMessage(reason, RECONCILIATION_JOB_CLAIM_LEASE_MS);
            }
          }
        } catch (queueError) {
          // A lost lease means another worker owns the message; report the run's own error.
          if (!isQueueLeaseLost(queueError)) {
            throw queueError;
          }
        }
        throw error;
      }

      try {
        await queue.ack(claimed.id, fence);
      } catch (error) {
        // The run finished; a worker that reclaimed the message finds the job done and acks it.
        if (!isQueueLeaseLost(error)) {
          throw error;
        }
      }
      return result;
    }
  };
}

async function processReconciliationJob(
  deps: ServiceDeps,
  job: BillFnReconciliationJob,
  assertLease: ReconciliationLeaseGuard,
  retryDeferredEvent: (provider: BillingProviderName, providerEventId: string) => Promise<unknown>,
  runDeferredRetries: (provider: BillingProviderName) => Promise<void>
) {
  switch (job.kind) {
    case 'webhook-event':
    case 'webhook-replay': {
      if (!job.provider || !job.providerEventId) {
        throw terminalWebhookJobFailure('BILLFN_VALIDATION_ERROR', 'Webhook reconciliation requires provider and providerEventId');
      }
      const receipt = await deps.db.findOne<BillFnWebhookReceipt>({
        model: TABLES.webhookReceipts,
        where: [
          { field: 'provider', operator: 'eq', value: job.provider },
          { field: 'providerEventId', operator: 'eq', value: job.providerEventId }
        ],
        namespace: deps.namespace
      });
      if (!receipt) {
        throw terminalWebhookJobFailure('BILLFN_NOT_FOUND', 'Webhook receipt not found');
      }
      if (receipt.processedAt && job.kind === 'webhook-event') {
        return;
      }
      await assertLease();
      const receiptClaimId = buildReconciliationReceiptClaimId(job);
      const allowProcessed = job.kind === 'webhook-replay';
      const claimedReceipt = await claimWebhookReceipt(deps, receipt.id, receiptClaimId, {
        allowProcessed,
        currentOwnerId: job.kind === 'webhook-event' ? job.id : undefined
      }).catch(async (error: unknown) => {
        // The claim may have been written before the store failed to answer. Release only this attempt's claim.
        await releaseWebhookReceiptClaim(deps, receipt.id, receiptClaimId, { allowProcessed }).catch(() =>
          trackReconciliationCleanupFailure(deps.metrics, 'receipt-release', receipt.id)
        );
        throw error;
      });
      if (!claimedReceipt) {
        if (job.kind === 'webhook-event' && (await classifyRefusedWebhookClaim(deps, receipt.id)) !== 'retry') {
          return;
        }
        throw reconciliationLeaseConflict('Webhook receipt is held by another runner', true);
      }
      const provider = job.provider;
      const outcome = await withWebhookReceiptClaim(deps, receipt.id, receiptClaimId, async () => {
        const parsed = deserializeParsedWebhookEvent(asRecord(receipt.rawPayload)?.parsed);
        let deferred: unknown = null;
        if (parsed?.refund) {
          await assertLease();
          deferred = await settleRefundOrDefer(deps, provider, parsed, receipt.createdAt);
        }
        if (parsed?.billingState) {
          await assertLease();
          await processParsedWebhookEvent(deps, provider, { ...parsed, receivedAt: parsed.receivedAt ?? receipt.createdAt });
        }
        if (deferred) {
          throw deferred;
        }
        await assertLease();
        await finalizeWebhookReceipt(deps, receipt.id, receiptClaimId, 'Webhook receipt processing lease was lost before finalization');
      }, { allowProcessed: job.kind === 'webhook-replay' });
      if (outcome.status !== 'completed') {
        throw outcome.error;
      }
      return;
    }
    case 'subscription-sync': {
      if (!job.subscriptionId) {
        throw createBillFnError({
          code: 'BILLFN_VALIDATION_ERROR',
          message: 'Subscription sync job requires subscriptionId'
        });
      }
      const candidatePriceId = readString(job.payload ?? {}, 'candidatePriceId');
      await syncSubscriptionByIdForJob(deps, job.subscriptionId, assertLease, candidatePriceId, readString(job.payload ?? {}, 'eventChargeId'));
      return;
    }
    case 'account-scan': {
      if (!job.billingAccountId) {
        throw createBillFnError({
          code: 'BILLFN_VALIDATION_ERROR',
          message: 'Account scan job requires billingAccountId'
        });
      }
      const where: WhereClause[] = [{ field: 'billingAccountId', operator: 'eq', value: job.billingAccountId }];
      if (job.provider) {
        where.push({ field: 'provider', operator: 'eq', value: job.provider });
      }
      const subscriptions = await deps.db.findMany<BillFnSubscription>({
        model: TABLES.subscriptions,
        where,
        orderBy: [{ field: 'updatedAt', direction: 'desc' }],
        namespace: deps.namespace
      });
      for (const subscription of subscriptions) {
        if (!isSameAccountId(job.billingAccountId, subscription.billingAccountId)) continue;
        await syncSubscriptionByIdForJob(deps, subscription.id, assertLease);
      }
      return;
    }
    case 'lifecycle-events': {
      // Dispatch runs first, so no other step can stop or delay delivery and the 24h failed marking. The lease is
      // renewed before each delivery, sweep page and repair write, so a job whose lease lapsed stops.
      await deps.lifecycle.dispatch({}, assertLease);
      // The expiry sweeps, each resuming after the grants earlier runs finished and reading a bounded number per run,
      // and the bounded repair of grant changes whose events a failed write or a stop left unrecorded, which reads
      // only those flagged grants. A failed step is left to the next run; a lost lease ends the run.
      let leaseError: { error: unknown } | undefined;
      const guard = () =>
        assertLease().catch((error: unknown) => {
          leaseError = { error };
          throw error;
        });
      const steps = { expiry: deps.lifecycle.recordGrantExpiry, repair: deps.repairPendingGrantEvents };
      for (const [type, step] of Object.entries(steps)) {
        try {
          await step?.(guard);
        } catch {
          if (leaseError) {
            throw leaseError.error;
          }
          deps.metrics.track('grant.event_deferred', { type });
        }
      }
      try {
        await expireAccessTerms(deps, guard);
      } catch {
        if (leaseError) {
          throw leaseError.error;
        }
        deps.metrics.track('access_term.expiry_deferred');
      }
      try {
        await createUsageStorage({ ...deps, isDuplicateRecordError }).cleanup(guard);
      } catch (error) {
        if (leaseError) {
          throw leaseError.error;
        }
        deps.metrics.track('usage.cleanup_failed', { error: error instanceof Error ? error.name : 'unknown' });
      }
      // Delivers what the steps recorded in this run; a later run delivers it otherwise.
      await deps.lifecycle.dispatch({}, assertLease);
      return;
    }
    case 'notification-history-backfill': {
      if (!job.provider) {
        throw createBillFnError({
          code: 'BILLFN_VALIDATION_ERROR',
          message: 'Notification history backfill requires provider'
        });
      }
      const provider = requireProvider(deps, job.provider, 'fetchNotificationHistory');
      await runDeferredRetries(job.provider);
      const cursorKey = 'default';
      const cursorRecord = await findReconciliationCursor(deps, job.provider, cursorKey);
      const history = await provider.fetchNotificationHistory({
        cursor: job.cursor ?? cursorRecord?.cursor,
        limit: 20
      } satisfies BillFnFetchNotificationHistoryInput);
      await assertLease();
      const receiptClaimId = buildReconciliationReceiptClaimId(job);

      for (const event of history.events) {
        await assertLease();
        const receiptId = buildWebhookReceiptId(job.provider, event.providerEventId);
        const receipt: BillFnWebhookReceipt = {
          id: receiptId,
          provider: job.provider,
          providerEventId: event.providerEventId,
          eventType: event.type,
          signatureVerified: event.signatureVerified,
          rawPayload: {
            raw: event.raw,
            parsed: serializeParsedWebhookEvent(event)
          },
          createdAt: toIsoString(deps.now()),
          processingJobId: null,
          processingClaimedAt: null,
          processedAt: null
        };
        if (!event.signatureVerified) {
          throw createBillFnError({
            code: 'BILLFN_WEBHOOK_SIGNATURE_INVALID',
            message: 'Notification history event signature verification failed'
          });
        }
        let existingReceipt = await deps.db.findOne<BillFnWebhookReceipt>({
          model: TABLES.webhookReceipts,
          where: [{ field: 'id', operator: 'eq', value: receiptId }],
          namespace: deps.namespace
        });
        if (existingReceipt?.processedAt) {
          continue;
        }
        if (!existingReceipt) {
          try {
            await deps.db.create({
              model: TABLES.webhookReceipts,
              data: receipt,
              namespace: deps.namespace
            });
          } catch (error) {
            if (!isDuplicateRecordError(error)) {
              throw error;
            }
            existingReceipt = await deps.db.findOne<BillFnWebhookReceipt>({
              model: TABLES.webhookReceipts,
              where: [{ field: 'id', operator: 'eq', value: receiptId }],
              namespace: deps.namespace
            });
            if (!existingReceipt) {
              throw error;
            }
            if (existingReceipt.processedAt) {
              continue;
            }
          }
        }
        if (!(await claimWebhookReceipt(deps, receiptId, receiptClaimId))) {
          if ((await classifyRefusedWebhookClaim(deps, receiptId)) === 'retry') {
            // The cursor can move on once this event has its own retry.
            await retryDeferredEvent(job.provider, event.providerEventId);
          }
          continue;
        }
        const outcome = await withWebhookReceiptClaim(deps, receiptId, receiptClaimId, async () => {
          const newStateAt = await updateWebhookReceiptPayload(deps, receipt, receiptClaimId, existingReceipt);
          let deferred: unknown = null;
          try {
            await assertLease();
            deferred = await settleRefundOrDefer(deps, receipt.provider, event, (existingReceipt ?? receipt).createdAt);
            await processParsedWebhookEvent(deps, receipt.provider, { ...event, receivedAt: newStateAt ?? (existingReceipt ?? receipt).createdAt });
          } catch (error) {
            if (!isBillFnNotFoundError(error)) {
              throw error;
            }
            deps.metrics.track('reconciliation.event.skipped', {
              provider: receipt.provider,
              providerEventId: event.providerEventId,
              reason: 'billing_account_not_found'
            });
          }
          if (deferred) {
            throw deferred;
          }
          await assertLease();
          await finalizeWebhookReceipt(deps, receiptId, receiptClaimId, 'Notification history receipt claim changed before processing completed');
        });
        if (outcome.status === 'failed') {
          throw outcome.error;
        }
        if (outcome.status === 'deferred') {
          deps.metrics.track('reconciliation.event.skipped', {
            provider: job.provider,
            providerEventId: event.providerEventId,
            reason: outcome.error.details?.reason
          });
          // Schedule before the cursor moves past the event, even if receipt release failed.
          await retryDeferredEvent(job.provider, event.providerEventId);
        }
      }

      await assertLease();
      await upsertReconciliationCursor(deps, {
        provider: job.provider,
        cursorKey,
        cursor: history.nextCursor,
        metadata: {
          jobId: job.id
        }
      });
      return;
    }
  }
}

async function syncSubscriptionByIdForJob(
  deps: ServiceDeps,
  subscriptionId: string,
  assertLease: ReconciliationLeaseGuard,
  candidatePriceId?: string | null,
  eventChargeId?: string | null
) {
  const subscription = await getSubscriptionById(deps, subscriptionId);
  if (!subscription || isImportPending(subscription)) {
    return;
  }
  const billingAccount = await getBillingAccountById(deps, subscription.billingAccountId);
  if (!billingAccount) {
    return;
  }
  const candidate = candidatePriceId
    ? findCatalogPriceReference(deps.catalog, subscription.provider, [candidatePriceId])
    : null;
  const window = readMutationStartedAt(subscription);
  try {
    const live = await fetchLiveSubscription(deps, subscription, candidate ?? undefined, eventChargeId ?? undefined);
    if (window && (!live || (!live.price && live.chargeUnconfirmed))) {
      throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Provider did not confirm the state covered by the mutation window' });
    }
    if (!live) return;
    await assertLease();
    await applyLiveProviderState(deps, { billingAccount, subscription, ...live });
    if (window && !live.price) {
      const current = await getSubscriptionById(deps, subscription.id);
      if (current && readMutationStartedAt(current) === window) {
        throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'The linked read did not settle the mutation window' });
      }
    }
  } catch (error) {
    if (!window || isReconciliationLeaseConflict(error)) throw error;
    // A sync queued before retirement can still own reconciliation for an open window.
    throw windowReadFailed(error);
  }
}

/**
 * Reads the subscription from the provider for its stored plan and price. If
 * that read fails or returns no state and `candidate` names another catalog
 * price, it reads for that price (a provider such as Apple reads only the live
 * product); such a read counts only when the state it returns names a catalog
 * price (`providerProductId` or the raw record), whatever the stored read's
 * failure was, else it counts as failed. The catalog price the live record
 * names is the selection applied. Returns null when every read returned no
 * state, and otherwise throws the first failure. After retirement, an opted-in
 * provider reads the linked reference. Its result can only reduce access.
 */
async function fetchLiveSubscription(
  deps: ServiceDeps,
  subscription: BillFnSubscription,
  candidate?: CatalogSelection,
  eventChargeId?: string,
  revocationNotice?: BillFnRevocationNotice
) {
  const plan = deps.catalog.plans.find((entry) => entry.planKey === subscription.planKey);
  const price = plan?.prices.find((entry) => entry.priceId === subscription.priceId && entry.provider === subscription.provider);
  if (!plan || !price) {
    const provider = deps.providers[subscription.provider];
    if (!provider?.capabilities.syncLinkedSubscription || !provider.fetchLinkedSubscription) {
      if (!plan) requirePlan(deps.catalog, subscription.planKey);
      throw catalogPriceNotFound(subscription.priceId);
    }
    const liveStateObservedAt = toIsoString(deps.now());
    const state = await provider.fetchLinkedSubscription({
      subscription, priceKind: storedPriceKind(subscription), ...(revocationNotice ? { revocationNotice } : {})
    });
    const lookupReference = subscription.providerSubscriptionId ? 'providerSubscriptionId' : 'providerChargeId';
    if (!state || !matchesProviderStateReference(subscription, state, lookupReference)) {
      throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Provider did not confirm the linked subscription reference' });
    }
    const checkCharge = appleReadRequiresCharge(subscription, state);
    // The charge a signed notice names, when it is not the stored one, is confirmed by a read that returns it.
    const namedCharge = Boolean(eventChargeId) && eventChargeId !== subscription.providerChargeId && state.providerChargeId === eventChargeId;
    const chargeUnconfirmed = checkCharge && !matchesProviderStateReference(subscription, state, 'providerChargeId') && !namedCharge;
    const requiredReference = checkCharge && !chargeUnconfirmed && !namedCharge
      ? 'providerChargeId' as const
      : lookupReference;
    return { price: undefined, state, liveStateObservedAt, requiredReference, chargeUnconfirmed } as const;
  }
  const stored: CatalogSelection = { plan, price };
  const provider = requireProvider(deps, subscription.provider, 'fetchSubscription');
  const selections = candidate?.price.priceId && candidate.price.priceId !== stored.price.priceId ? [stored, candidate] : [stored];
  const failures: unknown[] = [];
  for (const selection of selections) {
    const liveStateObservedAt = toIsoString(deps.now());
    try {
      const state = await provider.fetchSubscription({
        subscription, plan: selection.plan, price: selection.price, ...(revocationNotice ? { revocationNotice } : {})
      });
      const resolvePlanReference = ordersSubscriptionFacts(subscription.provider) ? resolveNamedPlan : resolveProviderEventPriceReference;
      const live = state
        ? await resolvePlanReference(deps, subscription.provider, { type: 'subscription.read', billingState: state }, subscription)
        : null;
      // A read for another price counts only when the provider confirms that price.
      if (state && (live || selection === stored)) {
        // The charge a signed notice names, or a renewal whose period runs later than the stored one, replaces the stored charge.
        const otherCharge = state.providerChargeId !== subscription.providerChargeId;
        const verifiedRenewal = otherCharge && Boolean(state.providerChargeId) && matchesProviderStateReference(subscription, state, 'providerSubscriptionId') && (
          (Boolean(eventChargeId) && state.providerChargeId === eventChargeId) ||
          (!reducesAccess(state) && Date.parse(state.currentPeriodEnd ?? '') > Date.parse(subscription.currentPeriodEnd ?? ''))
        );
        const requiredReference = readMutationStartedAt(subscription) && !verifiedRenewal && appleReadRequiresCharge(subscription, state)
          ? 'providerChargeId' as const
          : undefined;
        if (requiredReference && (
          !matchesProviderStateReference(subscription, state, requiredReference) ||
          !matchesProviderStateReference(subscription, state, 'providerSubscriptionId')
        )) {
          throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Provider did not confirm the current charge state' });
        }
        return { ...(live ?? selection), namesPlan: Boolean(live), state, liveStateObservedAt, requiredReference };
      }
      if (state) {
        failures.push(
          createBillFnError({
            code: 'BILLFN_PROVIDER_ERROR',
            message: 'The live provider record does not confirm the requested catalog price'
          })
        );
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
  return null;
}

async function getOrCreateBillingAccount(
  deps: ServiceDeps,
  subject: BillableSubject
): Promise<{ billingAccount: BillFnBillingAccount; existed: boolean }> {
  const resolved = await resolveBillingAccountReference(deps, subject);
  const existing = await deps.db.findOne<BillFnBillingAccount>({
    model: TABLES.billingAccounts,
    where: [{ field: 'id', operator: 'eq', value: resolved.billingAccountId }],
    namespace: deps.namespace
  });
  if (existing) {
    refuseOtherSpelling(resolved.billingAccountId, existing);
    return {
      billingAccount: existing,
      existed: true
    };
  }

  const timestamp = toIsoString(deps.now());
  const created: BillFnBillingAccount = {
    id: resolved.billingAccountId,
    ownerType: resolved.ownerType,
    ownerId: resolved.ownerId,
    createdAt: timestamp,
    updatedAt: timestamp
  };

  try {
    await deps.db.create({
      model: TABLES.billingAccounts,
      data: created,
      namespace: deps.namespace
    });
  } catch (error) {
    if (!isDuplicateRecordError(error)) {
      throw error;
    }
    const duplicate = await deps.db.findOne<BillFnBillingAccount>({
      model: TABLES.billingAccounts,
      where: [{ field: 'id', operator: 'eq', value: resolved.billingAccountId }],
      namespace: deps.namespace
    });
    if (duplicate) {
      refuseOtherSpelling(resolved.billingAccountId, duplicate);
      return {
        billingAccount: duplicate,
        existed: true
      };
    }
    throw error;
  }

  return {
    billingAccount: created,
    existed: false
  };
}

/** Creating the account would add a second row that the database treats as the first, so nothing is written. */
function refuseOtherSpelling(billingAccountId: string, found: BillFnBillingAccount) {
  if (!isSameAccountId(billingAccountId, found.id)) {
    throw createBillFnError({
      code: 'BILLFN_CONFLICT',
      message: 'The database treats the billing account ID as equal to the ID of another account'
    });
  }
}

async function resolveBillingAccountReference(deps: ServiceDeps, subject: BillableSubject) {
  const resolved = await deps.resolveBillingAccount.resolve(subject);
  if (!resolved) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: 'Unable to resolve a billing account from the provided subject'
    });
  }
  return resolved;
}

/** Resolves the account as `reserveUsage` does, without reading or creating it. */
async function resolveReservationOwner(deps: ServiceDeps, input: BillFnUsageReservationOwner | undefined) {
  // A field that is there but undefined is refused below, so a missing value never settles for anybody.
  if (!input || Object(input) !== input || !('subject' in input || 'resource' in input)) {
    return undefined;
  }
  const { subject, resource } = input;
  if (typeof resource !== 'string' || !resource) {
    throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'subject and resource must be given together' });
  }
  const { billingAccountId } = await resolveBillingAccountReference(deps, requireSubject(subject));
  return { billingAccountId, resource };
}

async function findBillingAccountForSubject(deps: ServiceDeps, subject: BillableSubject) {
  const resolved = await resolveBillingAccountReference(deps, subject);
  return getBillingAccountById(deps, resolved.billingAccountId);
}

function buildVirtualBillingAccount(
  resolved: Awaited<ReturnType<BillingAccountResolver['resolve']>> extends infer T ? Exclude<T, null> : never,
  deps: ServiceDeps
): BillFnBillingAccount {
  const timestamp = toIsoString(deps.now());
  return {
    id: resolved.billingAccountId,
    ownerType: resolved.ownerType,
    ownerId: resolved.ownerId,
    metadata: {
      virtual: true
    },
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function requirePlan(catalog: BillFnCatalog, planKey: string) {
  const plan = resolvePlan(catalog, planKey);
  if (!plan) {
    throw createBillFnError({
      code: 'BILLFN_NOT_FOUND',
      message: `Plan not found: ${planKey}`
    });
  }
  return plan;
}

function requirePrice(
  plan: ReturnType<typeof requirePlan>,
  provider: BillingProviderName,
  interval: BillFnPriceDefinition['interval'] | undefined
) {
  const price = resolvePrice(plan, provider, interval);
  if (!price) {
    throw createBillFnError({
      code: 'BILLFN_CATALOG_PRICE_NOT_FOUND',
      message: `No configured price for ${plan.planKey} on ${provider}${interval ? ` (${interval})` : ''}`
    });
  }
  return price;
}

/**
 * The checkout's price: the requested `priceId`, which must be a price of the
 * plan for the requested provider and interval, or the plan's default price.
 */
function requireCheckoutPrice(
  plan: ReturnType<typeof requirePlan>,
  input: Pick<BillFnCheckoutCreateRequest, 'provider' | 'interval' | 'priceId'>
) {
  if (input.priceId === undefined) {
    return requirePrice(plan, input.provider, input.interval);
  }
  if (typeof input.priceId !== 'string' || input.priceId.trim() === '') {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: 'priceId must be a non-empty string'
    });
  }
  const price = plan.prices.find((candidate) => candidate.priceId === input.priceId);
  if (!price || price.provider !== input.provider || (input.interval !== undefined && price.interval !== input.interval)) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: `Price ${input.priceId} is not a ${input.provider}${input.interval ? ` ${input.interval}` : ''} price of plan ${plan.planKey}`,
      details: {
        priceId: input.priceId,
        planKey: plan.planKey,
        provider: input.provider,
        ...(input.interval !== undefined ? { interval: input.interval } : {})
      }
    });
  }
  return price;
}

/**
 * Copies a catalog price. Every defined field is read by name, because a spread alone drops inherited and
 * non-enumerable ones, such as an `eligibility` getter on a price class. The type makes a new field an error here.
 */
function copyPrice(price: BillFnPriceDefinition): BillFnPriceDefinition {
  const fields: { [Field in keyof Required<BillFnPriceDefinition>]: BillFnPriceDefinition[Field] } = {
    priceId: price.priceId,
    provider: price.provider,
    providerProductId: price.providerProductId,
    displayName: price.displayName,
    currency: price.currency,
    amount: price.amount,
    kind: price.kind,
    interval: price.interval,
    accessTerm: price.accessTerm,
    trialDays: price.trialDays,
    eligibility: price.eligibility,
    metadata: price.metadata
  };
  return { ...price, ...fields };
}

/** Rejects a price with an `eligibility` tag unless the host hook approves it for the billing account. */
async function requirePriceEligible(
  deps: ServiceDeps,
  billingAccountId: string,
  plan: ReturnType<typeof requirePlan>,
  price: BillFnPriceDefinition
) {
  if (!isRestrictedPrice(price)) {
    return;
  }
  const eligible = deps.isPriceEligible
    ? (await deps.isPriceEligible({ billingAccountId, planKey: plan.planKey, price })) === true
    : false;
  if (!eligible) {
    throw createBillFnError({
      code: 'BILLFN_PRICE_NOT_ELIGIBLE',
      message: `Price ${price.priceId} is not available to this billing account`,
      details: {
        priceId: price.priceId,
        planKey: plan.planKey,
        eligibility: price.eligibility
      }
    });
  }
}

function requirePriceById(plan: ReturnType<typeof requirePlan>, priceId: string, provider?: BillingProviderName) {
  const price = plan.prices.find((candidate) => candidate.priceId === priceId && (!provider || candidate.provider === provider));
  if (!price) {
    throw catalogPriceNotFound(priceId);
  }
  return price;
}

function catalogPriceNotFound(priceId: string) {
  return createBillFnError({
    code: 'BILLFN_CATALOG_PRICE_NOT_FOUND',
    message: `No configured price found for ${priceId}`
  });
}

function requirePriceReference(catalog: BillFnCatalog, priceId: string) {
  for (const plan of catalog.plans) {
    const price = plan.prices.find((candidate) => candidate.priceId === priceId);
    if (price) {
      return { plan, price };
    }
  }
  throw createBillFnError({
    code: 'BILLFN_CATALOG_PRICE_NOT_FOUND',
    message: `No configured price found for ${priceId}`
  });
}

function requireProvider<
  TCapability extends keyof BillFnProviderAdapter
>(deps: ServiceDeps, providerName: BillingProviderName, capability: TCapability) {
  const provider = deps.providers[providerName];
  if (!provider) {
    throw createBillFnError({
      code: 'BILLFN_PROVIDER_UNSUPPORTED',
      message: `Provider is not configured: ${providerName}`
    });
  }
  const capabilityValue = provider[capability];
  if (typeof capabilityValue !== 'function') {
    throw createBillFnError({
      code: 'BILLFN_PROVIDER_UNSUPPORTED',
      message: `Provider does not support ${String(capability)}: ${providerName}`
    });
  }
  return provider as BillFnProviderAdapter & Required<Pick<BillFnProviderAdapter, TCapability>>;
}

function readImportRequest(input: BillFnImportSubscriptionRequest) {
  const invalid = (message: string) => createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message });
  const optionalReference = (value: unknown, name: string) => {
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== 'string' || value.trim().length === 0 || value !== value.trim()) {
      throw invalid(`${name} must be a non-empty string without surrounding whitespace`);
    }
    return value;
  };
  const providerSubscriptionId = optionalReference(input.providerSubscriptionId, 'providerSubscriptionId');
  const originalTransactionId = optionalReference(input.originalTransactionId, 'originalTransactionId');
  if (originalTransactionId !== undefined && input.provider !== 'apple') {
    throw invalid('originalTransactionId identifies Apple subscriptions only');
  }
  if (providerSubscriptionId !== undefined && originalTransactionId !== undefined && providerSubscriptionId !== originalTransactionId) {
    throw invalid('providerSubscriptionId and originalTransactionId name different subscriptions');
  }
  const reference = providerSubscriptionId ?? originalTransactionId;
  if (reference === undefined) {
    throw invalid('Importing a subscription requires providerSubscriptionId or originalTransactionId');
  }
  if (typeof input.billingAccountId !== 'string' || input.billingAccountId.length === 0) {
    throw invalid('billingAccountId must be a non-empty string');
  }
  if (typeof input.planKey !== 'string' || input.planKey.length === 0) {
    throw invalid('planKey must be a non-empty string');
  }
  const operator = input.operator;
  if (!operator || typeof operator.id !== 'string' || operator.id.length === 0) {
    throw invalid('Importing a subscription requires the operator identity');
  }
  if (input.reason !== undefined && typeof input.reason !== 'string') {
    throw invalid('reason must be a string');
  }
  return {
    provider: input.provider,
    reference,
    operator: {
      id: operator.id,
      ...(typeof operator.type === 'string' ? { type: operator.type } : {}),
      ...(typeof operator.requestId === 'string' ? { requestId: operator.requestId } : {})
    }
  };
}

/**
 * Reads the provider record to import. A BillFn error from the adapter keeps its classification; any other failure
 * (the provider was not reached, or the adapter failed without classifying it) is a retryable provider error whose
 * message names only the provider, so no raw error text reaches the operator.
 */
async function readImportState(
  provider: Required<Pick<BillFnProviderAdapter, 'importSubscription'>>,
  providerName: BillingProviderName,
  input: BillFnImportSubscriptionInput
) {
  try {
    return await provider.importSubscription(input);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && code.startsWith('BILLFN_')) {
      throw error;
    }
    throw createBillFnError({
      code: 'BILLFN_PROVIDER_ERROR',
      message: `Provider ${providerName} could not be read for the imported subscription`
    });
  }
}

/** The billing account an import or grant binds to: created for the subject when one is given, otherwise existing. */
async function resolveOperatorBillingAccount(
  deps: ServiceDeps,
  input: { billingAccountId: string; subject?: BillableSubject }
) {
  if (input.subject) {
    const subject = requireSubject(input.subject);
    const resolved = await resolveBillingAccountReference(deps, subject);
    if (resolved.billingAccountId !== input.billingAccountId) {
      throw createBillFnError({
        code: 'BILLFN_VALIDATION_ERROR',
        message: 'The subject resolves to a different billing account'
      });
    }
    return (await getOrCreateBillingAccount(deps, subject)).billingAccount;
  }
  const billingAccount = await getBillingAccountById(deps, input.billingAccountId);
  if (!billingAccount) {
    throw createBillFnError({
      code: 'BILLFN_NOT_FOUND',
      message: 'Billing account not found'
    });
  }
  return billingAccount;
}

/**
 * The plan's subscription price the provider record's product names. Every reference (the adapter's
 * `providerProductId`, then the record's `product_id`/`productId`) is a provider product id here, so it is matched
 * only against `providerProductId`, never against a catalog `priceId` another plan's product could equal.
 */
function requireImportPrice(
  plan: ReturnType<typeof requirePlan>,
  provider: BillingProviderName,
  state: VerifiedBillingState
): CatalogSelection {
  const raw = asRecord(state.raw);
  const records = [raw, asRecord(raw?.transaction)];
  const references = [
    state.providerProductId,
    ...records.flatMap((record) => (record ? ['product_id', 'productId'].map((key) => readString(record, key)) : []))
  ].filter((reference): reference is string => Boolean(reference));
  const prices = plan.prices.filter((price) => price.provider === provider && price.kind === 'subscription');
  for (const reference of references) {
    const price = prices.find((candidate) => candidate.providerProductId === reference);
    if (price) {
      return { plan, price };
    }
  }
  throw createBillFnError({
    code: 'BILLFN_VALIDATION_ERROR',
    message: `The provider subscription's product is not a ${provider} subscription price of plan ${plan.planKey}`,
    details: { planKey: plan.planKey, providerProductIds: references }
  });
}

function importBoundElsewhere(provider: BillingProviderName) {
  return createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: `The ${provider} subscription is already bound to a different billing account`
  });
}

/** Whether a subscription of another billing account holds a reference the provider record names. */
async function isBoundElsewhere(
  deps: ServiceDeps,
  provider: BillingProviderName,
  state: VerifiedBillingState,
  billingAccountId: string
) {
  const holder = await findSubscriptionByProviderRef(deps, provider, state.providerSubscriptionId, state.providerChargeId);
  return Boolean(holder && holder.billingAccountId !== billingAccountId);
}

/**
 * The import is bound and recorded, but another run holds the reference's
 * unlinked events (including a run interrupted before it released them) or the
 * replay reached its bound. Unlike a bound-elsewhere conflict it is retryable:
 * calling import again, after the holder's lease expires, finishes the replay.
 */
function importReplayUnfinished() {
  return createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: 'The import is recorded but replaying its unlinked webhook events did not finish; import again to finish it',
    details: { reason: BILLFN_IMPORT_REPLAY_UNFINISHED_REASON },
    retryable: true
  });
}

function importReferenceReplaced() {
  return createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: 'The provider reference was replaced by another subscription and cannot be imported'
  });
}

/**
 * Refuses an import of a reference a subscription write retired: deletes
 * `holder` when it is a pending import row holding the reference (whichever
 * import run created it), then fails with a non-retryable `BILLFN_CONFLICT`.
 * An accepted row is never deleted: the delete is ordered against a fresh
 * read that is still pending, so a stale `holder` another run has accepted
 * since survives.
 */
async function refuseRetiredImportReference(
  deps: ServiceDeps,
  provider: BillingProviderName,
  reference: string,
  holder: BillFnSubscription | null
) {
  if (!(await isReplacedProviderReference(deps, provider, reference, holder?.id))) {
    return;
  }
  const stored = holder && isImportPending(holder) ? await getSubscriptionById(deps, holder.id) : null;
  if (stored && isImportPending(stored) && stored.providerSubscriptionId === reference) {
    await deps.db.deleteMany({
      model: TABLES.subscriptions,
      where: [
        { field: 'id', operator: 'eq', value: stored.id },
        { field: 'providerSubscriptionId', operator: 'eq', value: reference },
        { field: 'updatedAt', operator: 'eq', value: stored.updatedAt }
      ],
      namespace: deps.namespace
    });
  }
  deps.metrics.track('subscription.import.replaced_reference_refused', { provider });
  throw importReferenceReplaced();
}

/**
 * After an import's write to `subscription`, which holds `reference`: refuses
 * the binding when a write of another subscription retired the reference, or
 * accepts it by clearing the pending marker, and returns the accepted row:
 * `ownState` when that row carries this write's state, and `acceptedHere` when
 * this call cleared its pending marker. A lost acceptance write re-finds the
 * row, which then carries another run's state (accepted by it or here), so the
 * caller publishes that row's plan, never its own. Every row, the first and
 * each reload, is checked the same way before it is accepted or returned: it
 * holds the reference, belongs to `billingAccountId` (another account's row
 * fails as bound elsewhere, untouched) and its reference is not retired.
 * Nothing uses a pending row, so no entitlement or lifecycle event exists for
 * it until this accepts it. The import's audit event (`audit`) for the row it
 * accepts is recorded just before each acceptance write, so an accepted
 * binding always has it (an event for a write that then does not land stays);
 * a refusal deletes the row, and an interrupted run leaves it pending for the
 * rerun to settle.
 *
 * Why the check after the write is enough: a reference is held by at most one
 * row (unique index), so a writer that retired it took it off its row before
 * this write held it, and recorded it before that, or saved it pending in that
 * same write. Read pending, then recorded, now, one of the reads sees it. Every
 * import that holds the row therefore reaches the same answer.
 */
async function settleImportBinding(
  deps: ServiceDeps,
  subscription: BillFnSubscription,
  reference: string,
  billingAccountId: string,
  audit?: (subscription: BillFnSubscription) => BillFnBillingEvent
): Promise<{ subscription: BillFnSubscription; ownState: boolean; acceptedHere: boolean }> {
  let current: BillFnSubscription | null = subscription;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    // Only the first attempt holds this run's write; a reload holds whatever wrote the row after it.
    const ownState = attempt === 0;
    if (current?.providerSubscriptionId !== reference) {
      throw createBillFnError({
        code: 'BILLFN_CONFLICT',
        message: 'The imported subscription changed while its import was accepted',
        retryable: true
      });
    }
    if (current.billingAccountId !== billingAccountId) {
      throw importBoundElsewhere(current.provider);
    }
    await refuseRetiredImportReference(deps, current.provider, reference, current);
    if (!isImportPending(current)) {
      return { subscription: current, ownState, acceptedHere: false };
    }
    const accepted: BillFnSubscription = {
      ...current,
      metadata: withoutImportPending(current.metadata),
      updatedAt: nextSubscriptionUpdatedAt(deps.now(), current.updatedAt)
    };
    if (await updateSubscriptionAfterImportAudit(deps, current, accepted, audit)) {
      return { subscription: accepted, ownState, acceptedHere: true };
    }
    current = await findSubscriptionByProviderRef(deps, subscription.provider, reference);
    await Promise.resolve();
  }
  throw createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: 'Unable to accept the imported subscription after multiple retries',
    retryable: true
  });
}

/** Whether the row is an import's binding not yet accepted (see `BILLFN_IMPORT_PENDING_METADATA_KEY`). */
function isImportPending(subscription: BillFnSubscription | null | undefined) {
  return subscription?.metadata?.[BILLFN_IMPORT_PENDING_METADATA_KEY] === true;
}

function withoutImportPending(metadata: BillFnSubscription['metadata']) {
  if (!metadata) {
    return metadata;
  }
  const { [BILLFN_IMPORT_PENDING_METADATA_KEY]: _pending, ...rest } = metadata;
  return rest;
}

/** A write other than an import's reached a pending import row: retried once the import settles it. */
function importPendingConflict() {
  return createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: 'The subscription is being imported',
    details: { reason: 'subscription_import_pending' },
    retryable: true
  });
}

/**
 * Whether a subscription write dropped this reference (still pending on the
 * subscription, or recorded). A writer records the reference before it clears
 * pending, so pending is read first, as `namesReplacedReference` does: a writer
 * that clears pending between the reads has already recorded it. `holderId`,
 * the row that holds the reference now, is not counted: a reference it dropped
 * and holds again, or one a write that lost its race on it recorded, is held.
 */
async function isReplacedProviderReference(
  deps: Pick<ServiceDeps, 'db' | 'namespace'>,
  provider: BillingProviderName,
  reference: string,
  holderId?: string
) {
  const pending = await deps.db.findMany<BillFnSubscription>({
    model: TABLES.subscriptions,
    where: [
      { field: 'provider', operator: 'eq', value: provider },
      { field: 'replacedReferencesPending', operator: 'eq', value: true }
    ],
    namespace: deps.namespace
  });
  if (
    pending.some(
      (subscription) => subscription.id !== holderId && pendingReplacedReferencesOf(subscription).includes(reference)
    )
  ) {
    return true;
  }
  const replaced = await deps.db.findOne<BillFnReplacedProviderReference>({
    model: TABLES.replacedProviderReferences,
    where: [
      { field: 'provider', operator: 'eq', value: provider },
      { field: 'providerReference', operator: 'eq', value: reference }
    ],
    namespace: deps.namespace
  });
  return Boolean(replaced && replaced.subscriptionId !== holderId);
}

export function requireSubject(subject: BillableSubject | undefined): BillableSubject {
  if (!subject) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: 'A billing subject is required'
    });
  }

  const hasIdentifier = Boolean(subject.actorId || subject.principalId || subject.organizationId || subject.tenantId);

  if (!hasIdentifier) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: 'A billing subject must include an actor, principal, tenant, or organization identifier'
    });
  }

  return subject;
}

async function createCheckoutSessionRecord(
  deps: ServiceDeps,
  session: BillFnCheckoutSession
): Promise<BillFnCheckoutSession> {
  await deps.db.create({
    model: TABLES.checkoutSessions,
    data: session,
    namespace: deps.namespace
  });
  return session;
}

async function updateCheckoutSession(
  deps: ServiceDeps,
  checkoutSessionId: string,
  patch: Partial<BillFnCheckoutSession>
): Promise<BillFnCheckoutSession> {
  return deps.db.update<BillFnCheckoutSession>({
    model: TABLES.checkoutSessions,
    where: [{ field: 'checkoutSessionId', operator: 'eq', value: checkoutSessionId }],
    data: patch,
    namespace: deps.namespace
  });
}

type CheckoutReservation = Pick<BillFnCheckoutSession, 'checkoutSessionId'> & { expiresAt: string };

function validateSingleOpenCheckout(ttlMs: number | undefined, now: Date, providers: ServiceDeps['providers']) {
  if (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: 'checkout.singleOpenCheckout.ttlMs must be a positive safe integer'
    });
  }
  checkoutExpiry(now, ttlMs);
  for (const [name, provider] of Object.entries(providers)) {
    if (!provider) continue;
    const uncovered = [name, provider.provider].find((value) => value !== 'dodo' && value !== 'apple');
    if (uncovered) {
      throw createBillFnError({
        code: 'BILLFN_VALIDATION_ERROR',
        message: `checkout.singleOpenCheckout covers Dodo only and cannot be used with the provider ${uncovered}`
      });
    }
    if (name !== 'dodo' && provider.provider !== 'dodo') continue;
    const expiry = provider.capabilities.checkoutExpiry;
    if (!expiry) {
      throw createBillFnError({
        code: 'BILLFN_VALIDATION_ERROR',
        message: 'checkout.singleOpenCheckout requires a Dodo adapter that supports checkoutExpiry'
      });
    }
    if (ttlMs < expiry.minMs || ttlMs > expiry.maxMs || ttlMs % expiry.stepMs !== 0) {
      throw createBillFnError({
        code: 'BILLFN_VALIDATION_ERROR',
        message: `checkout.singleOpenCheckout.ttlMs must be a multiple of ${expiry.stepMs} between ${expiry.minMs} and ${expiry.maxMs} for ${provider.provider}`
      });
    }
  }
}

function checkoutExpiry(now: Date, ttlMs: number) {
  const expiresAt = new Date(now.getTime() + ttlMs);
  if (!Number.isFinite(expiresAt.getTime())) {
    throw createBillFnError({ code: 'BILLFN_VALIDATION_ERROR', message: 'Checkout expiry is outside the supported date range' });
  }
  return expiresAt.toISOString();
}

function readCheckoutReservation(stored: string | null | undefined): CheckoutReservation | undefined {
  return stored ? JSON.parse(stored) as CheckoutReservation : undefined;
}

/** Compare a single nullable string so admission uses the same atomic write on each database adapter. */
async function swapCheckoutReservation(
  deps: ServiceDeps,
  billingAccountId: string,
  expected: string | null | undefined,
  next: CheckoutReservation | null
) {
  const count = await deps.db.updateMany({
    model: TABLES.billingAccounts,
    where: [
      { field: 'id', operator: 'eq', value: billingAccountId },
      { field: 'checkoutReservation', operator: 'eq', value: expected ?? null }
    ],
    data: { checkoutReservation: next && JSON.stringify(next) },
    namespace: deps.namespace
  });
  return count === 1;
}

function checkoutReservationChanged() {
  return createBillFnError({ code: 'BILLFN_CONFLICT', message: 'The checkout reservation changed', retryable: true });
}

async function reserveCheckout(deps: ServiceDeps, billingAccount: BillFnBillingAccount, reservation: CheckoutReservation) {
  for (let attempt = 0; attempt < CHECKOUT_WRITE_ATTEMPTS; attempt += 1) {
    const current = await getBillingAccountById(deps, billingAccount.id);
    if (!current) throw checkoutReservationChanged();
    const held = readCheckoutReservation(current.checkoutReservation);
    const expired = held && Date.parse(held.expiresAt) <= deps.now().getTime();
    if (held && !expired) {
      const checkout = await getCheckoutSession(deps, held.checkoutSessionId);
      const owned = checkout?.billingAccountId === current.id ? checkout : null;
      if (!owned || !await checkoutReservationSettled(deps, owned)) {
        throw createBillFnError({
          code: 'BILLFN_CHECKOUT_NOT_AVAILABLE',
          message: 'The billing account already has an open checkout',
          details: {
            reason: 'checkout_open',
            checkoutSessionId: held.checkoutSessionId,
            ...(owned?.checkoutUrl ? { checkoutUrl: owned.checkoutUrl } : {})
          }
        });
      }
    }
    if (await swapCheckoutReservation(deps, current.id, current.checkoutReservation, reservation)) {
      if (held && expired) await finishPendingCheckout(deps, current.id, held.checkoutSessionId, 'expired');
      return;
    }
  }
  throw checkoutReservationChanged();
}

function checkoutSettledBy(checkout: BillFnCheckoutSession, subscription: BillFnSubscription) {
  return checkout.billingAccountId === subscription.billingAccountId && checkout.provider === subscription.provider &&
    subscription.metadata?.[SETTLED_CHECKOUT_METADATA_KEY] === checkout.checkoutSessionId && !isImportPending(subscription);
}

/** The account's reserved checkout when a restored Dodo purchase proves that it paid it. */
async function findPaidReservedCheckout(
  deps: ServiceDeps,
  billingAccountId: string,
  { plan, price }: CatalogSelection,
  state: VerifiedBillingState
) {
  if (price.provider !== 'dodo') return;
  if (state.checkoutStatus !== 'succeeded' || awaitsPayment(state.subscriptionStatus)) return;
  const account = await getBillingAccountById(deps, billingAccountId);
  const held = readCheckoutReservation(account?.checkoutReservation);
  const checkout = held && await getCheckoutSession(deps, held.checkoutSessionId);
  if (!checkout?.expiresAt || checkout.billingAccountId !== billingAccountId || checkout.provider !== price.provider ||
    checkout.planKey !== plan.planKey || checkout.priceId !== price.priceId ||
    (checkout.providerSubscriptionId && checkout.providerSubscriptionId !== state.providerSubscriptionId)) return;
  // Dodo restore has checked the remote record's account and product. Payments name the native session;
  // a subscription can carry only the BillFn session that created it in its metadata.
  const nativeId = readString(state.raw ?? {}, 'checkout_session_id');
  if (price.kind !== 'subscription' || (nativeId && checkout.providerCheckoutId)) {
    return nativeId && nativeId === checkout.providerCheckoutId ? checkout : undefined;
  }
  const metadata = asRecord(state.raw?.metadata);
  return metadata?.billfn_checkout_session_id === checkout.checkoutSessionId ? checkout : undefined;
}

/** The stored settlement after this payment of the checkout. */
async function checkoutSettlement(
  deps: ServiceDeps,
  checkout: BillFnCheckoutSession,
  stored: BillFnSubscription | null
) {
  const settledId = stored?.metadata?.[SETTLED_CHECKOUT_METADATA_KEY];
  if (settledId === checkout.checkoutSessionId) return {};
  const account = await getBillingAccountById(deps, checkout.billingAccountId);
  const heldId = readCheckoutReservation(account?.checkoutReservation)?.checkoutSessionId;
  // An expired checkout keeps its identity after another takes the reservation, so its older payment notice can
  // still be audited. It never replaces the marker that settles the reservation held now.
  if (heldId !== checkout.checkoutSessionId &&
    (checkout.status === 'succeeded' || (heldId && settledId === heldId))) return {};
  return { [SETTLED_CHECKOUT_METADATA_KEY]: checkout.checkoutSessionId };
}

/** Whether the checkout ended without a purchase. A declined payment ends nothing while its link takes another attempt. */
function checkoutEndedUnpaid(deps: ServiceDeps, checkout: BillFnCheckoutSession) {
  const retryable = deps.providers[checkout.provider]?.capabilities.checkoutRetriesPayment && (checkout.checkoutUrl || checkout.clientAction);
  return checkout.status === 'expired' || (checkout.status === 'failed' && !retryable);
}

async function releaseFinishedCheckout(deps: ServiceDeps, checkout: BillFnCheckoutSession | undefined, subscription: BillFnSubscription) {
  if (checkout?.expiresAt && (checkoutSettledBy(checkout, subscription) || checkoutEndedUnpaid(deps, checkout))) {
    await releaseCheckoutReservation(deps, checkout);
  }
}

async function checkoutReservationSettled(deps: ServiceDeps, checkout: BillFnCheckoutSession) {
  if (checkoutEndedUnpaid(deps, checkout)) return true;
  // Read the purchase's marker even if the process stopped before updating the checkout or clearing the account.
  const purchases = await deps.db.findMany<BillFnSubscription>({
    model: TABLES.subscriptions,
    where: [
      { field: 'billingAccountId', operator: 'eq', value: checkout.billingAccountId },
      { field: 'provider', operator: 'eq', value: checkout.provider }
    ],
    namespace: deps.namespace
  });
  return purchases.some((purchase) => checkoutSettledBy(checkout, purchase));
}

async function finishPendingCheckout(
  deps: ServiceDeps,
  billingAccountId: string,
  checkoutSessionId: string,
  status: 'expired' | 'failed'
) {
  return deps.db.updateMany({
    model: TABLES.checkoutSessions,
    where: [
      { field: 'checkoutSessionId', operator: 'eq', value: checkoutSessionId },
      { field: 'billingAccountId', operator: 'eq', value: billingAccountId },
      { field: 'status', operator: 'in', value: status === 'expired' ? ['pending', 'requires_action', 'failed'] : ['pending'] }
    ],
    data: { status, updatedAt: toIsoString(deps.now()) },
    namespace: deps.namespace
  });
}

async function requireCheckoutReservation(deps: ServiceDeps, checkout: BillFnCheckoutSession, reservation: CheckoutReservation) {
  const account = await getBillingAccountById(deps, checkout.billingAccountId);
  const stored = account?.checkoutReservation;
  if (!stored || stored !== JSON.stringify(reservation) || Date.parse(reservation.expiresAt) <= deps.now().getTime()) {
    throw checkoutReservationChanged();
  }
  return stored;
}

async function releaseCheckoutReservation(deps: ServiceDeps, checkout: Pick<BillFnCheckoutSession, 'billingAccountId' | 'checkoutSessionId'>) {
  for (let attempt = 0; attempt < CHECKOUT_WRITE_ATTEMPTS; attempt += 1) {
    const account = await getBillingAccountById(deps, checkout.billingAccountId);
    const stored = account?.checkoutReservation;
    if (readCheckoutReservation(stored)?.checkoutSessionId !== checkout.checkoutSessionId ||
      await swapCheckoutReservation(deps, checkout.billingAccountId, stored, null)) return;
  }
  throw checkoutReservationChanged();
}

async function failReservedCheckout(deps: ServiceDeps, checkout: BillFnCheckoutSession) {
  if (await finishPendingCheckout(deps, checkout.billingAccountId, checkout.checkoutSessionId, 'failed')) {
    await releaseCheckoutReservation(deps, checkout);
  }
}

async function writeReservedCheckoutResult(
  deps: ServiceDeps,
  checkout: BillFnCheckoutSession,
  patch: Partial<BillFnCheckoutSession>,
  reservation: CheckoutReservation,
  providerTtl: number | undefined
) {
  // Dodo starts counting at creation. The receipt time bounds that instant from above.
  // Keep the link private until its entire payable lifetime is covered by this reservation.
  const current = await getCheckoutSession(deps, checkout.checkoutSessionId);
  if (current && current.status !== 'pending') return current;
  const stored = await requireCheckoutReservation(deps, checkout, reservation);
  if (providerTtl !== undefined && (patch.checkoutUrl || patch.clientAction)) {
    const expiresAt = checkoutExpiry(deps.now(), providerTtl);
    if (expiresAt !== reservation.expiresAt &&
      !await swapCheckoutReservation(deps, checkout.billingAccountId, stored, { ...reservation, expiresAt })) {
      throw checkoutReservationChanged();
    }
    patch.expiresAt = expiresAt;
  }
  await deps.db.updateMany({
    model: TABLES.checkoutSessions,
    where: [
      { field: 'checkoutSessionId', operator: 'eq', value: checkout.checkoutSessionId },
      { field: 'status', operator: 'eq', value: 'pending' }
    ],
    data: patch,
    namespace: deps.namespace
  });
  const saved = await getCheckoutSession(deps, checkout.checkoutSessionId);
  if (!saved) throw checkoutReservationChanged();
  if (checkoutEndedUnpaid(deps, saved)) await releaseCheckoutReservation(deps, saved);
  return saved;
}

/**
 * Writes provider state to a checkout session. `checkout.completed` commits with the write that moves the session
 * to `succeeded` from a stored status other than `succeeded`, applied only over the status it read, so of racing
 * writes one completes it. A rewrite of a succeeded session (a renewal webhook, a restore, a repeated
 * verification), also of one that succeeded before lifecycle events existed, records nothing.
 */
async function writeCheckoutSessionState(
  deps: ServiceDeps,
  read: BillFnCheckoutSession,
  state: VerifiedBillingState,
  subscription: BillFnSubscription,
  timestamp: string,
  eventType?: string
): Promise<BillFnCheckoutSession> {
  let stored: BillFnCheckoutSession | null = read;
  for (let attempt = 0; stored && attempt < CHECKOUT_WRITE_ATTEMPTS; attempt += 1) {
    const current: BillFnCheckoutSession = stored;
    const patch: Partial<BillFnCheckoutSession> = {
      status: current.expiresAt && current.status === 'succeeded' ? current.status : state.checkoutStatus,
      providerSubscriptionId: state.providerSubscriptionId ?? current.providerSubscriptionId,
      updatedAt: timestamp,
      metadata: mergeJson(current.metadata, state.raw)
    };
    if (!current.expiresAt && (patch.status !== 'succeeded' || current.status === 'succeeded')) {
      return updateCheckoutSession(deps, current.checkoutSessionId, {
        ...patch, providerChargeId: state.providerChargeId ?? current.providerChargeId
      });
    }
    // A failed attempt's charge is provisional. Once paid, only the originating payment can populate this field.
    let providerChargeId: string | null | undefined = state.providerChargeId ?? current.providerChargeId;
    if (current.expiresAt && patch.status === 'succeeded') {
      providerChargeId = current.status === 'succeeded' ? current.providerChargeId : undefined;
      providerChargeId ??= checkoutPaymentCharge(current, state, eventType);
      if (!providerChargeId && current.providerChargeId) providerChargeId = null;
    }
    const events = patch.status === 'succeeded' && current.status !== 'succeeded'
      ? [checkoutCompletedEvent(current, subscription)]
      : [];
    const applied = await writeWithLifecycleEvents(deps, events, current, async (db, marker) => {
      const updated = await db.updateMany({
        model: TABLES.checkoutSessions,
        where: [
          { field: 'checkoutSessionId', operator: 'eq', value: current.checkoutSessionId },
          { field: 'status', operator: 'eq', value: current.status },
          ...(current.expiresAt ? [checkoutChargeCondition(current)] : []),
          ...marker.where
        ],
        data: { ...patch, providerChargeId, ...marker.data },
        namespace: deps.namespace
      });
      return updated === 1;
    });
    stored = await getCheckoutSession(deps, current.checkoutSessionId);
    if (applied) {
      return stored ?? { ...current, ...patch, providerChargeId: providerChargeId ?? undefined };
    }
  }
  throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'Unable to write the checkout session after multiple retries' });
}

function checkoutChargeCondition(checkout: BillFnCheckoutSession): WhereClause {
  return { field: 'providerChargeId', operator: 'eq', value: checkout.providerChargeId ?? null };
}

async function getCheckoutSession(deps: ServiceDeps, checkoutSessionId: string) {
  return deps.db.findOne<BillFnCheckoutSession>({
    model: TABLES.checkoutSessions,
    where: [{ field: 'checkoutSessionId', operator: 'eq', value: checkoutSessionId }],
    namespace: deps.namespace
  });
}

async function getBillingAccountById(deps: Pick<ServiceDeps, 'db' | 'namespace'>, id: string) {
  const account = await deps.db.findOne<BillFnBillingAccount>({
    model: TABLES.billingAccounts,
    where: [{ field: 'id', operator: 'eq', value: id }],
    namespace: deps.namespace
  });
  return account && isSameAccountId(id, account.id) ? account : null;
}

async function getSubscriptionById(deps: ServiceDeps, id: string) {
  return deps.db.findOne<BillFnSubscription>({
    model: TABLES.subscriptions,
    where: [{ field: 'id', operator: 'eq', value: id }],
    namespace: deps.namespace
  });
}

async function getSubscriptionForAccount(deps: ServiceDeps, billingAccountId: string, subscriptionId?: string) {
  if (subscriptionId) {
    const subscription = await deps.db.findOne<BillFnSubscription>({
      model: TABLES.subscriptions,
      where: [
        { field: 'id', operator: 'eq', value: subscriptionId },
        { field: 'billingAccountId', operator: 'eq', value: billingAccountId }
      ],
      namespace: deps.namespace
    });
    return isImportPending(subscription) ? null : subscription;
  }
  return findActiveSubscription(deps, billingAccountId);
}

async function findActiveSubscription(deps: ServiceDeps, billingAccountId: string) {
  const candidates = await deps.db.findMany<BillFnSubscription>({
    model: TABLES.subscriptions,
    where: [
      { field: 'billingAccountId', operator: 'eq', value: billingAccountId },
      { field: 'status', operator: 'in', value: ['trialing', 'active', 'grace', 'past_due', 'pending', 'paused'] }
    ],
    orderBy: [{ field: 'updatedAt', direction: 'desc' }],
    namespace: deps.namespace
  });
  for (const candidate of candidates) {
    // A pending import row is not the account's until its import accepts it.
    if (isImportPending(candidate)) continue;
    const term = await readAccessTerm(deps, candidate);
    if (term) {
      const now = deps.now().getTime();
      const start = Date.parse(candidate.currentPeriodStart ?? '');
      if (!term.paidAt || Date.parse(candidate.currentPeriodEnd ?? '') <= now) continue;
      if (start !== Date.parse(term.paidAt) && start > now) {
        // The current projection can already grant this term when a provider clock dated its handoff ahead of ours.
        const snapshot = await findEntitlementSnapshot(deps, billingAccountId);
        if (snapshot?.status === 'inactive' || snapshot?.sourceEventId !== `${candidate.id}@${candidate.updatedAt}`) continue;
        // It also names the last prepaid term while an earlier one runs. Terms of a plan follow each other, so the earliest is current.
        let current = candidate;
        for (const other of candidates) {
          if (other.planKey !== candidate.planKey || isImportPending(other) || entitlementStatus(other.status) === 'inactive' ||
              !(Date.parse(other.currentPeriodEnd ?? '') > now) ||
              !(Date.parse(other.currentPeriodStart ?? '') < Date.parse(current.currentPeriodStart ?? ''))) continue;
          if ((await readAccessTerm(deps, other))?.paidAt) current = other;
        }
        return current;
      }
    }
    return candidate;
  }
  return null;
}

function findSubscriptionPrice(catalog: BillFnCatalog, subscription: BillFnSubscription) {
  return resolvePlan(catalog, subscription.planKey)?.prices.find(
    (price) => price.priceId === subscription.priceId && price.provider === subscription.provider
  );
}

async function describeSubscriptionPrice(deps: ServiceDeps, subscription: BillFnSubscription, price: BillFnPriceDefinition | undefined) {
  const priceKind = storedPriceKind(subscription) ?? price?.kind;
  const purchasedAt = priceKind === 'one_time' ? await readPurchaseTime(deps, subscription) : undefined;
  return {
    planKey: subscription.planKey,
    priceId: subscription.priceId,
    ...(priceKind !== undefined ? { priceKind } : {}),
    ...(price ? { interval: price.interval } : {}),
    ...(purchasedAt != null ? { purchasedAt } : {})
  };
}

type RefundTargetPrice = Partial<Awaited<ReturnType<typeof describeSubscriptionPrice>>>;

/** What the subscription's current charge paid for, which a plan change that kept the charge leaves as it was. */
async function describeChargePrice(
  deps: ServiceDeps,
  subscription: BillFnSubscription
): Promise<{ price?: BillFnPriceDefinition; targetPrice: RefundTargetPrice }> {
  const charged = await readChargePrice(deps, subscription);
  if (charged && !charged.priceId) {
    const price = findSubscriptionPrice(deps.catalog, subscription);
    const { purchasedAt } = await describeSubscriptionPrice(deps, subscription, price);
    return { price, targetPrice: purchasedAt !== undefined ? { purchasedAt } : {} };
  }
  const { planKey, priceId, priceKind } = charged ?? {};
  const sold = planKey && priceId
    ? { ...subscription, planKey, priceId, metadata: { ...subscription.metadata, [PRICE_KIND_METADATA_KEY]: priceKind } }
    : subscription;
  const price = findSubscriptionPrice(deps.catalog, sold);
  return { price, targetPrice: await describeSubscriptionPrice(deps, sold, price) };
}

/** Before ledger admission no provider response can have written the reserved row's metadata. */
function reservedRefundTargetPrice(refund: BillFnRefund): RefundTargetPrice | undefined {
  if (!refund.dispatchReference || !refund.idempotencyKey) return undefined;
  return refund.metadata?.[REFUND_TARGET_PRICE_METADATA_KEY] as RefundTargetPrice | undefined;
}

async function refundTargetPrice(deps: ServiceDeps, refund: BillFnRefund, subscription: BillFnSubscription | null) {
  const ledger = await readRefundLedger(deps, refundLedgerKeyOf(refund).id);
  const entry = ledger?.entries[refund.id];
  const target = entry ? entry.targetPrice : reservedRefundTargetPrice(refund);
  if (target) return target;
  // Older refunds lack a snapshot. Use the subscription only while it still holds the charge.
  const subscriptionReference = subscription?.providerChargeId ?? subscription?.providerSubscriptionId;
  const dispatchReference = refund.dispatchReference ?? refund.providerChargeId;
  if (subscription && dispatchReference && subscriptionReference === dispatchReference) {
    return (await describeChargePrice(deps, subscription)).targetPrice;
  }
  return {};
}

/**
 * The subscription a refund resolves: the one named, else the one holding the named charge (in any status), else the
 * account's active one.
 */
async function findRefundSubscription(
  deps: ServiceDeps,
  billingAccountId: string,
  subscriptionId: string | undefined,
  providerChargeId: string | undefined
) {
  if (subscriptionId) {
    return getSubscriptionForAccount(deps, billingAccountId, subscriptionId);
  }
  const chargeSubscription = providerChargeId ? await findChargeSubscription(deps, billingAccountId, providerChargeId) : null;
  return chargeSubscription ?? findActiveSubscription(deps, billingAccountId);
}

/** The account's latest subscription holding a charge, in any status, when the charge identifies one provider. */
async function findChargeSubscription(deps: ServiceDeps, billingAccountId: string, providerChargeId: string) {
  const candidates = await deps.db.findMany<BillFnSubscription>({
    model: TABLES.subscriptions,
    where: [
      { field: 'billingAccountId', operator: 'eq', value: billingAccountId },
      { field: 'providerChargeId', operator: 'eq', value: providerChargeId }
    ],
    orderBy: [{ field: 'updatedAt', direction: 'desc' }],
    namespace: deps.namespace
  });
  const subscriptions = candidates.filter((candidate) => !isImportPending(candidate));
  const [subscription] = subscriptions;
  if (subscription && subscriptions.some((candidate) => candidate.provider !== subscription.provider)) {
    throw createBillFnError({
      code: 'BILLFN_CONFLICT',
      message: 'More than one provider uses this refund charge ID. Specify a subscriptionId.',
      details: { reason: 'refund_charge_ambiguous' }
    });
  }
  return subscription ?? null;
}

async function findSubscriptionByProviderRef(
  deps: Pick<ServiceDeps, 'db' | 'namespace'>,
  provider: BillingProviderName,
  providerSubscriptionId?: string,
  providerChargeId?: string,
  checkoutReferenceId?: string
) {
  const whereSets: WhereClause[][] = [];
  if (providerSubscriptionId) {
    whereSets.push([
      { field: 'provider', operator: 'eq', value: provider },
      { field: 'providerSubscriptionId', operator: 'eq', value: providerSubscriptionId }
    ]);
  }
  if (providerChargeId) {
    whereSets.push([
      { field: 'provider', operator: 'eq', value: provider },
      { field: 'providerChargeId', operator: 'eq', value: providerChargeId }
    ]);
  }
  if (checkoutReferenceId) {
    const session = await deps.db.findOne<BillFnCheckoutSession>({
      model: TABLES.checkoutSessions,
      where: [{ field: 'checkoutSessionId', operator: 'eq', value: checkoutReferenceId }],
      namespace: deps.namespace
    });
    if (session?.providerSubscriptionId) {
      whereSets.push([
        { field: 'provider', operator: 'eq', value: provider },
        { field: 'providerSubscriptionId', operator: 'eq', value: session.providerSubscriptionId }
      ]);
    }
  }

  for (const where of whereSets) {
    const found = await deps.db.findOne<BillFnSubscription>({
      model: TABLES.subscriptions,
      where,
      namespace: deps.namespace
    });
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * Checkout metadata with the configured region as `billfn_region`. A caller
 * value is always dropped, so only BillFn decides where the ingress routes the
 * provider record's events.
 */
function withRegionMetadata(
  metadata: Record<string, unknown> | undefined,
  regionId: string | undefined
): Record<string, unknown> | undefined {
  if (!regionId && !(metadata && Object.hasOwn(metadata, BILLFN_REGION_METADATA_KEY))) {
    return metadata;
  }
  const next: Record<string, unknown> = { ...metadata };
  delete next[BILLFN_REGION_METADATA_KEY];
  if (regionId) {
    next[BILLFN_REGION_METADATA_KEY] = regionId;
  }
  return next;
}

async function ownsProviderReference(deps: ServiceDeps, provider: BillingProviderName, reference: string) {
  const lookups: Array<{ model: string; field: string }> = [
    { model: TABLES.subscriptions, field: 'providerSubscriptionId' },
    { model: TABLES.subscriptions, field: 'providerChargeId' },
    { model: TABLES.checkoutSessions, field: 'providerSubscriptionId' },
    { model: TABLES.checkoutSessions, field: 'providerChargeId' },
    { model: TABLES.checkoutSessions, field: 'providerCheckoutId' }
  ];
  for (const lookup of lookups) {
    const found = await deps.db.findOne<Record<string, unknown>>({
      model: lookup.model,
      where: [
        { field: 'provider', operator: 'eq', value: provider },
        { field: lookup.field, operator: 'eq', value: reference }
      ],
      namespace: deps.namespace
    });
    if (found) {
      return true;
    }
  }
  // A reference a write dropped stays owned here whether the write saved it
  // pending or recorded it; read in the order that sees one of them.
  return isReplacedProviderReference(deps, provider, reference);
}

async function findCheckoutSessionByProviderRef(
  deps: Pick<ServiceDeps, 'db' | 'namespace'>,
  provider: BillingProviderName,
  providerSubscriptionId?: string,
  providerChargeId?: string,
  checkoutReferenceId?: string
) {
  const whereSets: WhereClause[][] = [];

  if (checkoutReferenceId) {
    whereSets.push([{ field: 'checkoutSessionId', operator: 'eq', value: checkoutReferenceId }]);
    whereSets.push([
      { field: 'provider', operator: 'eq', value: provider },
      { field: 'providerCheckoutId', operator: 'eq', value: checkoutReferenceId }
    ]);
  }

  if (providerSubscriptionId) {
    whereSets.push([
      { field: 'provider', operator: 'eq', value: provider },
      { field: 'providerSubscriptionId', operator: 'eq', value: providerSubscriptionId }
    ]);
  }

  if (providerChargeId) {
    whereSets.push([
      { field: 'provider', operator: 'eq', value: provider },
      { field: 'providerChargeId', operator: 'eq', value: providerChargeId }
    ]);
  }

  for (const where of whereSets) {
    const found = await deps.db.findOne<BillFnCheckoutSession>({
      model: TABLES.checkoutSessions,
      where,
      namespace: deps.namespace
    });
    if (found) {
      return found;
    }
  }

  return null;
}

function findCheckoutSessionByProviderCheckoutId(
  deps: Pick<ServiceDeps, 'db' | 'namespace'>,
  provider: BillingProviderName,
  providerCheckoutId: string
) {
  return deps.db.findOne<BillFnCheckoutSession>({
    model: TABLES.checkoutSessions,
    where: [
      { field: 'provider', operator: 'eq', value: provider },
      { field: 'providerCheckoutId', operator: 'eq', value: providerCheckoutId }
    ],
    namespace: deps.namespace
  });
}

async function findEntitlementSnapshot(deps: ServiceDeps, billingAccountId: string): Promise<BillFnEntitlementSnapshot | null> {
  const snapshot = await deps.db.findOne<BillFnEntitlementSnapshot>({
    model: TABLES.entitlementSnapshots,
    where: [{ field: 'billingAccountId', operator: 'eq', value: billingAccountId }],
    namespace: deps.namespace
  });
  // Storage uses null to clear columns. All projections expose absent optional fields the same way.
  return snapshot && {
    ...snapshot,
    expiresAt: snapshot.expiresAt ?? undefined,
    sourceEventId: snapshot.sourceEventId ?? undefined
  };
}

async function getReconciliationJobRecord(deps: ServiceDeps, id: string) {
  return deps.db.findOne<BillFnReconciliationJob>({
    model: TABLES.reconciliationJobs,
    where: [{ field: 'id', operator: 'eq', value: id }],
    namespace: deps.namespace
  });
}

async function renewReconciliationJobLease(deps: ServiceDeps, id: string, attempts: number) {
  const renewed = await deps.db.updateMany({
    model: TABLES.reconciliationJobs,
    where: [
      { field: 'id', operator: 'eq', value: id },
      { field: 'status', operator: 'eq', value: 'running' },
      { field: 'attempts', operator: 'eq', value: attempts }
    ],
    data: {
      updatedAt: toIsoString(deps.now())
    },
    namespace: deps.namespace
  });
  if (renewed !== 1) {
    throw reconciliationLeaseConflict('Reconciliation job processing lease is no longer active');
  }
}

async function claimWebhookReceipt(
  deps: ServiceDeps,
  receiptId: string,
  jobId: string,
  options: { allowProcessed?: boolean; currentOwnerId?: string } = {}
) {
  const claimTime = deps.now();
  const claimedAt = toIsoString(claimTime);
  if (options.currentOwnerId && !options.currentOwnerId.includes(WEBHOOK_RUN_CLAIM_SEPARATOR)) {
    const currentOwnerWhere: WhereClause[] = [
      { field: 'id', operator: 'eq', value: receiptId },
      { field: 'processingJobId', operator: 'eq', value: options.currentOwnerId }
    ];
    if (!options.allowProcessed) {
      currentOwnerWhere.push({ field: 'processedAt', operator: 'eq', value: null });
    }
    const transferred = await deps.db.updateMany({
      model: TABLES.webhookReceipts,
      where: currentOwnerWhere,
      data: {
        processingJobId: jobId,
        processingClaimedAt: claimedAt
      },
      namespace: deps.namespace
    });
    if (transferred === 1) {
      return true;
    }
  }
  const unclaimedWhere: WhereClause[] = [
    { field: 'id', operator: 'eq', value: receiptId },
    { field: 'processingJobId', operator: 'eq', value: null }
  ];
  if (!options.allowProcessed) {
    unclaimedWhere.push({ field: 'processedAt', operator: 'eq', value: null });
  }
  const claimed = await deps.db.updateMany({
    model: TABLES.webhookReceipts,
    where: unclaimedWhere,
    data: {
      processingJobId: jobId,
      processingClaimedAt: claimedAt
    },
    namespace: deps.namespace
  });
  if (claimed === 1) {
    return true;
  }

  const existing = await deps.db.findOne<BillFnWebhookReceipt>({
    model: TABLES.webhookReceipts,
    where: [{ field: 'id', operator: 'eq', value: receiptId }],
    namespace: deps.namespace
  });
  if (!existing || (existing.processedAt && !options.allowProcessed) || !existing.processingJobId) {
    return false;
  }
  const previousClaimedAt = existing.processingClaimedAt
    ? Date.parse(existing.processingClaimedAt)
    : Number.NaN;
  const claimIsStale =
    !Number.isFinite(previousClaimedAt) ||
    claimTime.getTime() - previousClaimedAt >= WEBHOOK_RECEIPT_CLAIM_LEASE_MS;
  if (!claimIsStale) {
    return false;
  }

  const where: WhereClause[] = [
    { field: 'id', operator: 'eq', value: receiptId },
    { field: 'processingJobId', operator: 'eq', value: existing.processingJobId }
  ];
  if (existing.processingClaimedAt) {
    where.push({ field: 'processingClaimedAt', operator: 'eq', value: existing.processingClaimedAt });
  }
  const reclaimed = await deps.db.updateMany({
    model: TABLES.webhookReceipts,
    where,
    data: {
      processingJobId: jobId,
      processingClaimedAt: claimedAt
    },
    namespace: deps.namespace
  });
  return reclaimed === 1;
}

async function releaseWebhookReceiptClaim(
  deps: ServiceDeps,
  receiptId: string,
  jobId: string,
  options: { allowProcessed?: boolean } = {}
) {
  const where: WhereClause[] = [
    { field: 'id', operator: 'eq', value: receiptId },
    { field: 'processingJobId', operator: 'eq', value: jobId }
  ];
  if (!options.allowProcessed) {
    where.push({ field: 'processedAt', operator: 'eq', value: null });
  }
  await deps.db.updateMany({
    model: TABLES.webhookReceipts,
    where,
    data: {
      processingJobId: null,
      processingClaimedAt: null
    },
    namespace: deps.namespace
  });
}

type WebhookClaimOutcome =
  | { status: 'completed' }
  | { status: 'deferred'; error: ReturnType<typeof createBillFnError> }
  | { status: 'failed'; error: unknown };

/** Releases any claim whose receipt was neither finalized nor handed off. */
async function withWebhookReceiptClaim(
  deps: ServiceDeps,
  receiptId: string,
  claimId: string,
  run: () => Promise<void>,
  options: { allowProcessed?: boolean } = {}
): Promise<WebhookClaimOutcome> {
  let completed = false;
  try {
    await run();
    completed = true;
    return { status: 'completed' };
  } catch (error) {
    if (isRefundSettlementDeferred(error) || isRefundSettlementContended(error)) {
      return { status: 'deferred', error };
    }
    return { status: 'failed', error };
  } finally {
    if (!completed) {
      try {
        await releaseWebhookReceiptClaim(deps, receiptId, claimId, options);
      } catch {
        trackReconciliationCleanupFailure(deps.metrics, 'receipt-release', receiptId);
      }
    }
  }
}

/** A refused claim can be acknowledged only when the receipt is done or a pending delivery owns it. */
async function classifyRefusedWebhookClaim(deps: ServiceDeps, receiptId: string): Promise<'processed' | 'queued' | 'retry'> {
  try {
    const readReceipt = () => deps.db.findOne<BillFnWebhookReceipt>({
      model: TABLES.webhookReceipts,
      where: [{ field: 'id', operator: 'eq', value: receiptId }],
      namespace: deps.namespace
    });
    const receipt = await readReceipt();
    if (receipt?.processedAt) {
      return 'processed';
    }
    const claimId = receipt?.processingJobId;
    const claimedAt = Date.parse(receipt?.processingClaimedAt ?? '');
    if (
      !receipt || !deps.queue || !claimId || claimId.includes(WEBHOOK_RUN_CLAIM_SEPARATOR) ||
      !Number.isFinite(claimedAt) || deps.now().getTime() - claimedAt >= WEBHOOK_RECEIPT_CLAIM_LEASE_MS
    ) {
      return 'retry';
    }
    const owner = await getReconciliationJobRecord(deps, claimId);
    if (
      owner?.kind === 'webhook-event' && owner.status === 'pending' && owner.attempts === 0 &&
      owner.provider === receipt.provider && owner.providerEventId === receipt.providerEventId &&
      owner.payload?.[WEBHOOK_DELIVERY_HANDOFF] === true
    ) {
      const current = await readReceipt();
      if (current?.processedAt) {
        return 'processed';
      }
      if (
        current?.processingJobId === claimId && current.processingClaimedAt === receipt.processingClaimedAt &&
        deps.now().getTime() - claimedAt < WEBHOOK_RECEIPT_CLAIM_LEASE_MS
      ) {
        return 'queued';
      }
    }
  } catch {
    // A failed read leaves ownership unknown.
  }
  return 'retry';
}

/**
 * Saves what a redelivery reports. The adapter may have read a newer state for it, such as a charge returned in full
 * since the first delivery; the payload then keeps, and this returns, when BillFn received that state.
 */
async function updateWebhookReceiptPayload(
  deps: ServiceDeps, receipt: BillFnWebhookReceipt, claimId: string, previous: BillFnWebhookReceipt | null
) {
  const before = deserializeParsedWebhookEvent(asRecord(previous?.rawPayload)?.parsed);
  const parsed = asRecord(asRecord(receipt.rawPayload)?.parsed);
  const sameState = before?.billingState?.subscriptionStatus === deserializeParsedWebhookEvent(parsed)?.billingState?.subscriptionStatus;
  const receivedAt = !before || sameState ? before?.receivedAt : receipt.createdAt;
  await deps.db.update({
    model: TABLES.webhookReceipts,
    where: [
      { field: 'id', operator: 'eq', value: receipt.id },
      { field: 'processingJobId', operator: 'eq', value: claimId }
    ],
    data: {
      eventType: receipt.eventType,
      signatureVerified: receipt.signatureVerified,
      rawPayload: receivedAt ? { ...receipt.rawPayload, parsed: { ...parsed, receivedAt } } : receipt.rawPayload
    },
    namespace: deps.namespace
  });
  return receivedAt;
}

async function finalizeWebhookReceipt(deps: ServiceDeps, receiptId: string, claimId: string, conflictMessage: string) {
  const finalized = await deps.db.updateMany({
    model: TABLES.webhookReceipts,
    where: [
      { field: 'id', operator: 'eq', value: receiptId },
      { field: 'processingJobId', operator: 'eq', value: claimId }
    ],
    data: { processingJobId: null, processingClaimedAt: null, processedAt: toIsoString(deps.now()) },
    namespace: deps.namespace
  });
  if (finalized !== 1) {
    throw reconciliationLeaseConflict(conflictMessage, true);
  }
}

function buildReconciliationReceiptClaimId(job: BillFnReconciliationJob) {
  return `${job.id}${WEBHOOK_RUN_CLAIM_SEPARATOR}${job.attempts}`;
}

async function findReconciliationCursor(deps: ServiceDeps, provider: BillingProviderName, cursorKey: string) {
  return deps.db.findOne<BillFnReconciliationCursor>({
    model: TABLES.reconciliationCursors,
    where: [
      { field: 'provider', operator: 'eq', value: provider },
      { field: 'cursorKey', operator: 'eq', value: cursorKey }
    ],
    namespace: deps.namespace
  });
}

async function upsertReconciliationCursor(
  deps: ServiceDeps,
  input: Omit<BillFnReconciliationCursor, 'id' | 'updatedAt'> & { id?: string; updatedAt?: string }
) {
  const existing = await findReconciliationCursor(deps, input.provider, input.cursorKey);
  const record: BillFnReconciliationCursor = {
    id: existing?.id ?? input.id ?? deps.generateId('rcc'),
    provider: input.provider,
    cursorKey: input.cursorKey,
    cursor: input.cursor,
    metadata: input.metadata,
    updatedAt: input.updatedAt ?? toIsoString(deps.now())
  };
  if (existing) {
    return deps.db.update<BillFnReconciliationCursor>({
      model: TABLES.reconciliationCursors,
      where: [{ field: 'id', operator: 'eq', value: existing.id }],
      data: record,
      namespace: deps.namespace
    });
  }
  try {
    return await deps.db.create<BillFnReconciliationCursor>({
      model: TABLES.reconciliationCursors,
      data: record,
      namespace: deps.namespace
    });
  } catch (error) {
    if (!isDuplicateRecordError(error)) {
      throw error;
    }
    const duplicate = await findReconciliationCursor(deps, input.provider, input.cursorKey);
    if (!duplicate) {
      throw error;
    }
    return deps.db.update<BillFnReconciliationCursor>({
      model: TABLES.reconciliationCursors,
      where: [{ field: 'id', operator: 'eq', value: duplicate.id }],
      data: {
        ...record,
        id: duplicate.id
      },
      namespace: deps.namespace
    });
  }
}

function applyVerificationState(
  deps: ServiceDeps,
  input: ApplyVerificationStateInput & { occurredAt: string }
): Promise<ProjectionResult | null>;
function applyVerificationState(
  deps: ServiceDeps,
  input: ApplyVerificationStateInput & { occurredAt?: undefined }
): Promise<ProjectionResult>;
function applyVerificationState(
  deps: ServiceDeps,
  input: ApplyVerificationStateInput | RetiredPriceStateInput
): Promise<ProjectionResult | null>;
async function applyVerificationState(
  deps: ServiceDeps,
  input: ApplyVerificationStateInput | RetiredPriceStateInput
): Promise<ProjectionResult | null> {
  if (!input.price && input.chargeUnconfirmed) return null;
  const observing = !input.price && !reducesAccess(input.state);
  const ordersFacts = ordersSubscriptionFacts(
    input.provider ?? input.checkoutSession?.provider ?? input.subscription?.provider ??
      (input.price ? input.price.provider : input.subscription.provider)
  );
  let baseSubscription =
    input.subscription ??
    (input.price
      ? await findSubscriptionByProviderRef(
          deps,
          input.price.provider,
          input.state.providerSubscriptionId,
          input.state.providerChargeId,
          input.checkoutSession?.checkoutSessionId
        )
      : null);
  let subscription: BillFnSubscription | null = null;
  let timestamp = toIsoString(deps.now());
  let liveStateSuperseded = false;
  let providerStateRaced: { priceId: string } | undefined;
  // A read is superseded by an event newer than its start; a committed mutation only by one after its commit.
  const supersededBefore = input.committedAt ?? input.liveStateObservedAt;
  // The provider change this call applies, which keys its cancellation: the same across the write's retries.
  const providerChangeKey =
    input.providerEventId ?? input.committedAt ?? input.liveStateObservedAt ?? input.occurredAt ?? timestamp;

  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (
      input.requiredReference &&
      (!baseSubscription || baseSubscription.provider !== input.subscription?.provider ||
        !matchesProviderStateReference(baseSubscription, input.state, input.requiredReference, Boolean(input.price)) ||
        ((!input.price || input.liveStateObservedAt) && baseSubscription.providerSubscriptionId !== input.subscription?.providerSubscriptionId))
    ) {
      // Retry only while this row still holds the reference that authorized revocation.
      return null;
    }
    if (
      input.chargeBinding !== undefined && baseSubscription &&
      (baseSubscription.providerChargeId ?? null) !== input.chargeBinding &&
      baseSubscription.providerChargeId !== input.state.providerChargeId
    ) {
      // Another charge bound since the notice was classified: retry, so the notice is classified against it again.
      // A window-read failure, so a queued delivery is retried like any unread window event rather than dead-lettered.
      throw windowReadFailed('Another charge was bound while the provider was read; the notice is retried against it');
    }
    if (input.revocationRead && baseSubscription && input.subscription && lostAccessSinceRead(input.subscription, baseSubscription, input.state)) {
      // A concurrent write took access away after the read started; the read's older access does not restore it. The
      // notice is retried, so it settles only once a read confirms it against the current row.
      throw windowReadFailed('Access was removed while the provider was read; the notice is retried against the current row');
    }
    if (input.revocationRead && baseSubscription && input.subscription && regainedAccessSinceRead(input.subscription, baseSubscription, input.state)) {
      // The read was accepted against a row without access. A concurrent write restored it, so the notice is retried and
      // the provider's answer is judged against the row that has access.
      throw windowReadFailed('Access was restored while the provider was read; the notice is retried against the current row');
    }
    if (!input.importReference && isImportPending(baseSubscription)) {
      // Only the import settles its pending row; anything else applies once it is accepted (or deleted).
      throw importPendingConflict();
    }
    if (baseSubscription && baseSubscription.billingAccountId !== input.billingAccount.id) {
      throw createBillFnError({
        code: 'BILLFN_CONFLICT',
        message: 'Provider billing reference belongs to a different billing account'
      });
    }
    if (input.importReference && baseSubscription && baseSubscription.providerSubscriptionId !== input.importReference) {
      // Found by another reference the provider record names: an import never moves its reference onto such a row.
      throw createBillFnError({
        code: 'BILLFN_CONFLICT',
        message: 'The provider record names a reference another subscription holds'
      });
    }
    const order = baseSubscription && input.occurredAt ? orderProviderEvent(baseSubscription, input.occurredAt) : 'apply';
    if (attempt === 0) {
      // Recorded whether the state is applied, skipped or superseded: the record depends on no stored row.
      await unlessStateMustLand(input, () => recordVerifiedTrial(deps, trialStorage, {
        billingAccountId: input.billingAccount.id,
        provider: input.price ? input.price.provider : input.subscription.provider,
        state: input.state,
        checkoutReferenceId: input.trialCheckoutReference
      }).catch((error) => {
        input.onTrialError?.(error);
        if (order !== 'skip' || !input.onTrialError) throw error;
      }));
    }
    // The plan and the charge each have their own time: the newest message that names one decides it.
    const named = ordersFacts && baseSubscription ? await namedFacts(deps, input, baseSubscription) : null;
    // An event applied after a live read started, or at that moment, is newer than what the read returned:
    // the read only links its references and the subscription keeps the event's state.
    liveStateSuperseded = Boolean(baseSubscription && !input.occurredAt && supersededBefore &&
      (named?.tieLost || isProviderEventOlderThanSubscription(baseSubscription, supersededBefore)));
    if (baseSubscription && named && (order !== 'apply' || liveStateSuperseded)) {
      // Inside a committed mutation's window the read decides the plan. A replaced provider subscription names none.
      const { providerSubscriptionId: reference } = input.state;
      const replaced = reference && baseSubscription.providerSubscriptionId && reference !== baseSubscription.providerSubscriptionId;
      const written = await writeLateFacts(deps, input, baseSubscription, order === 'reconcile' || replaced ? { ...named, plan: null } : named);
      if (written) {
        baseSubscription = written;
        continue;
      }
    }
    // A concurrent verification can make a payment notice older than the stored state during a retry.
    if (baseSubscription && order !== 'apply') {
      await recordLateCheckoutPayment(deps, input.checkoutSession, baseSubscription, input.state, {
        type: input.providerEventType, occurredAt: input.occurredAt, alreadySettledOnly: true
      });
    }
    if (baseSubscription && order === 'skip') {
      await completeTermRevocation(deps, baseSubscription, input);
      // The older event's state is skipped, but a reference it adds still belongs to this subscription.
      if (input.price) {
        await linkSkippedEventReferences(deps, baseSubscription, input.state);
      } else {
        await linkRetiredPriceCharge(deps, baseSubscription, input.state);
      }
      return null;
    }
    if (baseSubscription && order === 'reconcile') {
      // Never applied over the committed mutation; without a queue a failed read fails this call, so it is retried.
      await reconcileMutationWindowEvent(deps, baseSubscription, input);
      return null;
    }
    if (observing && !input.liveStateObservedAt) {
      return null;
    }

    // An event applied while a committed mutation was in flight is reconciled by the caller.
    providerStateRaced =
      baseSubscription &&
      input.committedAt &&
      input.liveStateObservedAt &&
      isProviderEventOlderThanSubscription(baseSubscription, input.liveStateObservedAt)
        ? { priceId: baseSubscription.priceId }
        : undefined;
    const writeTime = deps.now();
    timestamp = nextSubscriptionUpdatedAt(writeTime, baseSubscription?.updatedAt);
    if (baseSubscription && liveStateSuperseded) {
      const references = input.price ? linkLiveReadReferences(baseSubscription, input, timestamp) : null;
      const linked = await addLateRecurringPurchase(deps, baseSubscription, references, input);
      if (!linked) {
        subscription = baseSubscription;
        break;
      }
      // An import that adds its marker or references to an accepted row records its audit first.
      if (await updateSubscriptionAfterImportAudit(deps, baseSubscription, linked, input.importAudit)) {
        subscription = linked;
        break;
      }
      const current = await reloadAfterLostWrite(deps, input, baseSubscription);
      if (!current && !input.importReference) {
        throw createBillFnError({
          code: 'BILLFN_CONFLICT',
          message: 'Subscription changed while applying provider state'
        });
      }
      baseSubscription = current;
      await Promise.resolve();
      continue;
    }
    // A state write closes the window of an earlier committed mutation; a committed mutation opens its own.
    const merged = input.price
      ? mergeJson(mergeJson(input.metadataDefaults, baseSubscription?.metadata), input.state.raw)
      : baseSubscription?.metadata;
    const mergedMetadata = input.keepMutationWindow ? merged : withoutMutationWindow(merged);
    const providerStateAt = providerStateTimeFor(input.occurredAt, supersededBefore, baseSubscription);
    // Catalog-free revocation keeps the current row's selection, including after a lost write.
    const selected = ordersFacts && baseSubscription ? named?.plan : input.price && { plan: input.plan, price: input.price };
    const { planKey, priceId, provider } = selected
      ? { planKey: selected.plan.planKey, priceId: selected.price.priceId, provider: selected.price.provider }
      : (baseSubscription ?? input.subscription)!;
    const previousKind = baseSubscription &&
      baseSubscription.priceId === priceId &&
      baseSubscription.provider === provider &&
      baseSubscription.planKey === planKey
      ? storedPriceKind(baseSubscription)
      : undefined;
    const subscriptionId = baseSubscription?.id ?? deps.generateId('sub');
    const providerChargeId = (input.price && !named?.keepsCharge ? input.state.providerChargeId : undefined) ?? baseSubscription?.providerChargeId;
    const priceKind = previousKind ?? selected?.price.kind ??
      (ordersFacts && baseSubscription ? knownPriceKind(deps, baseSubscription) : undefined) ?? input.price?.kind;
    const keepsRenewal = priceKind === 'subscription' && baseSubscription?.provider === 'dodo' &&
      knownPriceKind(deps, baseSubscription) === 'subscription' && isUnnamedPayment(input.providerEventType, input.state);
    const status = observing && baseSubscription ? baseSubscription.status : input.state.subscriptionStatus;
    const checkout = input.checkoutSession;
    // Commit the settlement marker with the purchase so admission works even on adapters without transactions.
    let settlement: Awaited<ReturnType<typeof checkoutSettlement>> = {};
    if (checkout?.expiresAt && checkout.billingAccountId === input.billingAccount.id && checkout.provider === provider &&
      input.state.checkoutStatus === 'succeeded' && !awaitsPayment(status) && !observing &&
      (priceKind !== 'one_time' || checkoutPaymentCharge(checkout, input.state, input.providerEventType))) {
      settlement = await checkoutSettlement(deps, checkout, baseSubscription);
    }
    const storedChargePrice = baseSubscription?.metadata?.[CHARGE_PRICE_METADATA_KEY];
    // A charge kept through a price change that cannot be recorded has no known price, unless one is stored for it.
    const losesChargePrice = providerChargeId && baseSubscription?.providerChargeId === providerChargeId &&
      (baseSubscription.planKey !== planKey || baseSubscription.priceId !== priceId) &&
      asRecord(storedChargePrice)?.providerChargeId !== providerChargeId;
    const keptFacts = {
      [PURCHASED_AT_METADATA_KEY]: baseSubscription?.metadata?.[PURCHASED_AT_METADATA_KEY],
      [CHARGE_PRICE_METADATA_KEY]: losesChargePrice ? { providerChargeId } : storedChargePrice
    };
    const facts = await unlessStateMustLand(input, async () => {
      const row = baseSubscription ?? { id: subscriptionId, billingAccountId: input.billingAccount.id, createdAt: timestamp };
      const previousPurchaseTime = await readPurchaseTime(deps, baseSubscription);
      const purchasedAt = purchaseTimeForWrite(deps, input, priceKind, status, baseSubscription, previousPurchaseTime, writeTime);
      const chargePrice = await chargePriceForWrite(deps, input, baseSubscription, { planKey, priceId, providerChargeId });
      if (purchasedAt !== undefined && purchasedAt !== previousPurchaseTime) {
        await attestSubscriptionFact(deps, row, PURCHASE_TIME_ATTESTATION, [purchasedAt], writeTime);
      }
      if (chargePrice?.priceId && chargePrice !== storedChargePrice) {
        await attestSubscriptionFact(deps, row, CHARGE_PRICE_ATTESTATION, chargePriceFacts(chargePrice), writeTime);
      }
      return {
        [PURCHASED_AT_METADATA_KEY]: purchasedAt === undefined ? undefined : { subscriptionId, purchasedAt },
        [CHARGE_PRICE_METADATA_KEY]: chargePrice
      };
    });
    const term = await accessTermForWrite(deps, input, baseSubscription, subscriptionId, timestamp, writeTime);
    const providerSubscriptionId = (input.price && input.state.providerSubscriptionId) ?? baseSubscription?.providerSubscriptionId;
    const providerCheckoutId = input.checkoutSession?.providerCheckoutId ?? baseSubscription?.providerCheckoutId;
    const keptRecurring = baseSubscription?.metadata?.[RECURRING_PURCHASE_KEY];
    const recurring = await unlessStateMustLand(input, async () => ({
      value: await recurringPurchaseForWrite(
        deps, baseSubscription, { id: subscriptionId, billingAccountId: input.billingAccount.id, createdAt: timestamp },
        { priceKind, status, providerChargeId, providerSubscriptionId, providerCheckoutId }, input.state, writeTime, Boolean(input.importReference)
      )
    }));
    const recurringValue = recurring ? recurring.value : keptRecurring;
    const termMetadata = asRecord(term === undefined ? baseSubscription?.metadata?.[ACCESS_TERM_METADATA_KEY] : term);
    const confirmedTerm = term?.paidAt || (term === undefined && termMetadata && baseSubscription?.currentPeriodStart);
    let revocation = knownRevocation(baseSubscription);
    if (confirmedTerm && input.state.subscriptionStatus === 'canceled') {
      const observedAt = accessTime(writeTime, input.receivedAt, input.committedAt);
      revocation = revocationBoundary(baseSubscription, input, observedAt);
      if (!revocation.signed && baseSubscription?.provider === 'dodo' && baseSubscription.status !== 'canceled' &&
          input.liveStateObservedAt && !input.committedAt && !input.receivedAt && namesTermCharge(baseSubscription, input.state)) {
        revocation = await queuedDodoRevocationBoundary(deps, baseSubscription, observedAt);
      }
    } else if (term?.paidAt && baseSubscription && reversesTermRevocation(baseSubscription, input)) {
      revocation = { signed: false };
    }
    const metadata = {
      ...mergedMetadata,
      // Provider and checkout metadata cannot override the verified kind, including after a catalog edit.
      [PRICE_KIND_METADATA_KEY]: priceKind,
      [SETTLED_CHECKOUT_METADATA_KEY]: baseSubscription?.metadata?.[SETTLED_CHECKOUT_METADATA_KEY],
      ...settlement,
      ...(facts ?? keptFacts),
      ...(recurringValue !== undefined || mergedMetadata?.[RECURRING_PURCHASE_KEY] !== undefined
        ? { [RECURRING_PURCHASE_KEY]: recurringValue } : {}),
      [ACCESS_TERM_METADATA_KEY]: termMetadata ? withRevocationSigned(termMetadata, revocation.signed) : undefined,
      ...(providerStateAt
        ? {
            [PROVIDER_EVENT_OCCURRED_AT_METADATA_KEY]: providerStateAt,
            ...(input.committedAt ? { [PROVIDER_MUTATION_STARTED_AT_METADATA_KEY]: input.liveStateObservedAt } : {})
          }
        : {}),
      ...(ordersFacts && factTimes(baseSubscription, input.occurredAt, providerStateAt, {
        plan: Boolean(baseSubscription ? named?.plan : input.namesPlan),
        charge: providerChargeId !== baseSubscription?.providerChargeId || Boolean(named?.charge)
      })),
      // A row an import creates stays pending until `settleImportBinding` accepts it.
      ...(input.importReference && !baseSubscription ? { [BILLFN_IMPORT_PENDING_METADATA_KEY]: true } : {})
    };

    const firstStart = term?.paidAt && !baseSubscription?.currentPeriodStart ? term.paidAt : undefined;
    const firstEnd = term && firstStart ? toIsoString(new Date(accessTermEnd(Date.parse(firstStart), term))) : undefined;
    const nextState: BillFnSubscription = {
      id: subscriptionId,
      billingAccountId: input.billingAccount.id,
      planKey,
      priceId,
      provider,
      providerSubscriptionId,
      providerCheckoutId,
      providerChargeId,
      status: confirmedTerm && revocation.at ? 'canceled' : input.state.subscriptionStatus,
      currentPeriodStart: termMetadata ? baseSubscription?.currentPeriodStart ?? firstStart : input.state.currentPeriodStart ?? baseSubscription?.currentPeriodStart,
      currentPeriodEnd: termMetadata ? baseSubscription?.currentPeriodEnd ?? firstEnd
        : input.state.currentPeriodEnd ?? baseSubscription?.currentPeriodEnd,
      autoRenew: (keepsRenewal ? undefined : input.state.autoRenew) ?? baseSubscription?.autoRenew ?? false,
      metadata,
      createdAt: baseSubscription?.createdAt ?? timestamp,
      updatedAt: timestamp,
      cancelAt: baseSubscription?.cancelAt,
      canceledAt: termMetadata ? revocation.at : input.state.subscriptionStatus === 'canceled' ? timestamp : baseSubscription?.canceledAt,
      trialEnd: baseSubscription?.trialEnd
    };
    // A linked read may supersede a notice without changing the state that grants access.
    const record = observing && baseSubscription ? { ...baseSubscription, metadata, updatedAt: timestamp } : nextState;

    if (baseSubscription) {
      // A reference this write drops is recorded as replaced before it, so no failure or interruption
      // after the write lets an event on it bootstrap another subscription; one a committed mutation
      // cannot record is saved pending with the write. A pending one is recorded before this write
      // clears it, the order `namesReplacedReference` reads against.
      const pending = await recordDroppedReferences(deps, baseSubscription, record, Boolean(input.committedAt));
      Object.assign(record, withPendingReplacements(record.metadata, pending));
      // Every update is ordered against the row it was computed from, so a provider-state time and the
      // pending references it clears always come from the row it replaces. A re-import of an accepted row
      // records its audit first. The renewal or cancellation this write makes commits with it.
      if (
        await updateSubscriptionAfterImportAudit(
          deps,
          baseSubscription,
          record,
          input.importAudit,
          subscriptionLifecycleEvents(baseSubscription, record, providerChangeKey)
        )
      ) {
        subscription = record;
        break;
      }
      // A lost race leaves its records: a reference the winner keeps is held, so its events still link to it.
      const current = await reloadAfterLostWrite(deps, input, baseSubscription);
      if (!current && !input.importReference) {
        throw createBillFnError({
          code: 'BILLFN_CONFLICT',
          message: 'Subscription changed while applying provider event state'
        });
      }
      baseSubscription = current;
      await Promise.resolve();
      continue;
    }

    try {
      subscription = await deps.db.create<BillFnSubscription>({
        model: TABLES.subscriptions,
        data: record,
        namespace: deps.namespace
      });
      break;
    } catch (error) {
      if (!isDuplicateRecordError(error)) {
        throw error;
      }
      const duplicate = await findSubscriptionByProviderRef(
        deps,
        provider,
        input.state.providerSubscriptionId,
        input.state.providerChargeId,
        input.checkoutSession?.checkoutSessionId
      );
      if (!duplicate) {
        throw error;
      }
      baseSubscription = duplicate;
      await Promise.resolve();
    }
  }

  if (!subscription) {
    throw createBillFnError({
      code: 'BILLFN_CONFLICT',
      message: 'Unable to apply provider event state after multiple retries'
    });
  }
  // Whether this call records the row's lifecycle event (an import that accepts another run's state records it).
  let recordLifecycle = !liveStateSuperseded && !observing;
  if (input.importReference) {
    const settled = await settleImportBinding(deps, subscription, input.importReference, input.billingAccount.id, input.importAudit);
    subscription = settled.subscription;
    recordLifecycle = (recordLifecycle && settled.ownState) || settled.acceptedHere;
  }

  let checkoutSession = input.checkoutSession;
  if (ordersFacts && input.checkoutSession && liveStateSuperseded && input.state.checkoutStatus !== 'succeeded' && !awaitsPayment(subscription.status)) {
    // The read lost to a newer state that shows the purchase, so its older answer does not reopen the checkout.
    const { providerSubscriptionId = input.checkoutSession.providerSubscriptionId } = subscription;
    checkoutSession = await updateCheckoutSession(deps, input.checkoutSession.checkoutSessionId, { providerSubscriptionId, updatedAt: timestamp });
  } else if (input.checkoutSession) {
    // A recurring purchase's checkout follows the subscription's charge; a reserved one keeps the charge that paid it.
    const state = ordersFacts && input.price?.kind === 'subscription' && !input.checkoutSession.expiresAt
      ? { ...input.state, providerChargeId: subscription.providerChargeId ?? input.state.providerChargeId } : input.state;
    checkoutSession = await writeCheckoutSessionState(deps, input.checkoutSession, state, subscription, timestamp, input.providerEventType);
    await recordLateCheckoutPayment(deps, checkoutSession, subscription, input.state, {
      type: input.providerEventType, occurredAt: input.occurredAt
    });
  }
  await releaseFinishedCheckout(deps, checkoutSession, subscription);
  const entitlements = await projectSubscriptionEntitlements(deps, input.billingAccount.id);
  if (subscription.metadata?.[ACCESS_TERM_METADATA_KEY]) {
    subscription = await getSubscriptionById(deps, subscription.id) ?? subscription;
  }
  if (!recordLifecycle) {
    return {
      checkoutSession: checkoutSession ?? input.checkoutSession,
      subscription,
      entitlements,
      providerStateRaced
    };
  }

  await recordBillingEvent(deps, {
    // A provider event keys its lifecycle entry, so applying it again (a reclaimed replay) records it once.
    id: input.providerEventId
      ? buildProviderEventBillingEventId(subscription.provider, input.providerEventId)
      : deps.generateId('evt'),
    billingAccountId: input.billingAccount.id,
    type: `billfn.subscription.${subscription.status}`,
    payload: {
      subscriptionId: subscription.id,
      provider: subscription.provider,
      priceId: subscription.priceId
    },
    createdAt: timestamp
  });

  deps.metrics.track('subscription.updated', {
    provider: subscription.provider,
    status: subscription.status
  });

  return {
    checkoutSession: checkoutSession ?? input.checkoutSession,
    subscription,
    entitlements,
    providerStateRaced
  };
}

/** Applies the state of an event or a read. When it lands without its trial written, the event or read then fails, so that it is tried again. */
async function applyEventState(deps: ServiceDeps, input: ApplyVerificationStateInput | RetiredPriceStateInput) {
  const failures: unknown[] = [];
  const applied = await applyVerificationState(deps, { ...input, onTrialError: (error) => failures.push(error) });
  if (failures.length > 0) throw failures[0];
  return applied;
}

/** Apple keeps ordering the plan and charge with the subscription state. */
function ordersSubscriptionFacts(provider: BillingProviderName) {
  return provider !== 'apple';
}

/** The plan and the payment a message names, each unless a newer message named it. A read also loses a tie against a message. */
async function namedFacts(deps: ServiceDeps, input: ApplyVerificationStateInput | RetiredPriceStateInput, subscription: BillFnSubscription) {
  const { state, price, checkoutSession, providerEventType, refundOrDispute } = input;
  const at = input.occurredAt ?? input.committedAt ?? input.liveStateObservedAt;
  const order = (key: string) => compareFactTime(subscription, key, at);
  const tied = (key: string) => Boolean(subscription.metadata?.[key]) && order(key) === 0;
  const tieLost = Boolean(input.liveStateObservedAt && !input.committedAt) && (tied(PLAN_OCCURRED_AT_METADATA_KEY) || tied(CHARGE_OCCURRED_AT_METADATA_KEY));
  const takesPlan = price && input.namesPlan !== false && order(PLAN_OCCURRED_AT_METADATA_KEY) >= 0 && !tieLost;
  const plan: CatalogSelection | null = !takesPlan ? null : input.namesPlan ? input
    : await resolveNamedPlan(deps, price.provider, { type: 'subscription.read', billingState: state }, subscription, checkoutSession);
  const stored = subscription.providerChargeId;
  const charge = state.providerChargeId;
  const pays = !refundOrDispute && price && providerEventType === 'payment.succeeded' && state.providerSubscriptionId ? charge : undefined;
  // Of two payments of one time the greater id wins, whichever arrives last.
  const older = order(CHARGE_OCCURRED_AT_METADATA_KEY) < 0 ||
    (tied(CHARGE_OCCURRED_AT_METADATA_KEY) && compareCodeUnits(charge ?? '', stored ?? '') < 0);
  const takesCharge = pays && !older && state.providerSubscriptionId === subscription.providerSubscriptionId &&
    !(await isProviderReferenceHeldElsewhere(deps, subscription, 'providerChargeId', pays));
  // A read or mutation repeats the charge it was asked with, and a checkout's read its first charge.
  const checkoutId = checkoutSession?.providerCheckoutId;
  const replacesUnpaid = price?.kind === 'subscription' && knownPriceKind(deps, subscription) === 'subscription' &&
    checkoutId && checkoutId === subscription.providerCheckoutId &&
    (state.paymentProviderCheckoutId ?? checkoutId) === checkoutId && stored && state.replacedUnpaidChargeId === stored &&
    paymentAccountMatches(subscription.billingAccountId, state);
  const repeats = input.liveStateObservedAt && !replacesUnpaid && (charge === input.subscription?.providerChargeId || (checkoutSession &&
    !awaitsPayment(subscription.status) && knownPriceKind(deps, subscription) === 'subscription'));
  const keepsCharge = stored && charge && stored !== charge && (pays ? older : repeats || refundOrDispute);
  return { plan, charge: takesCharge ? pays : undefined, keepsCharge, tieLost };
}

/** Writes the plan and charge of a message too old for the row's state and returns the current row, or null when it holds them. */
async function writeLateFacts(
  deps: ServiceDeps, input: ApplyVerificationStateInput | RetiredPriceStateInput, current: BillFnSubscription,
  { plan, charge }: Pick<Awaited<ReturnType<typeof namedFacts>>, 'plan' | 'charge'>
) {
  const at = input.occurredAt ?? input.committedAt ?? input.liveStateObservedAt;
  const { planKey, priceId } = plan ? { planKey: plan.plan.planKey, priceId: plan.price.priceId } : current;
  const providerChargeId = charge ?? current.providerChargeId;
  const moved = planKey !== current.planKey || priceId !== current.priceId;
  const paid = asRecord(current.metadata?.[CHARGE_PRICE_METADATA_KEY]);
  // A plan change or a late charge can make the row's price unusable for the charge.
  const unpriced = charge && charge !== current.providerChargeId
    ? paid && paid.providerChargeId === current.providerChargeId && compareFactTime(current, PLAN_OCCURRED_AT_METADATA_KEY, at) < 0
    : moved && !charge && paid?.providerChargeId !== providerChargeId;
  const facts = {
    [PRICE_KIND_METADATA_KEY]: (moved && plan?.price.kind) || current.metadata?.[PRICE_KIND_METADATA_KEY],
    [CHARGE_PRICE_METADATA_KEY]: unpriced && providerChargeId
      ? { providerChargeId, reported: { planKey, priceId } } : current.metadata?.[CHARGE_PRICE_METADATA_KEY],
    ...factTimes(current, at, null, { plan: Boolean(plan), charge: Boolean(charge) })
  };
  const linked = { ...current, planKey, priceId, providerChargeId, metadata: { ...current.metadata, ...facts } };
  const changesFacts = moved || providerChargeId !== current.providerChargeId ||
    Object.entries(facts).some(([key, fact]) => fact !== current.metadata?.[key]);
  const next = await addLateRecurringPurchase(deps, current, changesFacts ? linked : null, input);
  if (next) {
    if (changesFacts && (moved || next.metadata?.[RECURRING_PURCHASE_KEY] === current.metadata?.[RECURRING_PURCHASE_KEY])) {
      next.updatedAt = nextSubscriptionUpdatedAt(deps.now(), current.updatedAt);
    }
    Object.assign(next, withPendingReplacements(next.metadata, await recordDroppedReferences(deps, current, next, Boolean(input.committedAt))));
    // An import records its operator before the row shows its plan.
    const wrote = await (input.importAudit ? updateSubscriptionAfterImportAudit(deps, current, next, input.importAudit) : writeOrderedSubscription(deps, current, next));
    return wrote ? next : (await getSubscriptionById(deps, current.id)) ?? current;
  }
  // A delivery that failed after that write finishes here.
  if (charge && input.checkoutSession && !input.checkoutSession.expiresAt) {
    await updateCheckoutSession(deps, input.checkoutSession.checkoutSessionId, { providerChargeId: charge });
  }
  if (plan) await projectSubscriptionEntitlements(deps, current.billingAccountId);
  return null;
}

/** The charge that paid this reserved checkout. Only Dodo checkouts are reserved. */
function checkoutPaymentCharge(checkout: BillFnCheckoutSession, state: VerifiedBillingState, eventType?: string) {
  const charge = state.providerChargeId;
  if (!charge || state.checkoutStatus !== 'succeeded' ||
    (state.subscriptionStatus !== 'active' && !provesPayment(checkout.billingAccountId, state))) return;
  // Recurring payments can share the initial payment's subscription and metadata. Only the
  // original payment names this checkout's native session or its already established charge.
  const nativeId = readString(state.raw ?? {}, 'checkout_session_id');
  if (nativeId && checkout.providerCheckoutId && nativeId !== checkout.providerCheckoutId) return;
  const sameSession = nativeId && nativeId === checkout.providerCheckoutId;
  const recurring = chargesSubscription(state);
  if (eventType) {
    if (eventType !== 'payment.succeeded') return;
    const knownPayment = checkout.status === 'succeeded' && checkout.providerChargeId === charge;
    if ((recurring || checkout.providerCheckoutId) && !sameSession && !knownPayment) return;
  } else if (!recurring && checkout.providerCheckoutId && !sameSession && !provesPayment(checkout.billingAccountId, state)) {
    // A live Dodo read can return a one-time payment from elsewhere with its checkout proof removed.
    return;
  }
  return charge;
}

async function linkSkippedCheckoutPayment(
  deps: ServiceDeps,
  checkout: BillFnCheckoutSession,
  subscription: BillFnSubscription,
  state: VerifiedBillingState,
  eventType: string | undefined
) {
  for (let attempt = 0; attempt < CHECKOUT_WRITE_ATTEMPTS; attempt += 1) {
    const current = await getCheckoutSession(deps, checkout.checkoutSessionId);
    if (!current) return;
    const charge = checkoutPaymentCharge(current, state, eventType);
    if (!charge) return;
    if (current.status !== 'succeeded') {
      // An interrupted settlement has a durable purchase but has yet to complete its checkout.
      if (!checkoutSettledBy(current, subscription)) return;
      return writeCheckoutSessionState(deps, current, state, subscription, toIsoString(deps.now()), eventType);
    }
    if (current.providerChargeId) return current;
    const updated = await deps.db.updateMany({
      model: TABLES.checkoutSessions,
      where: [
        { field: 'checkoutSessionId', operator: 'eq', value: current.checkoutSessionId },
        { field: 'status', operator: 'eq', value: current.status },
        checkoutChargeCondition(current)
      ],
      data: { providerChargeId: charge },
      namespace: deps.namespace
    });
    if (updated === 1) return { ...current, providerChargeId: charge };
  }
  throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'Unable to link the checkout payment after multiple retries' });
}

async function recordLateCheckoutPayment(
  deps: ServiceDeps,
  checkout: BillFnCheckoutSession | null | undefined,
  subscription: BillFnSubscription,
  state: VerifiedBillingState,
  event: { type?: string; occurredAt?: string; alreadySettledOnly?: boolean }
) {
  if (!checkout?.expiresAt || checkout.billingAccountId !== subscription.billingAccountId ||
    checkout.provider !== subscription.provider || !state.providerChargeId) return;
  // Keep an older original charge on the checkout even if the subscription has since recorded a renewal.
  if (event.alreadySettledOnly) {
    const linked = await linkSkippedCheckoutPayment(deps, checkout, subscription, state, event.type);
    if (!linked) return;
    checkout = linked;
  }
  const charge = checkoutPaymentCharge(checkout, state, event.type);
  if (!charge || checkout.providerChargeId !== charge) return;
  // A read can grant access before a dated payment arrives. Use the payment's time, never the read's time.
  const occurredAt = event.type === 'payment.succeeded' ? event.occurredAt : undefined;
  const { expiresAt } = checkout;
  if (!occurredAt || !expiresAt || !(Date.parse(occurredAt) >= Date.parse(expiresAt))) return;
  await recordBillingEvent(deps, {
    id: `evt_checkout_paid_after_expiry_${checkout.checkoutSessionId}`,
    billingAccountId: checkout.billingAccountId,
    type: 'checkout.paid_after_expiry',
    payload: {
      checkoutSessionId: checkout.checkoutSessionId,
      subscriptionId: subscription.id,
      provider: checkout.provider,
      expiresAt,
      occurredAt
    },
    createdAt: toIsoString(deps.now())
  });
}

type SubscriptionIdentity = Pick<BillFnSubscription, 'id' | 'billingAccountId' | 'createdAt'>;

type FactSource = Pick<ApplyVerificationStateInput, 'state' | 'committedAt'>;

/**
 * Runs `work` on the billing events. A state that takes access away, or that a change the provider already made
 * returned, does not wait for events that cannot be read or written: the result is then undefined and the caller
 * keeps the facts already stored.
 */
async function unlessStateMustLand<T>({ state, committedAt }: FactSource, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    if (!committedAt && !reducesAccess(state)) throw error;
    return undefined;
  }
}

function subscriptionFactId(subscription: SubscriptionIdentity, facts: unknown[]) {
  const digest = createHash('sha256')
    .update(JSON.stringify([subscription.id, subscription.createdAt, ...facts]))
    .digest('base64url');
  return `evt_subscription_fact_${digest}`;
}

// Versions that did not reserve the metadata keys could store an identical object from a provider.
// Attest each fact by primary key before publishing it in the ordered subscription write.
// An attestation from a losing write is inert: readers only look up the facts on the persisted row.
async function attestSubscriptionFact(deps: ServiceDeps, subscription: SubscriptionIdentity, type: string, facts: unknown[], now: Date) {
  await recordBillingEvent(deps, {
    id: subscriptionFactId(subscription, [type, ...facts]),
    billingAccountId: subscription.billingAccountId,
    type,
    payload: { subscriptionId: subscription.id },
    createdAt: toIsoString(now)
  });
}

async function isSubscriptionFactAttested(deps: ServiceDeps, subscription: SubscriptionIdentity, type: string, facts: unknown[]) {
  const attestation = await findBillingEvent(deps.db, deps.namespace, subscriptionFactId(subscription, [type, ...facts]));
  return attestation?.type === type && attestation.billingAccountId === subscription.billingAccountId;
}

function accessTermFacts({ unit, count, paidAt }: StoredAccessTerm) {
  return [unit, count, paidAt];
}

async function readAccessTerm(deps: ServiceDeps, subscription: BillFnSubscription | null): Promise<StoredAccessTerm | null> {
  const term = asRecord(subscription?.metadata?.[ACCESS_TERM_METADATA_KEY]);
  if (!subscription || !term || !isAccessTerm(term)) return null;
  const { unit, count, paidAt } = term;
  if (paidAt !== null && (typeof paidAt !== 'string' || !Number.isFinite(Date.parse(paidAt)))) return null;
  const value: StoredAccessTerm = { unit, count, paidAt };
  return (await isSubscriptionFactAttested(deps, subscription, ACCESS_TERM_ATTESTATION, accessTermFacts(value))) ? value : null;
}

function accessTime(now: Date, ...reported: (string | null | undefined)[]) {
  for (const value of reported) {
    const time = accessTimestamp(value);
    if (time) return time;
  }
  return toIsoString(now);
}

function accessTimestamp(value?: string | null) {
  const time = value ? parseProviderEventTime(value) : null;
  return time !== null && Number.isFinite(new Date(time).getTime()) ? toIsoString(new Date(time)) : undefined;
}

/** A completed StoreKit transaction or a bound zero-total Dodo payment can start access without dating purchasedAt. */
function confirmsTermPurchase(input: ApplyVerificationStateInput | RetiredPriceStateInput, previous: BillFnSubscription | null) {
  const { state } = input;
  const charge = state.providerChargeId;
  if (state.subscriptionStatus !== 'active' || !charge || (previous?.providerChargeId && previous.providerChargeId !== charge)) return false;
  if (!paymentAccountMatches(input.billingAccount.id, state)) return false;
  if (state.paymentConfirmed === true) return true;
  if (state.accessTermConfirmed === true && state.checkoutStatus === 'succeeded') return true;
  if (state.paymentConfirmed === false || state.checkoutStatus !== 'succeeded') return false;
  const { price } = input;
  if (price?.provider === 'apple') return state.providerProductId === price.providerProductId;
  // Dodo deliberately omits paid proof for a free payment, and withholds it when a checkout read names a different session.
  const payment = state.raw;
  const checkout = input.checkoutSession?.providerCheckoutId ?? previous?.providerCheckoutId;
  return price?.provider === 'dodo' && !chargesSubscription(state) &&
    payment?.payment_id === charge && payment.status === 'succeeded' && payment.total_amount === 0 &&
    (!checkout || payment.checkout_session_id === checkout);
}

async function accessTermForWrite(
  deps: ServiceDeps, input: ApplyVerificationStateInput | RetiredPriceStateInput, previous: BillFnSubscription | null,
  id: string, createdAt: string, now: Date
): Promise<StoredAccessTerm | null | undefined> {
  return unlessStateMustLand(input, async () => {
    const stored = await readAccessTerm(deps, previous);
    if (stored?.paidAt) return stored;
    const term = previous ? stored : input.price?.accessTerm;
    if (!term) return null;
    const { state } = input;
    const paidAt = input.price && confirmsTermPurchase(input, previous) ? accessTime(
      now,
      state.paymentOccurredAt,
      input.price.provider === 'apple' ? state.currentPeriodStart : undefined,
      // Dodo's payment record says only when the payment was created, which can be days before it succeeded. A read
      // that shows it succeeded first therefore dates it by this first confirmed state.
      input.providerEventType === 'payment.succeeded' && !input.untimed ? input.occurredAt : undefined,
      input.receivedAt
    ) : null;
    if (stored && !paidAt) return stored;
    const next: StoredAccessTerm = { unit: term.unit, count: term.count, paidAt };
    await attestSubscriptionFact(deps, previous ?? { id, billingAccountId: input.billingAccount.id, createdAt },
      ACCESS_TERM_ATTESTATION, accessTermFacts(next), now);
    return next;
  });
}

function namesTermCharge(subscription: BillFnSubscription, state: VerifiedBillingState) {
  return Boolean(state.providerChargeId) && subscription.providerChargeId === state.providerChargeId &&
    paymentAccountMatches(subscription.billingAccountId, state);
}

function signedWebhookRevocationTime(provider: BillingProviderName, event: Pick<ParsedProviderEvent, 'type' | 'refund' | 'raw'>) {
  if (event.refund && event.refund.partial !== false && event.refund.scope !== 'transaction') return undefined;
  if (event.refund?.occurredAt) return event.refund.occurredAt;
  // Dodo orders a revocation against the live read, while the signed envelope dates the dispute itself.
  if (provider === 'dodo' && event.type.startsWith('dispute.')) {
    return readString(event.raw, 'timestamp') ?? readString(event.raw, 'created_at') ?? undefined;
  }
  return undefined;
}

/** Use the same boundary the queued notice will apply, including when a partial refund already saw the full return. */
async function queuedDodoRevocationBoundary(deps: ServiceDeps, subscription: BillFnSubscription, observedAt: string): Promise<TermRevocation> {
  const receipts = await deps.db.findMany<Pick<BillFnWebhookReceipt, 'rawPayload' | 'createdAt'>>({
    model: TABLES.webhookReceipts,
    namespace: deps.namespace,
    select: ['rawPayload', 'createdAt'],
    where: [
      { field: 'provider', operator: 'eq', value: 'dodo' },
      { field: 'eventType', operator: 'in', value: ['refund.succeeded', 'dispute.lost', 'dispute.accepted'] },
      { field: 'processedAt', operator: 'eq', value: null }
    ]
  });
  let firstAt = observedAt;
  let firstSigned = false;
  for (const receipt of receipts) {
    const event = deserializeParsedWebhookEvent(asRecord(receipt.rawPayload)?.parsed);
    if (!event?.signatureVerified ||
        event.billingState?.subscriptionStatus !== 'canceled' || !namesTermCharge(subscription, event.billingState)) continue;
    const signedAt = accessTimestamp(event.billingState.accessRevokedAt) ??
      accessTimestamp(signedWebhookRevocationTime('dodo', event));
    // A redelivery may be the first payload on this receipt to have seen the full return.
    const at = signedAt ?? accessTimestamp(event.receivedAt ?? receipt.createdAt);
    const signed = signedAt !== undefined;
    if (at && ((signed && !firstSigned) || (signed === firstSigned && at < firstAt))) {
      firstAt = at;
      firstSigned = signed;
    }
  }
  return { at: firstAt, signed: firstSigned };
}

type TermRevocation = { at?: string; signed: boolean };
type TermRevocationNotice = Pick<ApplyVerificationStateInput, 'state' | 'accessRevokedAt' | 'receivedAt' | 'partialRevocation'>;

/** The stored term with whether `canceledAt` is a signed time of the whole charge's return, not when BillFn saw it. */
function withRevocationSigned(term: Record<string, unknown>, signed: boolean) {
  return { ...term, revocationSigned: signed || undefined };
}

function knownRevocation(subscription?: BillFnSubscription | null): TermRevocation {
  const at = subscription?.canceledAt ?? undefined;
  return { at, signed: at !== undefined && asRecord(subscription?.metadata?.[ACCESS_TERM_METADATA_KEY])?.revocationSigned === true };
}

/**
 * When a term's revocation took effect. The first signed time replaces the time BillFn saw the charge returned, also
 * when it is later, and is itself replaced only by an earlier signed time. Without one the earliest time seen stands.
 */
function revocationBoundary(
  subscription: BillFnSubscription | null | undefined, { state, accessRevokedAt, partialRevocation }: TermRevocationNotice, seenAt?: string
): TermRevocation {
  const known = subscription?.status === 'canceled' ? knownRevocation(subscription) : { signed: false };
  const named = subscription && namesTermCharge(subscription, state);
  if (known.at && !named) return known;
  const signedAt = named ? accessTimestamp(state.accessRevokedAt) ?? accessTimestamp(accessRevokedAt) : undefined;
  // An Apple refund of a part of a transaction does not show when the whole charge was returned.
  const at = signedAt ?? (known.signed || (known.at && partialRevocation) ? undefined : seenAt);
  const replacesSeen = Boolean(signedAt) && !known.signed;
  if (!at || (!replacesSeen && Date.parse(known.at ?? '') <= Date.parse(at))) return known;
  return { at, signed: Boolean(signedAt) };
}

/** A state ordered after the revocation that shows the same charge paid again, such as a reversed refund. */
function reversesTermRevocation(
  subscription: BillFnSubscription, { price, state, occurredAt, liveStateObservedAt }: ApplyVerificationStateInput | RetiredPriceStateInput
) {
  // An active state never changes the row of a retired price.
  if (!price || subscription.status !== 'canceled' || state.subscriptionStatus !== 'active' || state.checkoutStatus !== 'succeeded' ||
      !namesTermCharge(subscription, state)) return false;
  // A repeat signed at the same moment, or a state without a time, does not prove that it came later.
  const at = parseProviderEventTime(occurredAt ?? liveStateObservedAt ?? '');
  const revokedStateAt = parseProviderEventTime(readProviderStateOccurredAt(subscription) ?? subscription.canceledAt ?? '');
  return at !== null && (revokedStateAt === null || at > revokedStateAt);
}

/**
 * Corrects when a canceled purchase was revoked, without applying the state of an older provider event. A repeat
 * projects the account again, because its projection may have failed before.
 */
async function completeTermRevocation(deps: ServiceDeps, subscription: BillFnSubscription, notice: TermRevocationNotice) {
  if (!subscription.metadata?.[ACCESS_TERM_METADATA_KEY] || notice.state.subscriptionStatus !== 'canceled') return;
  let current: BillFnSubscription | null = subscription;
  for (let attempt = 0; current && attempt < 50; attempt += 1) {
    if (current.status !== 'canceled' || !namesTermCharge(current, notice.state) || !(await readAccessTerm(deps, current))?.paidAt) return;
    const known = knownRevocation(current);
    const { at, signed } = revocationBoundary(current, notice, accessTimestamp(notice.receivedAt));
    const metadata = {
      ...current.metadata, [ACCESS_TERM_METADATA_KEY]: withRevocationSigned(asRecord(current.metadata?.[ACCESS_TERM_METADATA_KEY])!, signed)
    };
    if ((at === known.at && signed === known.signed) || await writeOrderedSubscription(deps, current, {
      canceledAt: at, metadata, updatedAt: nextSubscriptionUpdatedAt(deps.now(), current.updatedAt)
    })) {
      await projectSubscriptionEntitlements(deps, current.billingAccountId);
      return;
    }
    current = await getSubscriptionById(deps, current.id);
  }
  if (current) throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'Subscription changed while its access term was updated' });
}

async function readPurchaseTime(deps: ServiceDeps, subscription: BillFnSubscription | null) {
  if (!subscription) return undefined;
  const tracking = asRecord(subscription.metadata?.[PURCHASED_AT_METADATA_KEY]);
  if (!tracking || tracking.subscriptionId !== subscription.id) return undefined;
  const { purchasedAt } = tracking;
  // Null marks a purchase as not yet paid. An older process can move its row on without storing a time, which stays unknown.
  if (typeof purchasedAt !== 'string' && !(purchasedAt === null && awaitsPayment(subscription.status))) return undefined;
  return await isSubscriptionFactAttested(deps, subscription, PURCHASE_TIME_ATTESTATION, [purchasedAt]) ? purchasedAt : undefined;
}

type RecurringPurchase = {
  purchasedAt: string | null;
  providerSubscriptionId?: string;
  providerChargeId?: string;
  chargeOpen: boolean;
  waiting: boolean;
};

function recurringPurchaseFacts(mark: RecurringPurchase) {
  return [mark.purchasedAt, mark.providerSubscriptionId, mark.providerChargeId, mark.chargeOpen, mark.waiting];
}

async function readRecurringPurchase(deps: ServiceDeps, subscription: BillFnSubscription) {
  const mark = asRecord(subscription.metadata?.[RECURRING_PURCHASE_KEY]) as RecurringPurchase | null;
  if (!mark || (mark.purchasedAt !== null && typeof mark.purchasedAt !== 'string') ||
      typeof mark.chargeOpen !== 'boolean' || typeof mark.waiting !== 'boolean' ||
      (mark.providerSubscriptionId !== undefined && typeof mark.providerSubscriptionId !== 'string') ||
      (mark.providerChargeId !== undefined && typeof mark.providerChargeId !== 'string')) return undefined;
  return await isSubscriptionFactAttested(deps, subscription, RECURRING_PURCHASE_ATTESTATION, recurringPurchaseFacts(mark))
    ? mark : undefined;
}

async function describeRecurringPaidTime(deps: ServiceDeps, subscription: BillFnSubscription) {
  if (knownPriceKind(deps, subscription) !== 'subscription') return {};
  const mark = await readRecurringPurchase(deps, subscription);
  return mark?.purchasedAt && mark.providerChargeId && mark.providerSubscriptionId === subscription.providerSubscriptionId
    ? { purchasedAt: mark.purchasedAt } : {};
}

async function recurringPurchaseForWrite(
  deps: ServiceDeps,
  current: BillFnSubscription | null,
  identity: SubscriptionIdentity,
  next: Pick<BillFnSubscription, 'status' | 'providerChargeId' | 'providerSubscriptionId' | 'providerCheckoutId'> & { priceKind?: BillingPriceKind },
  state: VerifiedBillingState,
  now: Date,
  importing = false
) {
  const stored = current?.metadata?.[RECURRING_PURCHASE_KEY];
  if (typeof asRecord(stored)?.purchasedAt === 'string') return stored;
  if (next.priceKind !== 'subscription' || importing ||
      (current && knownPriceKind(deps, current) !== 'subscription')) return undefined;
  const previous = current ? await readRecurringPurchase(deps, current) : undefined;
  const currentCharge = current?.providerChargeId ?? undefined;
  if (current && (!previous || previous.providerChargeId !== currentCharge ||
      (previous.providerSubscriptionId && previous.providerSubscriptionId !== current.providerSubscriptionId) ||
      (previous.waiting && !awaitsPayment(current.status)))) return undefined;

  const { paymentConfirmed, paymentProviderCheckoutId, providerSubscriptionId, providerChargeId, replacedUnpaidChargeId } = state;
  const nextCharge = next.providerChargeId ?? undefined;
  const nextSubscription = next.providerSubscriptionId ?? undefined;
  const keepsCharge = nextCharge === currentCharge;
  const store = async (mark: RecurringPurchase) => {
    const facts = recurringPurchaseFacts(mark);
    const previousFacts = previous && recurringPurchaseFacts(previous);
    if (previousFacts && facts.every((value, index) => value === previousFacts[index])) return stored;
    await attestSubscriptionFact(deps, current ?? identity, RECURRING_PURCHASE_ATTESTATION, facts, now);
    return mark;
  };
  // The kept record follows a status this write stores, so that only an older core leaves a paid status marked as waiting.
  const preserve = () => {
    if (!keepsCharge || nextSubscription !== (current?.providerSubscriptionId ?? undefined)) return undefined;
    return previous && next.status !== current?.status ? store({ ...previous, waiting: awaitsPayment(next.status) }) : stored;
  };
  // A notice can name the next charge before its payment event: only the proof of exactly that charge then gives the date.
  const namesNextCharge = paymentConfirmed === undefined && previous && !previous.chargeOpen && !keepsCharge &&
    providerSubscriptionId && providerChargeId;
  if ((paymentConfirmed === undefined && !namesNextCharge) ||
      (paymentProviderCheckoutId && paymentProviderCheckoutId !== next.providerCheckoutId) ||
      (providerSubscriptionId && providerSubscriptionId !== nextSubscription) ||
      !paymentAccountMatches(identity.billingAccountId, state)) return preserve();
  // Only the charge this write will hold can give the date, including on an overtaken read.
  if (providerChargeId !== nextCharge || (current?.providerSubscriptionId && nextSubscription !== current.providerSubscriptionId) ||
      (previous?.chargeOpen && !keepsCharge && replacedUnpaidChargeId !== currentCharge)) return preserve();
  if (paymentConfirmed === true && (!providerChargeId || !providerSubscriptionId ||
      awaitsPayment(state.subscriptionStatus) || state.subscriptionStatus === 'trialing')) {
    return preserve();
  }
  return store({
    purchasedAt: paymentConfirmed === true ? toIsoString(now) : null,
    providerSubscriptionId: nextSubscription,
    providerChargeId: nextCharge,
    chargeOpen: (paymentConfirmed ?? false) === false && Boolean(nextCharge) && (!keepsCharge || previous?.chargeOpen === true),
    waiting: awaitsPayment(next.status)
  });
}

/** Attach proof to the same ordered write that leaves the charge on the row. */
async function addLateRecurringPurchase(
  deps: ServiceDeps,
  current: BillFnSubscription,
  linked: BillFnSubscription | null,
  input: FactSource
) {
  const stored = current.metadata?.[RECURRING_PURCHASE_KEY];
  if (asRecord(stored)?.purchasedAt !== null) return linked;
  const next = linked ?? current;
  const written = await unlessStateMustLand(input, async () => ({
    mark: await recurringPurchaseForWrite(deps, current, current, { ...next, priceKind: knownPriceKind(deps, next) }, input.state, deps.now())
  }));
  if (!written || written.mark === stored) return linked;
  return {
    ...next,
    metadata: { ...next.metadata, [RECURRING_PURCHASE_KEY]: written.mark },
    updatedAt: nextSubscriptionUpdatedAt(new Date(0), current.updatedAt)
  };
}

function awaitsPayment(status: SubscriptionStatus) {
  return status === 'pending' || status === 'failed';
}

/** The kind the purchase was sold as; from the catalog while the row does not say. */
function knownPriceKind(deps: ServiceDeps, subscription: BillFnSubscription) {
  return storedPriceKind(subscription) ?? findSubscriptionPrice(deps.catalog, subscription)?.kind;
}

/**
 * Whether an event is a payment that names no single subscription. It says nothing about a renewal, although its state
 * reports `autoRenew: false` like a one-time purchase. A payment whose money went back (`canceled`) is not one.
 */
function isUnnamedPayment(eventType: string | undefined, state: VerifiedBillingState) {
  return eventType !== undefined && !eventType.startsWith('subscription.') &&
    !state.providerSubscriptionId && state.subscriptionStatus !== 'canceled';
}

/** The price a charge paid. Without `priceId` BillFn does not know it; `reported` is then the first price the provider named for it. */
type ChargePrice = { providerChargeId: string; planKey?: string; priceId?: string; priceKind?: BillingPriceKind; reported?: { planKey: string; priceId: string } };

function chargePriceFacts({ providerChargeId, planKey, priceId, priceKind }: ChargePrice) {
  return [providerChargeId, planKey, priceId, priceKind];
}

/** The stored price of the subscription's current charge, unknown without its proof; undefined while the charge paid the subscription's own. */
async function readChargePrice(deps: ServiceDeps, subscription: BillFnSubscription) {
  const stored = asRecord(subscription.metadata?.[CHARGE_PRICE_METADATA_KEY]) as ChargePrice | null;
  if (!stored || !subscription.providerChargeId || stored.providerChargeId !== subscription.providerChargeId) return undefined;
  return stored.priceId && await isSubscriptionFactAttested(deps, subscription, CHARGE_PRICE_ATTESTATION, chargePriceFacts(stored))
    ? stored
    : { providerChargeId: stored.providerChargeId, reported: stored.reported };
}

/**
 * The charge price a write keeps when it changes the subscription's price but not its charge. A plan change BillFn
 * made knows it from the subscription as it was before the provider was asked. A price the provider reports by
 * itself does not say whether the charge paid the earlier price or this one, so the charge's price is then unknown.
 * It stays unknown when the first such report, made while BillFn's own change was under way, named another price.
 */
async function chargePriceForWrite(
  deps: ServiceDeps,
  input: ApplyVerificationStateInput | RetiredPriceStateInput,
  current: BillFnSubscription | null,
  next: Pick<BillFnSubscription, 'planKey' | 'priceId' | 'providerChargeId'>
): Promise<ChargePrice | undefined> {
  const { providerChargeId } = next;
  if (!current || !providerChargeId || current.providerChargeId !== providerChargeId) return undefined;
  const asked = input.committedAt && input.subscription?.providerChargeId === providerChargeId ? input.subscription : undefined;
  if (asked) {
    const latest = await readChargePrice(deps, current);
    const reported = latest?.reported;
    if (latest && !latest.priceId && (reported?.planKey !== next.planKey || reported.priceId !== next.priceId)) return latest;
  }
  const before = asked ?? current;
  const stored = await readChargePrice(deps, before);
  const { planKey, priceId } = stored ?? before;
  if (planKey === next.planKey && priceId === next.priceId) return undefined;
  if (stored) return stored;
  return asked
    ? { providerChargeId, planKey, priceId, priceKind: knownPriceKind(deps, asked) }
    : { providerChargeId, reported: { planKey: next.planKey, priceId: next.priceId } };
}

/** Only the adapter's proof counts as a payment, no status does. One that names another billing account proves nothing. */
function provesPayment(billingAccountId: string, state: VerifiedBillingState) {
  return state.paymentConfirmed === true && paymentAccountMatches(billingAccountId, state);
}

function paymentAccountMatches(billingAccountId: string, { billfnBillingAccountId, raw }: VerifiedBillingState) {
  const named = [billfnBillingAccountId, readString(asRecord(asRecord(raw)?.metadata) ?? {}, BILLING_ACCOUNT_METADATA_KEY)];
  return named.every((account) => !account || account === billingAccountId);
}

/**
 * The paid time a write stores, only for a purchase whose price is one-time before and after the write: a time once
 * its payment is proven, null while it waits for its payment, and nothing in any other state without proof. That last
 * state comes from a provider package that sends no proof, so a proof that comes later is not from the day it was paid.
 */
function purchaseTimeForWrite(
  deps: ServiceDeps,
  input: ApplyVerificationStateInput | RetiredPriceStateInput,
  kind: BillingPriceKind | undefined,
  status: SubscriptionStatus,
  subscription: BillFnSubscription | null,
  purchasedAt: string | null | undefined,
  now: Date
) {
  if (typeof purchasedAt === 'string') return purchasedAt;
  const previousKind = subscription ? knownPriceKind(deps, subscription) : kind;
  if (previousKind !== 'one_time' || (kind ?? previousKind) !== 'one_time') return undefined;
  // A row without the mark is history this version did not store, or a purchase that left the waiting states undated.
  if (subscription && purchasedAt === undefined) return undefined;
  if (awaitsPayment(status)) return null;
  const { providerChargeId } = input.state;
  const chargeMatches = !subscription || (Boolean(providerChargeId) && (subscription.providerChargeId ?? providerChargeId) === providerChargeId);
  return chargeMatches && provesPayment(input.billingAccount.id, input.state) ? toIsoString(now) : undefined;
}

/**
 * The row to retry a lost ordered write against: the row again, or for an
 * import the row that holds its reference now (null when none does, and the
 * import creates one), so the import never writes its reference back onto a
 * row a writer took it from.
 */
function reloadAfterLostWrite(deps: ServiceDeps, input: ApplyVerificationStateInput | RetiredPriceStateInput, subscription: BillFnSubscription) {
  return input.importReference && input.price
    ? findSubscriptionByProviderRef(deps, input.price.provider, input.importReference)
    : getSubscriptionById(deps, subscription.id);
}

/**
 * The provider-state time a write saves: the event's time, or for live state
 * the read start (a committed mutation: its commit), never moving the stored
 * time backwards on any path. Null when the state carries no time.
 */
function providerStateTimeFor(
  occurredAt: string | undefined,
  liveStateAt: string | undefined,
  subscription: BillFnSubscription | null
) {
  const stateAt = occurredAt ?? liveStateAt;
  return stateAt ? laterProviderEventTime(readProviderStateOccurredAt(subscription), stateAt) : null;
}

/**
 * The subscription row after a live provider read that an applied event has
 * superseded: missing provider references and metadata keys from the read are
 * added and every state field is kept. Returns null when the read adds neither.
 */
function linkLiveReadReferences(
  subscription: BillFnSubscription,
  input: Pick<ApplyVerificationStateInput, 'state' | 'checkoutSession' | 'metadataDefaults'>,
  timestamp: string
): BillFnSubscription | null {
  const providerSubscriptionId = subscription.providerSubscriptionId ?? input.state.providerSubscriptionId;
  const providerCheckoutId = subscription.providerCheckoutId ?? input.checkoutSession?.providerCheckoutId;
  const providerChargeId = subscription.providerChargeId ?? input.state.providerChargeId;
  const addsMetadata = Object.keys(input.metadataDefaults ?? {}).some((key) => subscription.metadata?.[key] === undefined);
  if (
    providerSubscriptionId === subscription.providerSubscriptionId &&
    providerCheckoutId === subscription.providerCheckoutId &&
    providerChargeId === subscription.providerChargeId &&
    !addsMetadata
  ) {
    return null;
  }
  const metadata = addsMetadata ? { ...input.metadataDefaults, ...subscription.metadata } : subscription.metadata;
  return { ...subscription, providerSubscriptionId, providerCheckoutId, providerChargeId, metadata, updatedAt: timestamp };
}

/**
 * Links the charge a signed retired-price notice names to its subscription for retained replay, when the provider is
 * not Apple, a committed mutation's window is open and the notice names the subscription's reference. An Apple charge
 * stays unpinned until StoreKit confirms it. Returns the subscription, linked or as it was.
 */
async function linkRetiredPriceCharge(
  deps: ServiceDeps,
  subscription: BillFnSubscription,
  state: VerifiedBillingState
): Promise<BillFnSubscription> {
  if (subscription.provider === 'apple' || !readMutationStartedAt(subscription) ||
    !matchesProviderStateReference(subscription, state, 'providerSubscriptionId')) {
    return linkSkippedEventReferences(deps, subscription, state, false, {});
  }
  return linkSkippedEventReferences(deps, subscription, state, true, { providerChargeId: state.providerChargeId });
}

/**
 * Links the provider references of an event skipped as older than the
 * subscription's provider state (the last applied event or a live provider
 * read). The state, entitlements and provider-state time are kept; only a
 * missing provider subscription or charge id is filled, never replaced, and a
 * reference another subscription already holds is left alone. The write is
 * ordered against the row it was computed from. Returns the subscription after
 * the write, or the current row when nothing was added; the caller replays the
 * events retained for an added reference.
 */
async function linkSkippedEventReferences(
  deps: ServiceDeps,
  subscription: BillFnSubscription,
  state: VerifiedBillingState,
  requireCurrentWindow = false,
  linkable: Pick<VerifiedBillingState, 'providerSubscriptionId' | 'providerChargeId'> = state
): Promise<BillFnSubscription> {
  let current = subscription;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (requireCurrentWindow && (
      current.provider !== subscription.provider || current.billingAccountId !== subscription.billingAccountId ||
      current.providerSubscriptionId !== subscription.providerSubscriptionId ||
      readMutationStartedAt(current) !== readMutationStartedAt(subscription)
    )) return current;
    const data = await linkableMissingReferences(deps, current, linkable);
    const addsReferences = Object.keys(data).length > 0;
    const references = addsReferences ? {
      ...current,
      ...data,
      updatedAt: nextSubscriptionUpdatedAt(deps.now(), current.updatedAt)
    } : null;
    const linked = await addLateRecurringPurchase(deps, current, references, { state });
    if (!linked) return current;
    if (await writeOrderedSubscription(deps, current, linked)) {
      if (addsReferences) {
        deps.metrics.track('reconciliation.event.references_linked', {
          provider: current.provider,
          subscriptionId: current.id
        });
      }
      return linked;
    }
    const reread = await getSubscriptionById(deps, current.id);
    if (!reread) {
      return current;
    }
    current = reread;
    await Promise.resolve();
  }
  throw createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: 'Unable to link provider references after multiple retries'
  });
}

/** The references the subscription lacks that the state names and no other subscription holds. */
async function linkableMissingReferences(
  deps: ServiceDeps,
  subscription: BillFnSubscription,
  state: Pick<VerifiedBillingState, 'providerSubscriptionId' | 'providerChargeId'>
) {
  const data: Partial<Pick<BillFnSubscription, 'providerSubscriptionId' | 'providerChargeId'>> = {};
  for (const field of ['providerSubscriptionId', 'providerChargeId'] as const) {
    if (await isMissingReferenceLinkable(deps, subscription, field, state[field])) {
      data[field] = state[field];
    }
  }
  return data;
}

/**
 * The ordered update of an existing row that `applyVerificationState` (state and superseded-read link updates)
 * and an import's acceptance (`settleImportBinding`) go through. With an import's audit, a write that leaves the
 * row usable (not pending) records the run's audit for the state it publishes first, so no later failure or
 * interruption leaves an import's change without its operator. The row an import creates is pending, so it is
 * audited when this accepts it.
 */
async function updateSubscriptionAfterImportAudit(
  deps: ServiceDeps,
  current: BillFnSubscription,
  next: BillFnSubscription,
  importAudit: ApplyVerificationStateInput['importAudit'],
  events: LifecycleEventInput[] = []
) {
  if (importAudit && !isImportPending(next)) {
    await recordBillingEvent(deps, importAudit(next));
  }
  return writeWithLifecycleEvents(deps, events, current, async (db, marker) => {
    // SQL adapters can omit undefined fields. A reversal has to clear the stored revocation.
    const canceledAt = current.canceledAt && next.canceledAt === undefined ? null : next.canceledAt;
    const updated = await db.updateMany({
      model: TABLES.subscriptions,
      where: [
        { field: 'id', operator: 'eq', value: current.id },
        { field: 'updatedAt', operator: 'eq', value: current.updatedAt },
        ...marker.where
      ],
      data: { ...next, canceledAt, ...marker.data },
      namespace: deps.namespace
    });
    return updated === 1;
  });
}

/** Writes a subscription row ordered against the row it was computed from; false when that row changed. */
async function writeOrderedSubscription(deps: ServiceDeps, current: BillFnSubscription, next: Partial<BillFnSubscription>) {
  try {
    const updated = await deps.db.updateMany({
      model: TABLES.subscriptions,
      where: [
        { field: 'id', operator: 'eq', value: current.id },
        { field: 'updatedAt', operator: 'eq', value: current.updatedAt }
      ],
      data: next,
      namespace: deps.namespace
    });
    return updated === 1;
  } catch (error) {
    // Another subscription took the reference between the check and the write: re-check it.
    if (!isDuplicateRecordError(error)) {
      throw error;
    }
    return false;
  }
}

/** Whether the subscription lacks this reference and no other subscription holds it. */
async function isMissingReferenceLinkable(
  deps: ServiceDeps,
  subscription: BillFnSubscription,
  field: 'providerSubscriptionId' | 'providerChargeId',
  reference: string | undefined
) {
  return Boolean(
    !subscription[field] && reference && !(await isProviderReferenceHeldElsewhere(deps, subscription, field, reference))
  );
}

async function isProviderReferenceHeldElsewhere(
  deps: ServiceDeps,
  subscription: BillFnSubscription,
  field: 'providerSubscriptionId' | 'providerChargeId',
  reference: string
) {
  const holder = await deps.db.findOne<BillFnSubscription>({
    model: TABLES.subscriptions,
    where: [
      { field: 'provider', operator: 'eq', value: subscription.provider },
      { field, operator: 'eq', value: reference }
    ],
    namespace: deps.namespace
  });
  return Boolean(holder && holder.id !== subscription.id);
}

async function projectSubscriptionEntitlements(deps: ServiceDeps, billingAccountId: string) {
  const snapshot = await upsertEntitlements(deps, billingAccountId);
  if (!snapshot) {
    throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'No entitlement source for the subscription account' });
  }
  return snapshot;
}

function isPaidSnapshotDue(snapshot: BillFnEntitlementSnapshot, at: Date) {
  return snapshot.status !== 'inactive' && Date.parse(snapshot.expiresAt ?? '') <= at.getTime();
}

/**
 * Walk due snapshots in stable pages. The snapshot and its event commit together through their normal CAS. An account
 * that fails is left to the next run, so it cannot hold back the others; a lost lease ends the walk.
 */
async function expireAccessTerms(deps: ServiceDeps, assertLease: ReconciliationLeaseGuard) {
  const at = deps.now();
  let leaseLost = false;
  const beforeWrite = () => assertLease().catch((error: unknown) => {
    leaseLost = true;
    throw error;
  });
  let afterId: string | undefined;
  const pageSize = 100;
  for (;;) {
    await beforeWrite();
    const due = await deps.db.findMany<BillFnEntitlementSnapshot>({
      model: TABLES.entitlementSnapshots,
      where: [
        { field: 'status', operator: 'ne', value: 'inactive' },
        { field: 'expiresAt', operator: 'ne', value: null },
        { field: 'expiresAt', operator: 'lte', value: toIsoString(at) },
        ...(afterId === undefined ? [] : [{ field: 'id', operator: 'gt', value: afterId } as const])
      ],
      orderBy: [{ field: 'id', direction: 'asc' }],
      limit: pageSize,
      namespace: deps.namespace
    });
    for (const snapshot of due) {
      if (!isPaidSnapshotDue(snapshot, at)) continue;
      try {
        await upsertEntitlements(deps, snapshot.billingAccountId, { at, beforeWrite });
      } catch (error) {
        if (leaseLost) throw error;
        deps.metrics.track('access_term.expiry_deferred');
      }
    }
    if (due.length < pageSize) return;
    afterId = due.at(-1)!.id;
  }
}

async function upsertEntitlements(
  deps: ServiceDeps,
  billingAccountId: string,
  expiry?: { at: Date; beforeWrite?: ReconciliationLeaseGuard }
): Promise<BillFnEntitlementSnapshot | null> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    // Read the CAS version before the sources. Even an unchanged winner advances the version, so a competing
    // projection whose source read missed a subscription write has to reselect.
    const existing = await findEntitlementSnapshot(deps, billingAccountId);
    if (expiry && (!existing || !isPaidSnapshotDue(existing, expiry.at))) return existing;
    const rows = await deps.db.findMany<BillFnSubscription>({
      model: TABLES.subscriptions,
      where: [{ field: 'billingAccountId', operator: 'eq', value: billingAccountId }],
      namespace: deps.namespace
    });
    const subscriptions = rows.filter((subscription) => !isImportPending(subscription));
    const purchases = [];
    for (const subscription of subscriptions) {
      if (!subscription.metadata?.[ACCESS_TERM_METADATA_KEY]) continue;
      const term = await readAccessTerm(deps, subscription);
      if (term) purchases.push({ subscription, term });
    }
    const sourceEventId = existing?.sourceEventId;
    if (expiry && !purchases.some(({ subscription }) => sourceEventId?.slice(0, sourceEventId.lastIndexOf('@')) === subscription.id)) {
      return existing;
    }

    const now = deps.now();
    const schedule = scheduleAccessTerms(purchases, now.getTime());
    let needsReread = false;
    for (const { subscription, ...period } of schedule.periods) {
      if (subscription.currentPeriodStart === period.currentPeriodStart && subscription.currentPeriodEnd === period.currentPeriodEnd) continue;
      await expiry?.beforeWrite?.();
      await writeOrderedSubscription(deps, subscription, { ...period, updatedAt: nextSubscriptionUpdatedAt(now, subscription.updatedAt) });
      needsReread = true;
    }
    // A competing process can save another payment or revocation while the periods are being written.
    if (needsReread) continue;
    const planPayments = new Map<string, { at: number; term: boolean }>();
    for (const [planKey, at] of schedule.planPayments) {
      if (resolvePlan(deps.catalog, planKey)) planPayments.set(planKey, { at, term: true });
    }
    if (planPayments.size) {
      for (const subscription of subscriptions) {
        if (schedule.eligible.has(subscription.id) || subscription.currentPeriodEnd ||
            entitlementStatus(subscription.status) === 'inactive' || knownPriceKind(deps, subscription) === 'subscription') continue;
        // Older lifetime purchases can predate purchase-time tracking. The existing row gives a stable fallback.
        const at = Date.parse(await readPurchaseTime(deps, subscription) ?? subscription.createdAt);
        if (at > (planPayments.get(subscription.planKey)?.at ?? Number.NEGATIVE_INFINITY)) {
          planPayments.set(subscription.planKey, { at, term: false });
        }
      }
    }
    const source = selectEntitlementSource(deps.catalog, subscriptions, schedule.eligible, planPayments);
    const subscription = source?.subscription;
    const planKey = subscription?.planKey ?? existing?.planKey;
    if (planKey === undefined) {
      return null;
    }
    const timestamp = nextSubscriptionUpdatedAt(now, existing?.updatedAt);
    const snapshot: BillFnEntitlementSnapshot = {
      id: existing?.id ?? `ent_${billingAccountId}`,
      billingAccountId,
      planKey,
      status: source?.status ?? 'inactive',
      features: { ...source?.plan?.features },
      limits: { ...source?.plan?.limits },
      effectiveAt: timestamp,
      expiresAt: subscription?.currentPeriodEnd ?? undefined,
      sourceEventId: subscription && `${subscription.id}@${subscription.updatedAt}`,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp
    };
    if (existing && sameEntitlementValues(existing, snapshot)) {
      snapshot.effectiveAt = existing.effectiveAt;
    }
    // Some adapters omit undefined update fields. Clear fields left over from a previous winner explicitly.
    const data = { ...snapshot, expiresAt: snapshot.expiresAt ?? null, sourceEventId: snapshot.sourceEventId ?? null };

    // The `entitlement.changed` this write makes commits with it.
    const events = await entitlementChangeEvents(deps, existing, snapshot, subscription?.id);
    await expiry?.beforeWrite?.();
    if (existing) {
      const updated = await writeWithLifecycleEvents(deps, events, existing, async (db, marker) => {
        const count = await db.updateMany({
          model: TABLES.entitlementSnapshots,
          where: [
            { field: 'billingAccountId', operator: 'eq', value: billingAccountId },
            { field: 'updatedAt', operator: 'eq', value: existing.updatedAt },
            ...marker.where
          ],
          data: { ...data, ...marker.data },
          namespace: deps.namespace
        });
        return count === 1;
      });
      if (updated) {
        return snapshot;
      }
      await Promise.resolve();
      continue;
    }

    try {
      await writeWithLifecycleEvents(deps, events, null, async (db, marker) => {
        await db.create({
          model: TABLES.entitlementSnapshots,
          data: { ...data, ...marker.data },
          namespace: deps.namespace
        });
        return true;
      });
      return snapshot;
    } catch (error) {
      if (!isDuplicateRecordError(error)) {
        throw error;
      }
      await Promise.resolve();
    }
  }

  throw createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: 'Unable to update entitlements after multiple retries'
  });
}

/**
 * Compare effective entitlements using one grant view per write attempt. The paid snapshot and its
 * outbox event can still commit during a grant store outage. Later reads derive their own grant view.
 */
async function entitlementChangeEvents(
  deps: ServiceDeps,
  previousPaid: BillFnEntitlementSnapshot | null,
  paid: BillFnEntitlementSnapshot,
  subscriptionId?: string
): Promise<LifecycleEventInput[]> {
  if (!deps.lifecycle.enabled) {
    return [];
  }
  const grants = !previousPaid || previousPaid.status === 'inactive' || paid.status === 'inactive'
    ? await listGrantsForEntitlementEvent(deps, paid.billingAccountId)
    : [];
  const previous = await applyGrants(deps, paid.billingAccountId, previousPaid, grants);
  const next = (await applyGrants(deps, paid.billingAccountId, paid, grants)) ?? paid;
  if (
    previous &&
    previous.grant?.id === next.grant?.id &&
    sameEntitlementValues(previous, next)
  ) {
    return [];
  }
  const data = {
    ...(next.grant || !subscriptionId ? { cause: 'projection' as const } : { cause: 'subscription' as const, subscriptionId }),
    ...(next.grant && { grantId: next.grant.id }),
    planKey: next.planKey,
    status: next.status,
    features: next.features,
    limits: next.limits,
    previousPlanKey: previous?.planKey ?? null,
    previousStatus: previous?.status ?? null
  };
  return [
    {
      id: payloadEventId('entitlement.changed', JSON.stringify([
        paid.billingAccountId, previousPaid?.effectiveAt, previous?.effectiveAt, next.grant?.id ?? subscriptionId, next.expiresAt
      ]), data),
      type: 'entitlement.changed',
      billingAccountId: next.billingAccountId,
      occurredAt: paid.updatedAt,
      data
    }
  ];
}

/** Bound the grant lookup before a paid snapshot write. The race observes late read failures too. */
async function listGrantsForEntitlementEvent(deps: ServiceDeps, billingAccountId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      listGrants(deps, billingAccountId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Entitlement event grant read timed out')),
          ENTITLEMENT_EVENT_GRANT_READ_TIMEOUT_MS
        );
      })
    ]);
  } catch {
    deps.metrics.track('entitlement.event_grants_unavailable');
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The id of a lifecycle event a state write records: derived from `key`, the change it reports, and from its
 * payload, so one id names one payload. A write that loses its race to another reporting the same change with
 * another payload stages another id, which no applied write names, and never replaces the payload the applied
 * write's event delivers (see `lifecycle.stage`).
 */
function payloadEventId(type: BillFnLifecycleEventType, key: string, data: unknown) {
  return lifecycleEventId(type, `${key}\n${JSON.stringify(canonicalJson(data))}`);
}

function sameEntitlementValues(previous: BillFnEntitlementSnapshot, next: BillFnEntitlementSnapshot) {
  return previous.planKey === next.planKey &&
    previous.status === next.status &&
    (previous.expiresAt ?? null) === (next.expiresAt ?? null) &&
    sameJson(previous.features, next.features) &&
    sameJson(previous.limits, next.limits);
}

/**
 * Whether the row a staged lifecycle event's write targets (its subscription, snapshot or checkout session)
 * names the event in its `lifecycleEventIds` marker, which only a write that caused it sets.
 */
async function isStagedEventApplied(deps: ServiceDeps, event: BillFnLifecycleEventRecord): Promise<boolean> {
  const row = await stagedEventRow(deps, event);
  return Boolean(row?.lifecycleEventIds?.split(' ').includes(event.id));
}

/** The row a staged lifecycle event's write targets: its checkout session, entitlement snapshot or subscription. */
function stagedEventRow(deps: ServiceDeps, event: BillFnLifecycleEventRecord) {
  const data = event.data as { subscriptionId?: string; checkoutSessionId?: string };
  if (event.type === 'checkout.completed') {
    return getCheckoutSession(deps, data.checkoutSessionId!);
  }
  if (event.type === 'entitlement.changed') {
    return findEntitlementSnapshot(deps, event.billingAccountId);
  }
  return getSubscriptionById(deps, data.subscriptionId!);
}

/**
 * The `checkout.completed` of a checkout session that succeeded with `subscription`: one per session, keyed by
 * it, with a payload from the session's own purchase (and its subscription's id), so every write that completes
 * the session reports the same one.
 */
function checkoutCompletedEvent(session: BillFnCheckoutSession, subscription: BillFnSubscription): LifecycleEventInput {
  return {
    billingAccountId: session.billingAccountId,
    occurredAt: subscription.updatedAt,
    id: lifecycleEventId('checkout.completed', session.checkoutSessionId),
    type: 'checkout.completed',
    data: {
      subscriptionId: subscription.id,
      provider: session.provider,
      planKey: session.planKey,
      priceId: session.priceId,
      checkoutSessionId: session.checkoutSessionId
    }
  };
}

function subscriptionRef(subscription: BillFnSubscription) {
  return {
    subscriptionId: subscription.id,
    provider: subscription.provider,
    planKey: subscription.planKey,
    priceId: subscription.priceId
  };
}

/**
 * The lifecycle events of a write of provider state over `previous`: `subscription.renewed` when an active
 * subscription's period end moves later (once per period end), and `subscription.canceled` when a renewing
 * subscription is canceled (`isCanceledFrom`), keyed by the provider change the call applies
 * (`providerChangeKey`), so every retry of its write, also over a newer row after a lost race, shares its id,
 * and by the payload (`payloadEventId`).
 */
function subscriptionLifecycleEvents(
  previous: BillFnSubscription,
  subscription: BillFnSubscription,
  providerChangeKey: string
): LifecycleEventInput[] {
  // A pending import row is no one's subscription until `settleImportBinding` accepts it, which can still refuse
  // and delete it, so a write to it reports no transition; its acceptance publishes its state.
  if (isImportPending(previous)) {
    return [];
  }
  const events: LifecycleEventInput[] = [];
  const base = { billingAccountId: subscription.billingAccountId, occurredAt: subscription.updatedAt };
  const ref = subscriptionRef(subscription);
  const previousEnd = previous.currentPeriodEnd ? Date.parse(previous.currentPeriodEnd) : Number.NaN;
  const nextEnd = subscription.currentPeriodEnd ? Date.parse(subscription.currentPeriodEnd) : Number.NaN;
  if (subscription.status === 'active' && Number.isFinite(previousEnd) && Number.isFinite(nextEnd) && nextEnd > previousEnd) {
    const data = {
      ...ref,
      currentPeriodStart: subscription.currentPeriodStart ?? null,
      currentPeriodEnd: subscription.currentPeriodEnd!,
      previousPeriodEnd: previous.currentPeriodEnd!
    };
    const id = payloadEventId('subscription.renewed', `${subscription.id}\n${toIsoString(new Date(nextEnd))}`, data);
    events.push({ ...base, id, type: 'subscription.renewed', data });
  }
  if (isCanceledFrom(previous, subscription)) {
    const data = {
      ...ref,
      status: subscription.status,
      autoRenew: subscription.autoRenew,
      currentPeriodEnd: subscription.currentPeriodEnd ?? null
    };
    const id = payloadEventId('subscription.canceled', `${subscription.id}\n${providerChangeKey}`, data);
    events.push({ ...base, id, type: 'subscription.canceled', data });
  }
  return events;
}

/**
 * Statuses of a subscription that renews unless `autoRenew` is off: live (`active`, `trialing`, `grace`) or
 * held by a payment problem or a pause (`past_due`, `paused`), which resumes. `autoRenew` is the renewal
 * intent in all of them, independent of a hold.
 */
const RENEWABLE_STATUSES = new Set<SubscriptionStatus>(['active', 'trialing', 'grace', 'past_due', 'paused']);

/**
 * Whether `next` cancels a subscription that intended to renew in `previous` (renewable with `autoRenew` on):
 * it became `canceled`, or stays renewable with `autoRenew` turned off (a cancel at period end, also one made
 * during a hold). Once reported, the row no longer intends to renew, so a later hold, resume, expiry or final
 * cancellation reports nothing more. A hold alone, `pending`, an expiry or a failure is not a cancellation.
 */
function isCanceledFrom(previous: BillFnSubscription, next: BillFnSubscription) {
  if (!RENEWABLE_STATUSES.has(previous.status) || !previous.autoRenew) {
    return false;
  }
  return next.status === 'canceled' || (RENEWABLE_STATUSES.has(next.status) && !next.autoRenew);
}

/** Compares JSON values regardless of key order (a jsonb column reorders keys). */
function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right));
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort(compareCodeUnits)
      .map((key) => [key, canonicalJson((value as Record<string, unknown>)[key])]);
  }
  return value ?? null;
}

function findBillingEvent(db: Adapter, namespace: string, id: string) {
  return db.findOne<BillFnBillingEvent>({
    model: TABLES.billingEvents,
    where: [{ field: 'id', operator: 'eq', value: id }],
    namespace
  });
}

async function recordBillingEvent(deps: Pick<ServiceDeps, 'db' | 'namespace'>, event: BillFnBillingEvent) {
  try {
    await deps.db.create({
      model: TABLES.billingEvents,
      data: event,
      namespace: deps.namespace
    });
  } catch (error) {
    // Already recorded: a provider-event-keyed entry by an earlier apply of the same event, or a digest-keyed
    // import event by an earlier write of the same import run and state. The first write wins.
    if (!isDuplicateRecordError(error)) {
      throw error;
    }
  }
}

function buildProviderEventBillingEventId(provider: BillingProviderName, providerEventId: string) {
  return `evt_${provider}_${Buffer.from(providerEventId).toString('base64url')}`;
}

/** Printable ASCII (space to tilde), 1 to 200 characters. */
const REFUND_IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7e]{1,200}$/;

function readRefundIdempotencyKey(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !REFUND_IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: 'A refund idempotencyKey must be 1 to 200 printable ASCII characters'
    });
  }
  return value;
}

/**
 * The id of the refund a billing account's idempotency key names. Deriving it from the key makes the record's
 * unique id hold one refund per key on every adapter, including those that do not enforce the schema's
 * `(billingAccountId, idempotencyKey)` index.
 */
function buildKeyedRefundId(billingAccountId: string, idempotencyKey: string) {
  const digest = createHash('sha256').update(`${billingAccountId}\n${idempotencyKey}`).digest('base64url');
  return `rfd_key_${digest.slice(0, 32)}`;
}

async function findKeyedRefund(deps: ServiceDeps, billingAccountId: string, idempotencyKey: string) {
  const stored = await getRefundById(deps, buildKeyedRefundId(billingAccountId, idempotencyKey));
  if (stored && (stored.billingAccountId !== billingAccountId || stored.idempotencyKey !== idempotencyKey)) {
    throw createBillFnError({
      code: 'BILLFN_CONFLICT',
      message: 'The refund idempotency key collides with another refund; use another key'
    });
  }
  return stored;
}

function getRefundById(deps: ServiceDeps, id: string) {
  return deps.db.findOne<BillFnRefund>({
    model: TABLES.refunds,
    where: [{ field: 'id', operator: 'eq', value: id }],
    namespace: deps.namespace
  });
}

/**
 * The next `updatedAt` of a refund: now, or a millisecond after the current value when the clock has not passed it,
 * so every write changes it and a conditional write on the value read fences concurrent writers.
 */
function nextRefundRevision(current: string, now: Date) {
  const previous = Date.parse(current);
  return toIsoString(Number.isFinite(previous) && previous >= now.getTime() ? new Date(previous + 1) : now);
}

function readPositiveAmount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * The record that orders every decision about one charge's refunds (the `refundLedgers` table): the refunds sent for
 * it, how each was answered and settled, and the charge total the provider reported. Its id is derived from the
 * provider and the reference the refunds are sent against, and every change is one conditional write on its
 * revision (`updateRefundLedger`), so the write that admits a refund for dispatch decides against everything an
 * answer, a settlement or another admission wrote before it. Refund rows follow it (`syncRefundRow`) and are never
 * read to decide.
 */
interface RefundLedger {
  id: string;
  provider: BillingProviderName;
  reference: string;
  chargeTotal?: number;
  entries: Record<string, RefundLedgerEntry>;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** A refund in its charge's ledger: admitted for dispatch, or recorded as never sent. */
interface RefundLedgerEntry {
  mode: BillFnRefundMode;
  amount?: number;
  /** The purchase authorized for a keyed refund, kept when its subscription later changes. */
  targetPrice?: RefundTargetPrice;
  status: BillFnRefund['status'];
  operationStatus: BillFnRefund['operationStatus'];
  /** Dispatch status before settlement projection. Older entries may lack it. */
  dispatchOperationStatus?: BillFnRefund['operationStatus'];
  /** When the refund was admitted for dispatch (or recorded as never sent). */
  sentAt: string;
  /** Whether the dispatch answered or failed. */
  answered?: boolean;
  providerRefundId?: string;
  clientAction?: NonNullable<BillFnRefund['clientAction']>;
  dispatchError?: Record<string, unknown>;
  /**
   * The provider's settlement: the verified event that reported it, or (`source: 'provider_read'`, without an event id)
   * a read of the refund from the provider (`releaseFailedLegacyFullRefunds`), dated by the time of the read.
   */
  settlement?: { providerEventId?: string; outcome: 'succeeded' | 'failed'; occurredAt?: string; source?: 'provider_read' };
  /** A refund stored before ledgers existed (a row without `dispatchReference`), copied from its row. */
  legacy?: boolean;
  /**
   * Its dispatch sent its BillFn refund id to an adapter that returns it in the refund's events
   * (`BillFnProviderCapabilities.refundMarker`): an event without it is another refund's (`correlateRefundSettlement`).
   */
  marked?: boolean;
}

interface RefundLedgerKey {
  id: string;
  provider: BillingProviderName;
  reference: string;
}

/** How long a refund row may wait to be admitted for dispatch before a keyed call records it as never sent. */
const REFUND_ADMISSION_BOUND_MS = 60_000;
/** How many jobs a backfill runs (or, with a queue, queues) for history events whose refund settlement was deferred. */
const DEFERRED_HISTORY_RETRY_LIMIT = 20;
const REFUND_LEDGER_WRITE_ATTEMPTS = 8;

function buildRefundLedgerKey(provider: BillingProviderName, reference: string): RefundLedgerKey {
  const digest = createHash('sha256').update(`${provider}\n${reference}`).digest('base64url');
  return { id: `rfl_${digest.slice(0, 32)}`, provider, reference };
}

/** The ledger of the charge a stored refund was sent against. */
function refundLedgerKeyOf(refund: BillFnRefund) {
  return buildRefundLedgerKey(
    refund.provider,
    refund.dispatchReference ?? refund.providerChargeId ?? `subscription:${refund.subscriptionId ?? ''}`
  );
}

/**
 * `refundLedgerKeyOf` for any stored refund: one written before ledgers existed that named no charge is in the ledger
 * of its subscription's provider reference, the one a refund of that subscription is admitted in now.
 */
async function storedRefundLedgerKey(deps: ServiceDeps, refund: BillFnRefund) {
  if (refund.dispatchReference || refund.providerChargeId || !refund.subscriptionId) {
    return refundLedgerKeyOf(refund);
  }
  const subscription = await getSubscriptionById(deps, refund.subscriptionId);
  return buildRefundLedgerKey(refund.provider, subscription?.providerSubscriptionId ?? `subscription:${refund.subscriptionId}`);
}

async function readRefundLedger(deps: ServiceDeps, id: string): Promise<RefundLedger | null> {
  const stored = await deps.db.findOne<RefundLedger>({
    model: TABLES.refundLedgers,
    where: [{ field: 'id', operator: 'eq', value: id }],
    namespace: deps.namespace
  });
  if (!stored) {
    return null;
  }
  const entries: unknown = typeof stored.entries === 'string' ? JSON.parse(stored.entries) : stored.entries;
  const chargeTotal = readPositiveAmount(stored.chargeTotal === null ? undefined : Number(stored.chargeTotal));
  return {
    ...stored,
    entries: (asRecord(entries) ?? {}) as Record<string, RefundLedgerEntry>,
    revision: Number(stored.revision),
    ...(chargeTotal !== undefined ? { chargeTotal } : { chargeTotal: undefined })
  };
}

/**
 * The ledger entries of a reference's refunds stored before ledgers existed (rows without `dispatchReference`, which
 * every refund written since carries): those sent against the charge, and, for a subscription reference, those of
 * its subscriptions that named no charge. Each is answered, as it was written after its dispatch.
 */
async function readLegacyRefundEntries(deps: ServiceDeps, key: RefundLedgerKey): Promise<Record<string, RefundLedgerEntry>> {
  const rows = await deps.db.findMany<BillFnRefund>({
    model: TABLES.refunds,
    where: [
      { field: 'provider', operator: 'eq', value: key.provider },
      { field: 'providerChargeId', operator: 'eq', value: key.reference }
    ],
    namespace: deps.namespace
  });
  const subscriptionIds = key.reference.startsWith('subscription:')
    ? [key.reference.slice('subscription:'.length)]
    : (
        await deps.db.findMany<BillFnSubscription>({
          model: TABLES.subscriptions,
          where: [
            { field: 'provider', operator: 'eq', value: key.provider },
            { field: 'providerSubscriptionId', operator: 'eq', value: key.reference }
          ],
          namespace: deps.namespace
        })
      ).map((subscription) => subscription.id);
  if (subscriptionIds.length > 0) {
    const bySubscription = await deps.db.findMany<BillFnRefund>({
      model: TABLES.refunds,
      where: [{ field: 'subscriptionId', operator: 'in', value: subscriptionIds }],
      namespace: deps.namespace
    });
    rows.push(...bySubscription.filter((row) => row.provider === key.provider && !row.providerChargeId));
  }
  const entries: Record<string, RefundLedgerEntry> = {};
  for (const row of rows) {
    if (row.dispatchReference) {
      continue;
    }
    entries[row.id] = {
      mode: row.mode,
      ...(typeof row.amount === 'number' ? { amount: row.amount } : {}),
      status: row.status,
      operationStatus: row.operationStatus,
      sentAt: row.createdAt,
      answered: true,
      ...(row.providerRefundId ? { providerRefundId: row.providerRefundId } : {}),
      ...(row.clientAction ? { clientAction: row.clientAction } : {}),
      legacy: true
    };
  }
  return entries;
}

/**
 * Folds a reference's legacy refunds into its ledger, whether or not the ledger existed before them: a refund an
 * instance of an earlier release writes while this one runs (during a rolling deploy, or after a rollback) is added,
 * and a legacy entry no settlement has touched follows its row. Returns whether the ledger changed.
 */
function foldLegacyRefundEntries(ledger: RefundLedger, legacy: Record<string, RefundLedgerEntry>) {
  let changed = false;
  for (const [refundId, fromRow] of Object.entries(legacy)) {
    const entry = ledger.entries[refundId];
    if (entry && (!entry.legacy || entry.settlement || stableJson(entry) === stableJson(fromRow))) {
      continue;
    }
    ledger.entries[refundId] = fromRow;
    changed = true;
  }
  return changed;
}

/** The reference's ledger as its next write would see it: with its legacy refunds folded in, created when none exists. */
async function readRefundLedgerOrLegacy(deps: ServiceDeps, key: RefundLedgerKey): Promise<RefundLedger> {
  const now = toIsoString(deps.now());
  const ledger = (await readRefundLedger(deps, key.id)) ?? { ...key, entries: {}, revision: 0, createdAt: now, updatedAt: now };
  foldLegacyRefundEntries(ledger, await readLegacyRefundEntries(deps, key));
  return ledger;
}

/**
 * Applies `change` to a copy of the charge's ledger and writes it as one conditional write on the revision it read,
 * reading and deciding again when another write came first. `change` returns false to leave the ledger as it is; an
 * error it throws is the caller's answer. Correctness rests on this single-record write alone, not on transactions.
 * `change` is also given the clock read before this pass read the ledger (`readAt`): the ledger holds everything
 * written by then, so a decision that judges time by it never misses a write that landed during the read. With
 * `confirmRead`, a pass's decision is written or stands only if a second read still finds the ledger as it did, by its
 * revision and the legacy refunds folded into it (`refundLedgerReadIdentity`). That narrows, but does not close, the
 * window for an earlier release's refund rows, which move no revision: one stored after the second read and before
 * the conditional write is not fenced. Correlation does not rest on it: an event without BillFn's refund id never
 * settles a `marked` refund, and the setup guide requires earlier releases' refund calls to be drained first.
 */
async function updateRefundLedger(
  deps: ServiceDeps,
  key: RefundLedgerKey,
  change: (ledger: RefundLedger, readAt: number) => boolean,
  options: { confirmRead?: boolean } = {}
): Promise<RefundLedger> {
  for (let attempt = 0; attempt < REFUND_LEDGER_WRITE_ATTEMPTS; attempt += 1) {
    const readAt = deps.now().getTime();
    const current = await readRefundLedger(deps, key.id);
    const legacy = await readLegacyRefundEntries(deps, key);
    const now = toIsoString(deps.now());
    // Every write carries the charge's refunds stored without a ledger entry (`foldLegacyRefundEntries`), so each
    // decision sees them, and concurrent writers converge on one record that includes them.
    const next: RefundLedger = current ? structuredClone(current) : { ...key, entries: {}, revision: 0, createdAt: now, updatedAt: now };
    const folded = foldLegacyRefundEntries(next, legacy);
    const readIdentity = options.confirmRead ? refundLedgerReadIdentity(next) : '';
    const changed = change(next, readAt);
    // `confirmRead`: the pass's decision, to change the ledger or not, is made again when a second read finds the
    // ledger changed, legacy refunds included (`refundLedgerReadIdentity`). The conditional write below fences only the
    // revision, so a legacy row stored after this read is not fenced (see above).
    if (options.confirmRead && refundLedgerReadIdentity(await readRefundLedgerOrLegacy(deps, key)) !== readIdentity) {
      continue;
    }
    if (!changed && !folded) {
      return current ?? next;
    }
    next.revision = (current?.revision ?? 0) + 1;
    next.updatedAt = now;
    const written = current ? await writeRefundLedgerRevision(deps, next, current.revision) : await createRefundLedger(deps, next);
    if (written) {
      return next;
    }
  }
  throw refundSettlementContended("The charge's refunds kept changing while this one was recorded; retry", 'refund_ledger_contended');
}

/**
 * What a decision on a refund ledger read rests on: its id and persisted revision, and the legacy refunds folded into
 * it (`foldLegacyRefundEntries`), which an earlier release writes as rows without moving the revision. Two reads with
 * the same identity hold the same entries.
 */
function refundLedgerReadIdentity(ledger: RefundLedger) {
  const legacy = Object.keys(ledger.entries)
    .filter((refundId) => ledger.entries[refundId]!.legacy)
    .sort(compareCodeUnits)
    .map((refundId) => `${refundId}=${stableJson(ledger.entries[refundId])}`);
  return `${ledger.id}@${ledger.revision}[${legacy.join(',')}]`;
}

/** Creates the charge's first ledger record; false when a concurrent writer created it first. */
async function createRefundLedger(deps: ServiceDeps, ledger: RefundLedger): Promise<boolean> {
  const { chargeTotal, ...rest } = ledger;
  try {
    await deps.db.create({
      model: TABLES.refundLedgers,
      data: { ...rest, ...(chargeTotal !== undefined ? { chargeTotal } : {}) },
      namespace: deps.namespace
    });
    return true;
  } catch (error) {
    if (!isDuplicateRecordError(error)) {
      throw error;
    }
    return false;
  }
}

/** Writes `ledger` only over the revision it was read at; false when another write came first. */
async function writeRefundLedgerRevision(deps: ServiceDeps, ledger: RefundLedger, readRevision: number): Promise<boolean> {
  const { chargeTotal } = ledger;
  const written = await deps.db.updateMany({
    model: TABLES.refundLedgers,
    where: [
      { field: 'id', operator: 'eq', value: ledger.id },
      { field: 'revision', operator: 'eq', value: readRevision }
    ],
    data: {
      entries: ledger.entries,
      revision: ledger.revision,
      updatedAt: ledger.updatedAt,
      ...(chargeTotal !== undefined ? { chargeTotal } : {})
    },
    namespace: deps.namespace
  });
  return written === 1;
}

function sumRefundAmounts(entries: Array<{ mode: BillFnRefundMode; amount?: number }>) {
  return entries.reduce((sum, entry) => sum + (entry.mode !== 'full' && typeof entry.amount === 'number' ? entry.amount : 0), 0);
}

/** The ledger's pending and succeeded refunds other than `refundId`. */
function liveLedgerEntries(ledger: RefundLedger, refundId: string) {
  return Object.entries(ledger.entries)
    .filter(([id, entry]) => id !== refundId && (entry.status === 'pending' || entry.status === 'succeeded'))
    .map(([, entry]) => entry);
}

/**
 * Why a full refund of the charge would repeat one: the ledger holds a pending or succeeded full refund, or pending
 * and succeeded partial refunds that add up to the charge total the provider reported. Null when it would not.
 */
function findRepeatedFullRefund(ledger: RefundLedger, refundId: string): string | null {
  const live = liveLedgerEntries(ledger, refundId);
  if (live.some((entry) => entry.mode === 'full')) {
    return 'charge_fully_refunded';
  }
  return ledger.chargeTotal !== undefined && sumRefundAmounts(live) >= ledger.chargeTotal ? 'partial_refunds_cover_charge' : null;
}

/** `findRepeatedFullRefund` on the charge's ledger as it reads now, for a full refund not yet written. */
async function findLedgerRepeatedFullRefund(deps: ServiceDeps, key: RefundLedgerKey) {
  return findRepeatedFullRefund(await readRefundLedgerOrLegacy(deps, key), '');
}

/**
 * Settles as failed the legacy full refunds holding the charge that the provider reports failed, before a full refund
 * is refused because of them. A release before 0.9.0 stored a refund in its dispatch answer's status and never followed
 * the provider's settlement (it consumed a later `refund.failed` without touching the row, so no event settles it now).
 * The provider is asked (`getRefund`) only when every live full refund of the charge is such a legacy refund that no
 * settlement touched and that names its provider refund id, one read per refund, outside the ledger write. Those it
 * reports `failed` are settled in one conditional ledger write, each only while its entry is still as read, and their
 * rows follow. Any other answer, a failed read, a legacy refund without a provider refund id or an adapter without the
 * read changes nothing, so the refusal stands. Legacy partial refunds that cover the charge are not read. The
 * settlement is dated by the time of the read, so an event dated before it, or undated, leaves the refund failed. A
 * row the ledger write settled but that was not written then (an error, or a stopped process) is written by the next
 * call, before anything else.
 */
async function releaseFailedLegacyFullRefunds(
  deps: ServiceDeps,
  key: RefundLedgerKey,
  provider: BillFnProviderAdapter,
  providerChargeId: string | undefined
) {
  const ledger = await readRefundLedgerOrLegacy(deps, key);
  // A release whose ledger write landed but whose row write did not (or stopped between them) is finished here: no
  // later read or event reaches a legacy row the ledger already settled. A no-op once the row matches.
  for (const [refundId, entry] of Object.entries(ledger.entries)) {
    if (entry.settlement?.source === 'provider_read') {
      await syncRefundRow(deps, key, refundId).catch(() =>
        deps.metrics.track('refund.failure_not_recorded', { provider: key.provider })
      );
    }
  }
  if (!provider.getRefund) {
    return;
  }
  const held = Object.entries(ledger.entries).filter(
    ([, entry]) => entry.mode === 'full' && (entry.status === 'pending' || entry.status === 'succeeded')
  );
  if (held.length === 0 || held.some(([, entry]) => !entry.legacy || entry.settlement || !entry.providerRefundId)) {
    return;
  }
  // The read's time dates the settlement, so a provider event older than the read (or undated) does not revive it.
  const readAt = toIsoString(deps.now());
  for (const [, entry] of held) {
    try {
      const state = await provider.getRefund({
        providerRefundId: entry.providerRefundId!,
        ...(providerChargeId ? { providerChargeId } : {})
      });
      if (state.status !== 'failed' || state.providerRefundId !== entry.providerRefundId) {
        return;
      }
    } catch {
      deps.metrics.track('refund.legacy_read_failed', { provider: key.provider });
      return;
    }
  }
  const released: string[] = [];
  try {
    await updateRefundLedger(deps, key, (next) => {
      released.length = 0;
      for (const [refundId, read] of held) {
        const entry = next.entries[refundId];
        if (!entry || stableJson(entry) !== stableJson(read)) {
          continue;
        }
        next.entries[refundId] = {
          ...entry,
          status: 'failed',
          settlement: { outcome: 'failed', occurredAt: readAt, source: 'provider_read' }
        };
        released.push(refundId);
      }
      return released.length > 0;
    });
  } catch {
    deps.metrics.track('refund.failure_not_recorded', { provider: key.provider });
    return;
  }
  for (const refundId of released) {
    deps.metrics.track('refund.settled', { provider: key.provider, outcome: 'failed' });
    await syncRefundRow(deps, key, refundId).catch(() =>
      deps.metrics.track('refund.failure_not_recorded', { provider: key.provider })
    );
  }
}

function repeatedFullRefundError(reason: string, refundDispatch?: 'not_sent') {
  return createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: 'The charge already has a full refund, or partial refunds that cover it',
    details: { reason, ...(refundDispatch ? { refundDispatch } : {}) }
  });
}

/** The ledger entry of a refund that was never sent: failed, with why (and the refusal's reason, when it has one). */
/**
 * The error of a keyed refund that was recorded as not sent and may be retried: its key answers that failed refund from
 * now on, so the error says the retry needs a new `idempotencyKey` (`details.retryWithNewIdempotencyKey`). Other errors,
 * such as one whose dispatch outcome is unknown, are kept: a retry with the key answers that refund.
 */
function adviseNewRefundKey(error: unknown) {
  const shape = readBillFnErrorShape(error);
  if (shape?.retryable !== true || readRefundDispatchPhase(error) !== 'not_sent') {
    return error;
  }
  const message = (shape.message ?? 'The refund was not sent').replace(/;\s*retry( the refund)?$/, '');
  return createBillFnError({
    code: shape.code as Parameters<typeof createBillFnError>[0]['code'],
    message: `${message}; it was recorded as not sent, so retry with a new idempotencyKey`,
    details: { ...asRecord((error as { details?: unknown }).details), refundDispatch: 'not_sent', retryWithNewIdempotencyKey: true },
    retryable: true
  });
}

function unsentLedgerEntry(
  refund: BillFnRefund,
  now: Date,
  error: unknown,
  previous?: RefundLedgerEntry
): RefundLedgerEntry {
  const reason = readString(asRecord(asRecord(error)?.details) ?? {}, 'reason');
  const targetPrice = previous ? previous.targetPrice : reservedRefundTargetPrice(refund);
  return {
    mode: refund.mode,
    ...(refund.amount !== undefined ? { amount: refund.amount } : {}),
    ...(targetPrice ? { targetPrice } : {}),
    status: 'failed',
    operationStatus: 'unknown',
    sentAt: previous?.sentAt ?? toIsoString(now),
    answered: true,
    dispatchError: { ...describeDispatchError(error), ...(reason ? { reason } : {}), refundDispatch: 'not_sent' }
  };
}

/**
 * Writes the refund as `pending` before anything is decided, so a retry with its key finds it: a keyed refund's id is
 * derived from its billing account and key, so its unique id holds one refund per key on every adapter. A key another
 * call holds answers that call's refund. A write that fails other than as a duplicate may still have landed, so the
 * refund is recorded as never sent in the charge's ledger (`abandonRefundEntry`) before the error is thrown, but only
 * when the row is this call's: an unkeyed id is, and a keyed row must carry this call's `reservationId` and have no
 * ledger entry, since another call with the key may hold the row and have sent its refund.
 */
async function reserveRefundRecord(
  deps: ServiceDeps,
  key: RefundLedgerKey,
  input: Omit<BillFnRefund, 'id' | 'status'>
): Promise<{ refund: BillFnRefund } | { stored: BillFnRefund }> {
  const refund: BillFnRefund = {
    id: input.idempotencyKey ? buildKeyedRefundId(input.billingAccountId, input.idempotencyKey) : deps.generateId('rfd'),
    ...input,
    reservationId: randomUUID(),
    status: 'pending'
  };
  try {
    await deps.db.create({ model: TABLES.refunds, data: refund, namespace: deps.namespace });
  } catch (error) {
    if (!isDuplicateRecordError(error)) {
      if (!input.idempotencyKey || (await holdsRefundReservation(deps, key, refund))) {
        await abandonRefundEntry(deps, key, refund, error, { onlyIfAbsent: true });
      }
      throw error;
    }
    const stored =
      input.idempotencyKey && isDuplicateRecordError(error)
        ? await findKeyedRefund(deps, input.billingAccountId, input.idempotencyKey)
        : null;
    if (!stored) {
      throw error;
    }
    return { stored };
  }
  return { refund };
}

/** Whether the stored row is the one this call wrote (its `reservationId`) and its ledger has no entry for it yet. */
async function holdsRefundReservation(deps: ServiceDeps, key: RefundLedgerKey, refund: BillFnRefund) {
  try {
    const row = await getRefundById(deps, refund.id);
    return row?.reservationId === refund.reservationId && !(await readRefundLedger(deps, key.id))?.entries[refund.id];
  } catch {
    return false;
  }
}

/**
 * Admits the refund for dispatch: the one ledger write that adds its entry as `pending`, deciding a full refund's
 * repeat check (`findRepeatedFullRefund`) against the ledger it replaces. Nothing else lets a refund reach the
 * provider, so of concurrent full refunds of a charge exactly one is sent, and an answer or settlement written before
 * it is seen. A refund it refuses is failed and never sent; one whose admission cannot be written is recorded as never
 * sent (`abandonRefundEntry`): this call is the only one that can send it, and it stops here. An admission that landed
 * but was reported lost (a duplicate on create, a missed conditional write) is found as this call's own entry when the
 * write is retried, and stands.
 */
async function admitRefund(deps: ServiceDeps, key: RefundLedgerKey, refund: BillFnRefund, marked: boolean) {
  const targetPrice = reservedRefundTargetPrice(refund);
  let refusal: unknown = null;
  try {
    await updateRefundLedger(deps, key, (ledger) => {
      const entry = ledger.entries[refund.id];
      if (entry && isOwnRefundAdmission(entry)) {
        // This call's admission landed though its write was reported lost: it stands.
        return false;
      }
      if (entry) {
        // A keyed call recorded it as never sent while this call stalled (`reconcileStoredRefund`).
        refusal = createBillFnError({
          code: 'BILLFN_CONFLICT',
          message: 'The refund was recorded as not sent while it waited; retry the refund',
          details: { reason: 'refund_not_sent', refundDispatch: 'not_sent' },
          retryable: true
        });
        throw refusal;
      }
      const repeated = refund.mode === 'full' ? findRepeatedFullRefund(ledger, refund.id) : null;
      if (repeated) {
        refusal = repeatedFullRefundError(repeated);
        throw refusal;
      }
      ledger.entries[refund.id] = {
        mode: refund.mode,
        ...(refund.amount !== undefined ? { amount: refund.amount } : {}),
        ...(targetPrice ? { targetPrice } : {}),
        status: 'pending',
        operationStatus: 'unknown',
        dispatchOperationStatus: 'unknown',
        sentAt: toIsoString(deps.now()),
        ...(marked ? { marked: true } : {})
      };
      return true;
    });
  } catch (error) {
    const alreadyAbandoned = asRecord(asRecord(error)?.details)?.reason === 'refund_not_sent';
    if (error !== refusal || (targetPrice && !alreadyAbandoned)) {
      await abandonRefundEntry(deps, key, refund, error);
    } else if (!alreadyAbandoned) {
      // Without an authorization snapshot, only the refund row needs to record the refusal.
      await writeRefundAnswer(deps, refund, {
        status: 'failed',
        metadata: mergeJson(refund.metadata, { dispatchError: { ...describeDispatchError(error), refundDispatch: 'not_sent' } })
      }).catch(() => deps.metrics.track('refund.failure_not_recorded', { provider: refund.provider }));
    }
    throw error;
  }
}

/**
 * Whether a refund's ledger entry is still exactly what its admission wrote: pending, unanswered, unsettled and
 * without a dispatch error. Only the admitting call writes such an entry; a refund recorded as never sent is failed.
 */
function isOwnRefundAdmission(entry: RefundLedgerEntry) {
  return entry.status === 'pending' && !entry.answered && !entry.settlement && !entry.dispatchError;
}

/**
 * Records in the ledger that the refund was never sent, and fails its row, for a call that stops before it invokes the
 * provider: an entry its admission wrote (pending, unanswered, unsettled) becomes failed and not sent, and without an
 * entry a not-sent one is written so a stalled admission can no longer send it (`onlyIfAbsent`: only that). Best effort.
 */
async function abandonRefundEntry(
  deps: ServiceDeps,
  key: RefundLedgerKey,
  refund: BillFnRefund,
  error: unknown,
  options: { onlyIfAbsent?: boolean } = {}
) {
  try {
    await updateRefundLedger(deps, key, (ledger) => {
      const entry = ledger.entries[refund.id];
      if (entry && (options.onlyIfAbsent || entry.answered || entry.settlement || entry.status !== 'pending')) {
        return false;
      }
      ledger.entries[refund.id] = unsentLedgerEntry(refund, deps.now(), error, entry);
      return true;
    });
    await syncRefundRow(deps, key, refund.id);
  } catch {
    deps.metrics.track('refund.failure_not_recorded', { provider: refund.provider });
  }
}

/**
 * Brings a stored refund up to its ledger entry before a keyed call answers it, applying a write the row missed. A
 * pending refund that no write admitted within `REFUND_ADMISSION_BOUND_MS` (its call stopped between writing it and
 * its admission) is recorded in the ledger as never sent: it is failed, and its stalled call can no longer send it.
 */
async function reconcileStoredRefund(deps: ServiceDeps, stored: BillFnRefund): Promise<BillFnRefund> {
  const key = refundLedgerKeyOf(stored);
  if (!(await readRefundLedger(deps, key.id))?.entries[stored.id]) {
    if (stored.status !== 'pending' || deps.now().getTime() - (Date.parse(stored.createdAt) || 0) < REFUND_ADMISSION_BOUND_MS) {
      return stored;
    }
    deps.metrics.track('refund.admission_abandoned', { provider: stored.provider });
    await updateRefundLedger(deps, key, (ledger) => {
      if (ledger.entries[stored.id]) {
        return false;
      }
      ledger.entries[stored.id] = unsentLedgerEntry(
        stored,
        deps.now(),
        createBillFnError({ code: 'BILLFN_CONFLICT', message: 'The refund call stopped before the refund was sent' })
      );
      return true;
    });
  }
  return (await syncRefundRow(deps, key, stored.id)) ?? stored;
}

/**
 * Records the charge total an adapter read before sending the refund; the largest reported total is kept. It resolves,
 * letting the adapter send, only while the refund's ledger entry is still its own admission; otherwise (recorded as
 * never sent meanwhile) it throws a not-sent 409. For a full refund the same ledger write decides again whether the
 * charge's other live partial refunds cover that total (which refunds stored before ledgers existed could not say at
 * admission): if they do, the refund is recorded as never sent and the call answers 409 before the adapter sends
 * anything.
 */
async function recordRefundChargeTotal(deps: ServiceDeps, key: RefundLedgerKey, refund: BillFnRefund, amount: unknown) {
  const total = readPositiveAmount(amount);
  const covered = repeatedFullRefundError('partial_refunds_cover_charge', 'not_sent');
  let refusal: unknown = null;
  try {
    await updateRefundLedger(deps, key, (ledger) => {
      refusal = null;
      const entry = ledger.entries[refund.id];
      if (!entry || !isOwnRefundAdmission(entry)) {
        // Decided from the entry on every attempt: a refusal this call wrote but whose write was reported lost reads
        // back as this entry, already not sent.
        refusal =
          entry?.dispatchError?.reason === 'partial_refunds_cover_charge'
            ? covered
            : createBillFnError({
                code: 'BILLFN_CONFLICT',
                message: 'The refund was recorded as not sent before it was sent; retry the refund',
                details: { reason: 'refund_not_sent', refundDispatch: 'not_sent' },
                retryable: true
              });
        throw refusal;
      }
      if (total === undefined) {
        return false;
      }
      let changed = false;
      if (ledger.chargeTotal === undefined || ledger.chargeTotal < total) {
        ledger.chargeTotal = total;
        changed = true;
      }
      if (refund.mode !== 'full') {
        return changed;
      }
      if (sumRefundAmounts(liveLedgerEntries(ledger, refund.id)) >= ledger.chargeTotal!) {
        ledger.entries[refund.id] = unsentLedgerEntry(refund, deps.now(), covered, entry);
        refusal = covered;
        return true;
      }
      return changed;
    });
  } catch (error) {
    if (error === refusal) {
      await syncRefundRow(deps, key, refund.id).catch(() =>
        deps.metrics.track('refund.failure_not_recorded', { provider: refund.provider })
      );
    }
    throw error;
  }
  if (refusal) {
    await syncRefundRow(deps, key, refund.id).catch(() =>
      deps.metrics.track('refund.failure_not_recorded', { provider: refund.provider })
    );
    throw refusal;
  }
}

/**
 * How far a failed refund dispatch got: what the adapter declared as `details.refundDispatch`, otherwise `unknown`
 * for a provider or transport error (the request may have reached the provider) and `not_sent` for any other BillFn
 * error (a check before anything was sent).
 */
function readRefundDispatchPhase(error: unknown): BillFnRefundDispatchPhase {
  const shape = readBillFnErrorShape(error);
  const declared = shape ? asRecord((error as { details?: unknown }).details)?.refundDispatch : undefined;
  if (declared === 'not_sent' || declared === 'refused' || declared === 'unknown') {
    return declared;
  }
  return !shape || shape.code === 'BILLFN_PROVIDER_ERROR' ? 'unknown' : 'not_sent';
}

/** A BillFn error's code and retryability, read by shape so an error from another copy of the package counts. */
function readBillFnErrorShape(error: unknown): { code: string; retryable?: boolean; message?: string } | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const { code, retryable, message } = error as Record<string, unknown>;
  if (typeof code !== 'string' || !code.startsWith('BILLFN_')) {
    return null;
  }
  return {
    code,
    ...(typeof retryable === 'boolean' ? { retryable } : {}),
    ...(typeof message === 'string' ? { message } : {})
  };
}

/**
 * Records a failed dispatch in the ledger, then on the row. One that was not sent, or that the provider refused, is
 * failed. One whose outcome is unknown stays pending (`operationStatus: 'unknown'`) and keeps the charge for the
 * provider's refund event, and a retry with its key answers it instead of sending another. A provider refund id the
 * error names (`details.providerRefundId`) is kept, and a settlement a provider event wrote first keeps its status.
 * The dispatch error is what the call reports, even if these writes fail.
 */
async function recordRefundDispatchFailure(deps: ServiceDeps, key: RefundLedgerKey, refund: BillFnRefund, error: unknown) {
  const phase = readRefundDispatchPhase(error);
  if (phase === 'unknown') {
    deps.metrics.track('refund.outcome_unknown', { provider: refund.provider });
  }
  const details = asRecord(asRecord(error)?.details) ?? {};
  const providerRefundId = readString(details, 'providerRefundId');
  // A refusal in which the provider still created the refund (it failed) leaves a refund its own event may report.
  const providerRefundCreated = phase === 'refused' && details.providerRefundCreated === true;
  try {
    await updateRefundLedger(deps, key, (ledger) => {
      const entry = ledger.entries[refund.id];
      if (!entry || entry.answered) {
        return false;
      }
      entry.answered = true;
      entry.dispatchError = {
        ...describeDispatchError(error),
        refundDispatch: phase,
        ...(providerRefundCreated ? { providerRefundCreated: true } : {})
      };
      if (providerRefundId && !entry.providerRefundId) {
        entry.providerRefundId = providerRefundId;
      }
      if (phase !== 'unknown' && !entry.settlement) {
        entry.status = 'failed';
      }
      return true;
    });
    await syncRefundRow(deps, key, refund.id);
    return;
  } catch {
    // Reported below.
  }
  deps.metrics.track('refund.failure_not_recorded', { provider: refund.provider });
}

function describeDispatchError(error: unknown): Record<string, unknown> {
  return readBillFnErrorShape(error) ?? { message: error instanceof Error ? error.message : String(error) };
}

/** Expose the customer action only while needed and keep the authorization snapshot internal. */
function refundForResponse(refund: BillFnRefund): BillFnRefund {
  if (refund.metadata && Object.hasOwn(refund.metadata, REFUND_TARGET_PRICE_METADATA_KEY)) {
    const { [REFUND_TARGET_PRICE_METADATA_KEY]: _target, ...metadata } = refund.metadata;
    refund = { ...refund, metadata: Object.keys(metadata).length ? metadata : undefined };
  }
  if (refund.clientAction === undefined || (refund.status === 'requires_action' && refund.clientAction)) {
    return refund;
  }
  const { clientAction: _clientAction, ...inactive } = refund;
  return inactive;
}

const REFUND_STATUS_BY_OPERATION = {
  applied: 'succeeded',
  requires_action: 'requires_action',
  unknown: 'pending'
} as const;

/**
 * Records what the provider answered in the ledger, then on the row. A settlement a provider event wrote first keeps
 * its status and the answer adds the details it carries, unless the settlement recorded another provider refund id:
 * it belonged to another refund, and the answer replaces it. The answer is returned even if these writes fail, since
 * the provider accepted the request.
 */
async function recordRefundDispatchResult(
  deps: ServiceDeps,
  key: RefundLedgerKey,
  refund: BillFnRefund,
  operation: BillFnProviderRefundResult
): Promise<BillFnRefund> {
  const status = REFUND_STATUS_BY_OPERATION[operation.operationStatus];
  let answer: BillFnRefund = {
    ...refund,
    status,
    operationStatus: operation.operationStatus,
    ...(operation.providerRefundId ? { providerRefundId: operation.providerRefundId } : {}),
    ...(status === 'requires_action' && operation.clientAction ? { clientAction: operation.clientAction } : {})
  };
  try {
    await updateRefundLedger(deps, key, (ledger) => {
      const entry = ledger.entries[refund.id];
      if (!entry) {
        return false;
      }
      if (
        entry.settlement &&
        operation.providerRefundId &&
        entry.providerRefundId &&
        entry.providerRefundId !== operation.providerRefundId
      ) {
        deps.metrics.track('refund.settlement.misattributed', { provider: refund.provider });
        delete entry.settlement;
      }
      entry.answered = true;
      entry.dispatchOperationStatus = operation.operationStatus;
      entry.operationStatus = projectRefundOperationStatus(entry);
      if (!entry.settlement) {
        entry.status = status;
        entry.providerRefundId = operation.providerRefundId ?? entry.providerRefundId;
      } else if (!entry.providerRefundId && operation.providerRefundId) {
        entry.providerRefundId = operation.providerRefundId;
      }
      if (entry.status === 'requires_action' && operation.clientAction) {
        entry.clientAction = operation.clientAction;
      }
      // Keep the settlement we observed if either the ledger update or the row projection fails.
      answer = { ...refund, ...projectRefundEntry(refund, entry) };
      return true;
    });
    const written = await syncRefundRow(deps, key, refund.id, operation.raw, (projected) => {
      answer = projected;
    });
    if (written) {
      return written;
    }
  } catch {
    // Reported below.
  }
  deps.metrics.track('refund.answer_not_recorded', { provider: refund.provider });
  return answer;
}

/** A settlement takes precedence over the dispatch answer. Older entries may only have the stored projection. */
function projectRefundOperationStatus(entry: RefundLedgerEntry): BillFnRefund['operationStatus'] {
  return entry.settlement?.outcome === 'succeeded' ? 'applied' : entry.dispatchOperationStatus ?? entry.operationStatus;
}

/** The row fields a ledger entry decides, keeping the row's other metadata and adding `raw` from an answer. */
function projectRefundEntry(row: BillFnRefund, entry: RefundLedgerEntry, raw?: Record<string, unknown>): Partial<BillFnRefund> {
  const {
    [REFUND_SETTLEMENT_METADATA_KEY]: _settlement,
    [REFUND_TARGET_PRICE_METADATA_KEY]: _previousTarget,
    dispatchError: _dispatchError,
    ...kept
  } = asRecord(row.metadata) ?? {};
  const { [REFUND_TARGET_PRICE_METADATA_KEY]: _rawTarget, ...providerMetadata } = raw ?? {};
  // A provider refund id another row holds was set aside when written (`writeRefundAnswer`) and is not retried.
  const conflicting = readString(kept, 'providerRefundIdConflict');
  return {
    status: entry.status,
    operationStatus: projectRefundOperationStatus(entry),
    ...(entry.providerRefundId && entry.providerRefundId !== conflicting ? { providerRefundId: entry.providerRefundId } : {}),
    ...(entry.status === 'requires_action' && entry.clientAction ? { clientAction: entry.clientAction } : {}),
    metadata: {
      ...kept,
      ...providerMetadata,
      ...(entry.dispatchError ? { dispatchError: entry.dispatchError } : {}),
      ...(entry.settlement ? { [REFUND_SETTLEMENT_METADATA_KEY]: entry.settlement } : {})
    }
  };
}

/** JSON with sorted keys, so values a store returned with reordered keys compare equal. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort(compareCodeUnits)
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Writes the refund's ledger entry onto its row: reads the row, then the ledger, and writes conditionally on the row's
 * `updatedAt`, so a writer that read an older ledger loses to one that read a newer one. Returns the row as written
 * (null when the row or its entry does not exist); throws when concurrent writes kept it from being written.
 */
async function syncRefundRow(
  deps: ServiceDeps,
  key: RefundLedgerKey,
  refundId: string,
  raw?: Record<string, unknown>,
  onProjection?: (refund: BillFnRefund) => void
): Promise<BillFnRefund | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await getRefundById(deps, refundId);
    const entry = row ? (await readRefundLedger(deps, key.id))?.entries[refundId] : undefined;
    if (!row || !entry) {
      return row;
    }
    const data = projectRefundEntry(row, entry, raw);
    // Provider metadata is returned only if the store accepted it.
    onProjection?.({ ...row, ...(raw ? projectRefundEntry(row, entry) : data) });
    if (
      !raw &&
      (Object.keys(data) as Array<keyof BillFnRefund>).every(
        (field) => stableJson(row[field] ?? (field === 'metadata' ? {} : undefined)) === stableJson(data[field])
      )
    ) {
      return row;
    }
    const written = await writeRefundAnswer(deps, row, data);
    if (written) {
      return written;
    }
  }
  throw refundSettlementContended('The refund changed while it was being written; retry', 'refund_row_contended');
}

/** Writes refund fields if the row is still as read; null when another write came first. */
async function writeRefundAnswer(deps: ServiceDeps, current: BillFnRefund, data: Partial<BillFnRefund>) {
  const updatedAt = nextRefundRevision(current.updatedAt, deps.now());
  const write = (fields: Partial<BillFnRefund>) =>
    deps.db.updateMany({
      model: TABLES.refunds,
      where: [
        { field: 'id', operator: 'eq', value: current.id },
        { field: 'updatedAt', operator: 'eq', value: current.updatedAt }
      ],
      data: { ...fields, updatedAt },
      namespace: deps.namespace
    });
  let fields = data;
  let written: number;
  try {
    written = await write(fields);
  } catch (error) {
    if (!fields.providerRefundId || !isDuplicateRecordError(error)) {
      throw error;
    }
    deps.metrics.track('refund.provider_refund_id_conflict', { provider: current.provider });
    const { providerRefundId: conflicting, ...rest } = fields;
    fields = {
      ...rest,
      metadata: { ...(rest.metadata ?? asRecord(current.metadata)), providerRefundIdConflict: conflicting }
    };
    written = await write(fields);
  }
  return written === 1 ? { ...current, ...fields, updatedAt } : null;
}

/**
 * Settles the refunds a verified provider refund event names (`correlateRefundSettlement`) in their charge's ledger,
 * as one ledger write that decides against the ledger it replaces, then on their rows. The provider's settlement
 * replaces the dispatch answer's status; a redelivery of the same event, or an event the provider issued before the
 * one that settled the refund, changes nothing in the ledger and only repairs a row write that was lost.
 */
async function settleRefundFromEvent(
  deps: ServiceDeps,
  provider: BillingProviderName,
  event: ParsedProviderEvent,
  receivedAt: number
) {
  const settlement = event.refund;
  if (!settlement) {
    return;
  }
  // Settlements are ordered by the provider's own time only: the event's time may be when BillFn read it.
  const occurredAt = settlement.occurredAt;
  if (settlement.billfnRefundId && !(await namesOwnRefund(deps, provider, settlement))) {
    deps.metrics.track('refund.settlement.unmatched', { provider, providerEventId: event.providerEventId });
    return;
  }
  // The decision clock is read before the ledgers, so the snapshot holds every answer recorded by then: a refund whose
  // answer lands after the read still awaited it at this reading, and defers the event (retried on a fresh read) rather
  // than leaving a terminal ambiguous or unmatched decision made without it.
  let chosen: { ledger: RefundLedger; result: ReturnType<typeof correlateRefundSettlement> } | undefined;
  let results: Array<NonNullable<typeof chosen>> = [];
  let exactMatchOnly = false;
  for (let pass = 0; ; pass += 1) {
    const now = deps.now().getTime();
    const snapshot = await findSettlementLedgers(deps, provider, event, settlement);
    exactMatchOnly = snapshot.exactMatchOnly;
    // Taken as read: a later read may fold legacy refunds into the same entries.
    const readIdentity = settlementLedgerIdentities(snapshot);
    results = snapshot.ledgers.map((ledger) => ({
      ledger,
      result: correlateRefundSettlement(ledger, event, settlement, now, receivedAt, exactMatchOnly)
    }));
    // A ledger holding the event's refund id is the event's; otherwise the first that names refunds for it.
    chosen =
      results.find(({ ledger }) => settlement.providerRefundId && findLedgerRefundById(ledger, settlement.providerRefundId)) ??
      results.find(({ result }) => Array.isArray(result));
    if (!chosen && results.some(({ result }) => result === 'defer')) {
      deps.metrics.track('refund.settlement.deferred', { provider, providerEventId: event.providerEventId });
      throw refundSettlementDeferred(settlement, receivedAt, now);
    }
    // A terminal ambiguous or unmatched decision writes nothing, so it stands only on ledgers that read as they did
    // (`refundLedgerReadIdentity`): no write changed them, such as an answer naming the event's refund, and no legacy
    // refund was stored or changed by an earlier release before the second read; otherwise it is made again on a fresh
    // read. A legacy row stored after the second read is not seen (`updateRefundLedger`).
    if (chosen || settlementLedgerIdentities(await findSettlementLedgers(deps, provider, event, settlement)) === readIdentity) {
      break;
    }
    if (pass + 1 >= REFUND_LEDGER_WRITE_ATTEMPTS) {
      throw refundSettlementContended(
        "The charge's refunds kept changing while this refund event was decided; retry", 'refund_ledger_contended'
      );
    }
  }
  if (!chosen) {
    deps.metrics.track(results.some(({ result }) => result === 'ambiguous') ? 'refund.settlement.ambiguous' : 'refund.settlement.unmatched', {
      provider,
      providerEventId: event.providerEventId
    });
    return;
  }
  const key: RefundLedgerKey = { id: chosen.ledger.id, provider, reference: chosen.ledger.reference };
  let settled: string[] = [];
  let changed = false;
  // Each pass decides by the clock read before its own ledger read, as the first scan does: a terminal ambiguous or
  // unmatched result here writes nothing, so no revision check would catch an answer recorded during the read.
  await updateRefundLedger(deps, key, (ledger, decidedAt) => {
    const result = correlateRefundSettlement(ledger, event, settlement, decidedAt, receivedAt, exactMatchOnly);
    if (result === 'defer') {
      throw refundSettlementDeferred(settlement, receivedAt, decidedAt);
    }
    settled = Array.isArray(result) ? result : [];
    changed = false;
    for (const refundId of settled) {
      const entry = ledger.entries[refundId]!;
      const previous = entry.settlement;
      if (previous?.providerEventId === event.providerEventId || !settlementSupersedes(previous, occurredAt, settlement.outcome)) {
        continue;
      }
      entry.settlement = { providerEventId: event.providerEventId, outcome: settlement.outcome, ...(occurredAt ? { occurredAt } : {}) };
      entry.status = settlement.outcome;
      entry.operationStatus = projectRefundOperationStatus(entry);
      if (!entry.providerRefundId && settlement.providerRefundId) {
        entry.providerRefundId = settlement.providerRefundId;
      }
      changed = true;
    }
    return changed;
  }, { confirmRead: true });
  if (changed) {
    deps.metrics.track('refund.settled', { provider, outcome: settlement.outcome });
  }
  for (const refundId of settled) {
    await syncRefundRow(deps, key, refundId);
  }
}

/** The ledgers a refund event decision read, by their read identity, to tell whether any changed since. */
function settlementLedgerIdentities(snapshot: { ledgers: RefundLedger[]; exactMatchOnly: boolean }) {
  return [snapshot.exactMatchOnly, ...snapshot.ledgers.map(refundLedgerReadIdentity)].join(',');
}

/**
 * Whether the BillFn refund a provider refund record names (`billfnRefundId`) is a refund of this provider and, when
 * the record names one, of its billing account. Its charge is checked by the ledger it is found in.
 */
async function namesOwnRefund(deps: ServiceDeps, provider: BillingProviderName, settlement: BillFnParsedRefundSettlement) {
  const refund = await deps.db.findOne<BillFnRefund>({
    model: TABLES.refunds,
    where: [{ field: 'id', operator: 'eq', value: settlement.billfnRefundId! }],
    namespace: deps.namespace
  });
  return (
    refund?.provider === provider &&
    (settlement.billfnBillingAccountId === undefined || refund.billingAccountId === settlement.billfnBillingAccountId)
  );
}

/**
 * The ledgers a refund event may settle a refund in: that of the row holding its provider refund id, and that of the
 * charge it names. A refund lives only in the ledger of the provider transaction it was sent against
 * (`dispatchReference`). Conflicting identities are unmatched. If the indexed row lags its ledger, the named charge
 * can settle the event only by an exact provider refund id match.
 */
async function findSettlementLedgers(
  deps: ServiceDeps,
  provider: BillingProviderName,
  event: ParsedProviderEvent,
  settlement: BillFnParsedRefundSettlement
) {
  const keys = new Map<string, RefundLedgerKey>();
  const chargeKey = event.providerChargeId ? buildRefundLedgerKey(provider, event.providerChargeId) : undefined;
  if (settlement.providerRefundId) {
    const byId = await deps.db.findOne<BillFnRefund>({
      model: TABLES.refunds,
      where: [
        { field: 'provider', operator: 'eq', value: provider },
        { field: 'providerRefundId', operator: 'eq', value: settlement.providerRefundId }
      ],
      namespace: deps.namespace
    });
    if (byId) {
      const key = await storedRefundLedgerKey(deps, byId);
      if (chargeKey && chargeKey.reference !== key.reference) {
        const indexedLedger = await readRefundLedgerOrLegacy(deps, key);
        if (findLedgerRefundById(indexedLedger, settlement.providerRefundId)) {
          return { ledgers: [], exactMatchOnly: true };
        }
        return { ledgers: [await readRefundLedgerOrLegacy(deps, chargeKey)], exactMatchOnly: true };
      }
      keys.set(key.id, key);
    }
  }
  if (chargeKey) {
    keys.set(chargeKey.id, chargeKey);
  }
  const ledgers: RefundLedger[] = [];
  for (const key of keys.values()) {
    const ledger = await readRefundLedgerOrLegacy(deps, key);
    if (ledger.revision > 0 || Object.keys(ledger.entries).length > 0) {
      ledgers.push(ledger);
    }
  }
  return { ledgers, exactMatchOnly: false };
}

/**
 * Whether a settlement with `outcome` the provider dated `occurredAt` (undefined when it gave no time) replaces the one
 * an entry holds. A failed settlement replaces a succeeded one only when both carry a provider time and the failed one
 * is strictly later, since releasing the charge for another refund needs the provider's own order. Otherwise any
 * settlement replaces none, a dated one replaces an undated one or one no later, and an undated one replaces only an
 * undated one.
 */
function settlementSupersedes(
  previous: RefundLedgerEntry['settlement'],
  occurredAt: string | undefined,
  outcome: 'succeeded' | 'failed'
) {
  if (!previous) {
    return true;
  }
  const previousTime = previous.occurredAt ? parseProviderEventTime(previous.occurredAt) : null;
  const time = occurredAt ? parseProviderEventTime(occurredAt) : null;
  if (previous.outcome === 'succeeded' && outcome === 'failed') {
    return previousTime !== null && time !== null && time > previousTime;
  }
  if (previousTime === null) {
    return true;
  }
  return time !== null && time >= previousTime;
}

function findLedgerRefundById(ledger: RefundLedger, providerRefundId: string) {
  return Object.keys(ledger.entries).find((refundId) => ledger.entries[refundId]!.providerRefundId === providerRefundId);
}

/** How long after its admission a refund dispatch may still be waiting for the provider's answer. */
const REFUND_ANSWER_WINDOW_MS = 120_000;
/** When a queued event whose refund settlement was deferred is delivered again, and how often at most. */
const REFUND_SETTLEMENT_RETRY_MS = 15_000;
/**
 * Runs of a webhook event job refused by a held receipt before it stops. One counts only once the claim the last one met
 * may have expired (`WEBHOOK_RECEIPT_CLAIM_LEASE_MS`), so the bound outlasts a held claim several times over.
 */
const WEBHOOK_EVENT_MAX_RECEIPT_CONFLICTS = 5;
/**
 * Deliveries of a webhook event or replay job's queue message before it is dead-lettered whatever its budget, above
 * both bounds, and whether or not its job can be marked spent (`recordWebhookRetryDisposition`).
 */
const WEBHOOK_EVENT_MAX_QUEUE_ATTEMPTS = 40;

const WEBHOOK_JOB_STATE_KEYS = ['firstDeferredAt', 'receiptConflicts', 'receiptConflictAt', WEBHOOK_DELIVERY_HANDOFF];

/** The caller's job payload with service-managed retry and handoff state removed. */
function withoutWebhookJobState(payload: Record<string, unknown>) {
  const copy = { ...payload };
  for (const key of WEBHOOK_JOB_STATE_KEYS) {
    delete copy[key];
  }
  return copy;
}

/**
 * A webhook event job's retry budget, held on its job record so it survives a move between the paths that run it: when
 * its refund settlement was first deferred (`firstDeferredAt`, the decision's time), and how many runs a held receipt
 * refused (and when the last was).
 */
function webhookRetryBudget(job: BillFnReconciliationJob) {
  const payload = job.payload ?? {};
  return {
    firstDeferredAt: typeof payload.firstDeferredAt === 'string' ? Date.parse(payload.firstDeferredAt) : Number.NaN,
    receiptConflicts: typeof payload.receiptConflicts === 'number' ? payload.receiptConflicts : 0,
    receiptConflictAt: typeof payload.receiptConflictAt === 'string' ? Date.parse(payload.receiptConflictAt) : Number.NaN
  };
}

/**
 * Whether a webhook event or replay job has spent the retries of the failure it just met: a deferred settlement once it
 * was decided at or after the event's `settleBy` (`refundSettleBy`; for an event without a provider time, counted from
 * the job's first deferral), by that decision's own clock reading whenever its failure is recorded; a held receipt for
 * a webhook event job once it was refused `WEBHOOK_EVENT_MAX_RECEIPT_CONFLICTS` times.
 */
function webhookRetryExhausted(job: BillFnReconciliationJob, error: unknown) {
  const budget = webhookRetryBudget(job);
  if (!isRefundSettlementDeferred(error)) {
    return job.kind === 'webhook-event' && budget.receiptConflicts >= WEBHOOK_EVENT_MAX_RECEIPT_CONFLICTS;
  }
  const details = asRecord(asRecord(error)?.details) ?? {};
  const settleBy = Date.parse(readString(details, 'settleBy') ?? '');
  return (
    Date.parse(readString(details, 'decidedAt') ?? '') >=
    (Number.isFinite(settleBy) ? settleBy : refundSettleBy(budget.firstDeferredAt))
  );
}

/**
 * A webhook event or replay job's payload with a failed run recorded in its retry budget (a replay's held claims are
 * bounded by its deliveries instead); none when the failure changes neither.
 */
function webhookRetryPayload(job: BillFnReconciliationJob, error: unknown, at: string) {
  const budget = webhookRetryBudget(job);
  if (isRefundSettlementDeferred(error)) {
    if (Number.isFinite(budget.firstDeferredAt)) {
      return undefined;
    }
    return { ...job.payload, firstDeferredAt: readString(asRecord(asRecord(error)?.details) ?? {}, 'decidedAt') ?? at };
  }
  if (job.kind === 'webhook-event' && isReconciliationLeaseConflict(error)) {
    if (Date.parse(at) - budget.receiptConflictAt < WEBHOOK_RECEIPT_CLAIM_LEASE_MS) {
      return undefined;
    }
    return { ...job.payload, receiptConflicts: budget.receiptConflicts + 1, receiptConflictAt: at };
  }
  return undefined;
}
const refundSettlementDeferrals = new WeakSet<object>();
const refundSettlementContentions = new WeakSet<object>();

function refundSettlementContended(message: string, reason: 'refund_ledger_contended' | 'refund_row_contended') {
  const error = createBillFnError({ code: 'BILLFN_CONFLICT', message, details: { reason }, retryable: true });
  refundSettlementContentions.add(error);
  return error;
}

function isRefundSettlementContended(error: unknown): error is ReturnType<typeof createBillFnError> {
  return typeof error === 'object' && error !== null && refundSettlementContentions.has(error);
}

/** A refund whose dispatch may still answer: pending, unanswered and admitted within the answer window. */
function awaitsRefundAnswer(entry: RefundLedgerEntry, now: number) {
  return entry.status === 'pending' && !entry.answered && now - (Date.parse(entry.sentAt) || 0) < REFUND_ANSWER_WINDOW_MS;
}

/**
 * When a deferred settlement of a refund event stops being retried, from its `refundEventBound`: once every dispatch
 * that may be its refund (admitted by the bound plus `REFUND_EVENT_CLOCK_SKEW_MS`) is past its answer window, and one
 * retry later. A dispatch admitted after that never defers the event, so later refunds cannot extend it.
 */
function refundSettleBy(bound: number) {
  return bound + REFUND_EVENT_CLOCK_SKEW_MS + REFUND_ANSWER_WINDOW_MS + REFUND_SETTLEMENT_RETRY_MS;
}

/** Provider times beyond this many milliseconds from the epoch are not used: a date that far cannot be formatted. */
const MAX_REFUND_EVENT_TIME_MS = 8_000_000_000_000_000;

/** The provider's time for a refund settlement, when it gave a usable one. */
function refundEventTime(settlement: BillFnParsedRefundSettlement) {
  const time = settlement.occurredAt ? parseProviderEventTime(settlement.occurredAt) : null;
  return time !== null && Math.abs(time) <= MAX_REFUND_EVENT_TIME_MS ? time : null;
}

/**
 * The latest admission (less `REFUND_EVENT_CLOCK_SKEW_MS`) of a refund a refund event may be: the provider's time for
 * the event, or when BillFn first received it (its receipt, `receivedAt`) if that is earlier or the provider gave no
 * usable time, since the provider created the refund before either. `null` when neither is known.
 */
function refundEventBound(settlement: BillFnParsedRefundSettlement, receivedAt: number) {
  const bound = Math.min(refundEventTime(settlement) ?? Infinity, Number.isFinite(receivedAt) ? receivedAt : Infinity);
  return Number.isFinite(bound) ? bound : null;
}

/**
 * The error deferring a refund event's settlement, with when it was decided (one clock reading) and its `settleBy`
 * (`refundSettleBy`) when its bound is known.
 */
function refundSettlementDeferred(settlement: BillFnParsedRefundSettlement, receivedAt: number, decidedAt: number) {
  const bound = refundEventBound(settlement, receivedAt);
  const error = createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: 'The refund event names no single refund while a refund of its charge awaits its answer; the event is retried',
    details: {
      reason: 'refund_settlement_uncorrelated',
      decidedAt: new Date(decidedAt).toISOString(),
      ...(bound === null ? {} : { settleBy: new Date(refundSettleBy(bound)).toISOString() })
    },
    retryable: true
  });
  refundSettlementDeferrals.add(error);
  return error;
}

function isRefundSettlementDeferred(error: unknown): error is ReturnType<typeof createBillFnError> {
  return typeof error === 'object' && error !== null && refundSettlementDeferrals.has(error);
}

/**
 * Settles the event's refunds; the error when their settlement is deferred until an answer can name the refund, so
 * the caller still applies the rest of the event and then has it retried. Other errors are thrown.
 */
async function settleRefundOrDefer(
  deps: ServiceDeps,
  provider: BillingProviderName,
  event: ParsedProviderEvent,
  receivedAt: string
) {
  try {
    await settleRefundFromEvent(deps, provider, event, Date.parse(receivedAt));
    return null;
  } catch (error) {
    if (!isRefundSettlementDeferred(error)) {
      throw error;
    }
    return error;
  }
}

/**
 * How much earlier than a refund's admission (on BillFn's clock) the provider may date the event of that refund (on
 * its clock): an event dated earlier than this is another refund's.
 */
const REFUND_EVENT_CLOCK_SKEW_MS = 60_000;

/**
 * The refunds of a ledger a verified refund event settles: the one holding the event's provider refund id, or else the
 * BillFn refund the provider's refund record names (`billfnRefundId`) when it is in this charge's ledger and holds no
 * other provider refund id (otherwise the event settles nothing; a record naming another refund than the one holding
 * its provider refund id settles nothing either). An event
 * the adapter says covers the whole transaction (`scope: 'transaction'`, Apple REFUND) settles every full refund
 * awaiting its outcome; another event without a refund id settles nothing. An event without `billfnRefundId` never
 * settles a `marked` refund (one whose dispatch sent its BillFn refund id to an adapter that returns it in the refund's
 * events) except by its provider refund id, and a marked refund is not among the refunds such an event may be (one
 * still awaiting its answer defers the event, which that answer may name). An event
 * naming a refund id no entry holds
 * settles, for succeeded and failed alike, an entry only when it is the ledger's single unsettled refund without a
 * provider refund id that may have reached the provider (whatever its mode, amount or status; two or more are
 * `ambiguous`), its dispatch answered (or
 * its answer window passed), its amount agrees with the event's (`agreesWithRefundSettlement`; a full refund that
 * another refund of the charge may have preceded at the provider is `ambiguous` and stays pending until its own marked
 * event settles it) and the event's provider time (`settlement.occurredAt`) precedes its admission by no more than
 * `REFUND_EVENT_CLOCK_SKEW_MS` (a refund admitted later is never the event's, and is not counted among those it may
 * be). A redelivery names the refunds the event already settled. `defer` while a refund the event may be still awaits
 * the answer that may name the event's refund: only those, so a refund admitted after the event never defers it, and its
 * retries end by the event's own `settleBy` (`refundSettleBy`).
 */
function correlateRefundSettlement(
  ledger: RefundLedger,
  event: ParsedProviderEvent,
  settlement: BillFnParsedRefundSettlement,
  now: number,
  receivedAt: number,
  exactMatchOnly: boolean
): string[] | 'defer' | 'unmatched' | 'ambiguous' {
  const byId = settlement.providerRefundId ? findLedgerRefundById(ledger, settlement.providerRefundId) : undefined;
  const named = settlement.billfnRefundId;
  if (byId) {
    return named && named !== byId ? 'unmatched' : [byId];
  }
  if (named && !exactMatchOnly) {
    const entry = ledger.entries[named];
    return entry && (!entry.providerRefundId || !settlement.providerRefundId) ? [named] : 'unmatched';
  }
  const entries = Object.entries(ledger.entries);
  if (!settlement.providerRefundId) {
    if (settlement.scope !== 'transaction') {
      return 'unmatched';
    }
    const named = entries
      .filter(
        ([, entry]) =>
          entry.settlement?.providerEventId === event.providerEventId ||
          (entry.mode === 'full' && !entry.marked && awaitsRefundSettlement(entry))
      )
      .map(([id]) => id);
    return named.length > 0 ? named : 'unmatched';
  }
  // The refunds the event may be: never one admitted after the provider dated the event or BillFn received it (beyond
  // the clock skew). A legacy refund's time is when its row was written, after its answer, so it is always counted.
  const bound = refundEventBound(settlement, receivedAt) ?? Infinity;
  const admitted = entries.filter(
    ([id, entry]) => (!named || id === named) && mayBeUnnamedProviderRefund(entry) && admittedByRefundEvent(entry, bound)
  );
  // An event naming a refund no entry holds may be the one an answer still on its way will name, a marked refund's
  // included: once the answer names it, the event settles that refund by its id.
  if (admitted.some(([, entry]) => awaitsRefundAnswer(entry, now))) {
    return 'defer';
  }
  if (exactMatchOnly) {
    return 'unmatched';
  }
  // Never inferred onto a refund whose dispatch sent its BillFn refund id to an adapter that returns it (`marked`): its
  // own events name it, so an event without the id is another refund's, such as one an earlier release sent during a
  // rolling upgrade.
  const unnamed = admitted.filter(([, entry]) => !entry.marked);
  // Any other refund the event could be makes it ambiguous, whether or not its amount agrees: the event may be that
  // refund's, reporting an amount BillFn does not know (a full refund's remainder). That includes one an answer
  // already failed without naming it, since its own late event names an id BillFn never learned.
  if (unnamed.length !== 1) {
    return unnamed.length === 0 ? 'unmatched' : 'ambiguous';
  }
  const [id, entry] = unnamed[0]!;
  const eventTime = refundEventTime(settlement);
  if (eventTime === null || eventTime < (Date.parse(entry.sentAt) || 0) - REFUND_EVENT_CLOCK_SKEW_MS) {
    return 'unmatched';
  }
  const agrees = agreesWithRefundSettlement(ledger, id, entry, settlement, bound);
  if (agrees === 'ambiguous') {
    return 'ambiguous';
  }
  return agrees ? [id] : 'unmatched';
}

/**
 * Whether a refund was admitted by an unknown-id event's `refundEventBound` (plus `REFUND_EVENT_CLOCK_SKEW_MS`), so it
 * may be that event's refund or have preceded it at the provider. A legacy refund's time is when its row was written,
 * after its answer, so it always counts. One admitted later never does.
 */
function admittedByRefundEvent(entry: RefundLedgerEntry, bound: number) {
  return entry.legacy === true || (Date.parse(entry.sentAt) || 0) - REFUND_EVENT_CLOCK_SKEW_MS <= bound;
}

/**
 * A refund an unknown-id event may report: no provider event settled it, BillFn does not know its provider refund id,
 * and it may exist at the provider, whatever its status. A refund recorded as never sent does not, and neither does
 * one the provider refused without creating it (`refused` without `providerRefundCreated`).
 */
function mayBeUnnamedProviderRefund(entry: RefundLedgerEntry) {
  return !entry.settlement && !entry.providerRefundId && reachedProvider(entry);
}

/** A dispatched refund whose outcome no provider event has settled yet: pending, waiting on the customer, or answered. */
function awaitsRefundSettlement(entry: RefundLedgerEntry) {
  return !entry.settlement && (entry.status === 'pending' || entry.status === 'requires_action' || entry.status === 'succeeded');
}

/**
 * Whether a refund could be the one a refund event naming an unknown refund id (and no BillFn refund) reports. A
 * partial refund agrees only by the event's amount. A full refund settles by identity (its provider refund id, the
 * BillFn refund the provider's record names, or a whole-transaction scope); BillFn cannot tell what balance the provider
 * refunded when it ran, since another refund of the charge that reached the provider may have held or taken part of it
 * whatever its later outcome. So an unmarked event agrees with a full refund only when no other refund of the charge
 * that the event's `bound` admitted (`admittedByRefundEvent`, the same bound as the refunds the event may be; legacy
 * refunds included) may have reached the provider; one admitted after the event cannot have preceded it. It then agrees
 * only when the event does not call itself partial, and then with the charge total the provider reported (or without
 * an amount or a reported total). With any such other refund the
 * answer is `ambiguous`: nothing is settled or retried, and the full refund stays pending, holding later full refunds at
 * 409, until its own marked event settles it (recovering an ambiguous one is deferred to BILL-16).
 */
function agreesWithRefundSettlement(
  ledger: RefundLedger,
  refundId: string,
  entry: RefundLedgerEntry,
  settlement: BillFnParsedRefundSettlement,
  bound: number
): boolean | 'ambiguous' {
  if (entry.mode !== 'full') {
    return settlement.amount !== undefined && entry.amount === settlement.amount;
  }
  if (
    Object.entries(ledger.entries).some(
      ([id, other]) => id !== refundId && reachedProvider(other) && admittedByRefundEvent(other, bound)
    )
  ) {
    return 'ambiguous';
  }
  // An event that calls itself partial is never a full refund's, even for the whole amount.
  if (settlement.partial === true) {
    return false;
  }
  return settlement.amount === undefined || ledger.chargeTotal === undefined || settlement.amount === ledger.chargeTotal;
}

/** Whether a refund may exist at the provider: not recorded as never sent, nor refused without being created. */
function reachedProvider(entry: RefundLedgerEntry) {
  const dispatchError = asRecord(entry.dispatchError);
  return (
    dispatchError?.refundDispatch !== 'not_sent' &&
    (dispatchError?.refundDispatch !== 'refused' || dispatchError.providerRefundCreated === true)
  );
}

async function createSubscriptionChangeRequestRecord(
  deps: ServiceDeps,
  input: Omit<BillFnSubscriptionChangeRequest, 'id'>
) {
  const changeRequest: BillFnSubscriptionChangeRequest = {
    id: deps.generateId('scr'),
    ...input
  };
  await deps.db.create({
    model: TABLES.subscriptionChangeRequests,
    data: changeRequest,
    namespace: deps.namespace
  });
  return changeRequest;
}

const RETRY_USAGE_TRANSACTION = Symbol('billfn.retryUsageTransaction');

async function incrementUsage(deps: ServiceDeps, billingAccountId: string, resource: string, amount: number) {
  assertFiniteAmount(amount, 'bytes');
  if (amount === 0) {
    return;
  }

  if (deps.db.capabilities.transactions.supported) {
    const storage = createUsageStorage({ ...deps, isDuplicateRecordError });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      // Retrying a projection insert can hit a uniqueness constraint. Repair
      // outside the transaction so a PostgreSQL statement error can't abort it.
      await storage.readSettled({ billingAccountId, resource });
      try {
        await deps.db.transaction(async (transaction) => {
          const tx = { ...deps, db: transaction as unknown as Adapter };
          const appliedAmount = await updateUsageMeter(tx, billingAccountId, resource, amount, true);
          if (appliedAmount !== 0) {
            await appendUsageLedgerEntry(tx, billingAccountId, resource, appliedAmount);
          }
        });
        return;
      } catch (error) {
        if (error !== RETRY_USAGE_TRANSACTION) {
          throw error;
        }
      }
    }
    throw createBillFnError({ code: 'BILLFN_CONFLICT', message: `Unable to update usage for ${resource} after multiple retries` });
  }

  const appliedAmount = await updateUsageMeter(deps, billingAccountId, resource, amount);
  if (appliedAmount === 0) {
    return;
  }
  try {
    await appendUsageLedgerEntry(deps, billingAccountId, resource, appliedAmount);
  } catch (error) {
    try {
      await updateUsageMeter(deps, billingAccountId, resource, -appliedAmount);
    } catch (compensationError) {
      throw createBillFnError({
        code: 'BILLFN_INTERNAL_ERROR',
        message: `Usage ledger write failed and the ${resource} meter could not be compensated`,
        details: {
          ledgerError: error instanceof Error ? error.message : String(error),
          compensationError: compensationError instanceof Error ? compensationError.message : String(compensationError)
        }
      });
    }
    throw error;
  }
}

async function updateUsageMeter(
  deps: ServiceDeps,
  billingAccountId: string,
  resource: string,
  amount: number,
  inTransaction = false
): Promise<number> {
  const timestamp = toIsoString(deps.now());
  const scope = { billingAccountId, resource };
  const meterId = usageMeterId(scope);
  const usageStorage = createUsageStorage({ ...deps, isDuplicateRecordError });
  let updated = false;
  let appliedAmount = amount;

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const existing = await (inTransaction ? usageStorage.readMeter(scope) : usageStorage.readSettled(scope));
    if (pendingWrite(existing)) {
      throw RETRY_USAGE_TRANSACTION;
    }
    if (existing) {
      // The database can treat names as equal that differ here, such as in trailing spaces.
      assertLegacyQuotaResource(deps.catalog, existing.resource);
    }

    if (!existing) {
      if (amount < 0) {
        return 0;
      }
      try {
        await deps.db.create({
          model: TABLES.usageMeters,
          data: {
            id: meterId,
            billingAccountId,
            resource,
            current: amount,
            updatedAt: timestamp
          } satisfies BillFnUsageMeter,
          namespace: deps.namespace
        });
        updated = true;
        break;
      } catch (error) {
        if (isDuplicateRecordError(error)) {
          if (inTransaction) {
            throw RETRY_USAGE_TRANSACTION;
          }
          await Promise.resolve();
          continue;
        }
        throw error;
      }
    }

    const nextCurrent = Math.max(0, existing.current + amount);
    const nextAppliedAmount = nextCurrent - existing.current;
    if (nextAppliedAmount === 0) {
      return 0;
    }
    const affected = await deps.db.updateMany({
      model: TABLES.usageMeters,
      where: [
        { field: 'id', operator: 'eq', value: existing.id },
        { field: 'current', operator: 'eq', value: existing.current },
        { field: 'usageRevision', operator: 'eq', value: existing.usageRevision ?? null }
      ],
      data: {
        current: nextCurrent,
        updatedAt: timestamp
      },
      namespace: deps.namespace
    });
    if (affected === 1) {
      appliedAmount = nextAppliedAmount;
      updated = true;
      break;
    }
    await Promise.resolve();
  }

  if (!updated) {
    throw createBillFnError({
      code: 'BILLFN_CONFLICT',
      message: `Unable to update usage for ${resource} after multiple retries`
    });
  }

  return appliedAmount;
}

async function appendUsageLedgerEntry(
  deps: ServiceDeps,
  billingAccountId: string,
  resource: string,
  amount: number
) {
  const ledger: BillFnUsageLedgerEntry = {
    id: deps.generateId('ulg'),
    billingAccountId,
    resource,
    amount,
    createdAt: toIsoString(deps.now())
  };
  await deps.db.create({
    model: TABLES.usageLedger,
    data: ledger,
    namespace: deps.namespace
  });
}

async function resolveProjectionContextForProviderState(
  deps: ServiceDeps,
  input: {
    provider: BillingProviderName;
    state: NonNullable<Awaited<ReturnType<NonNullable<BillFnProviderAdapter['verifyCheckout']>>>>;
    checkoutReferenceId?: string;
  }
) {
  const subscription = await findSubscriptionByProviderRef(
    deps,
    input.provider,
    input.state.providerSubscriptionId,
    input.state.providerChargeId,
    input.checkoutReferenceId
  );

  if (isImportPending(subscription)) {
    // Not usable until its import accepts it: the event is stored unlinked and replayed then.
    return null;
  }
  if (subscription) {
    const billingAccount = await getBillingAccountById(deps, subscription.billingAccountId);
    if (!billingAccount) {
      return null;
    }

    const plan = deps.catalog.plans.find((candidate) => candidate.planKey === subscription.planKey);
    const price = plan?.prices.find((candidate) => candidate.priceId === subscription.priceId && candidate.provider === input.provider);
    const checkoutSession = await findCheckoutSessionByProviderRef(
      deps,
      input.provider,
      input.state.providerSubscriptionId,
      input.state.providerChargeId,
      input.checkoutReferenceId
    );

    return {
      billingAccount,
      subscription,
      checkoutSession,
      plan,
      planKey: subscription.planKey,
      priceId: subscription.priceId,
      price
    };
  }

  const checkoutSession = await findCheckoutSessionByProviderRef(
    deps,
    input.provider,
    input.state.providerSubscriptionId,
    input.state.providerChargeId,
    input.checkoutReferenceId
  );

  if (!checkoutSession) {
    return null;
  }

  const billingAccount = await getBillingAccountById(deps, checkoutSession.billingAccountId);
  if (!billingAccount) {
    return null;
  }

  const plan = requirePlan(deps.catalog, checkoutSession.planKey);
  const price = requirePriceById(plan, checkoutSession.priceId);

  return {
    billingAccount,
    subscription: null,
    checkoutSession,
    plan,
    planKey: checkoutSession.planKey,
    priceId: checkoutSession.priceId,
    price
  };
}

type DodoOwnershipEvidence =
  | { kind: 'checkout'; billingAccount: BillFnBillingAccount; checkoutSession: BillFnCheckoutSession }
  | { kind: 'verified_import' | 'existing_owner'; billingAccount: BillFnBillingAccount; subscription: BillFnSubscription };

/** The owner a stored subscription gives: null when it contradicts the purchase, undefined when none is stored. */
async function findStoredDodoOwner(
  deps: OwnershipEvidenceDeps,
  input: {
    provider: BillingProviderName;
    state: VerifiedBillingState;
    billingAccountId?: string;
    checkoutReferenceId?: string;
    selection?: { planKey: string; priceId: string };
  }
): Promise<DodoOwnershipEvidence | null | undefined> {
  const { provider, state, billingAccountId, selection } = input;
  const { providerSubscriptionId, providerChargeId } = state;
  if (provider !== 'dodo' || (!providerSubscriptionId && !providerChargeId)) {
    return null;
  }

  // Read both typed references independently so a conflicting charge cannot be hidden by the subscription lookup.
  const [bySubscription, byCharge] = await Promise.all([
    findSubscriptionByProviderRef(deps, provider, providerSubscriptionId),
    findSubscriptionByProviderRef(deps, provider, undefined, providerChargeId)
  ]);
  if (
    (bySubscription && (bySubscription.provider !== provider || bySubscription.providerSubscriptionId !== providerSubscriptionId)) ||
    (byCharge && (byCharge.provider !== provider || byCharge.providerChargeId !== providerChargeId)) ||
    isImportPending(bySubscription) || isImportPending(byCharge) ||
    (byCharge?.providerSubscriptionId && providerSubscriptionId && byCharge.providerSubscriptionId !== providerSubscriptionId) ||
    (bySubscription && byCharge && bySubscription.id !== byCharge.id)
  ) {
    return null;
  }
  const subscription = bySubscription ?? byCharge;
  if (subscription) {
    if (billingAccountId !== undefined && billingAccountId !== subscription.billingAccountId) {
      return null;
    }
    const billingAccount = await getBillingAccountById(deps, subscription.billingAccountId);
    if (!billingAccount) {
      return null;
    }
    const imported = bySubscription && await hasVerifiedImport(deps, bySubscription);
    if (imported && selection && (selection.planKey !== subscription.planKey || selection.priceId !== subscription.priceId)) {
      return null;
    }
    return { kind: imported ? 'verified_import' : 'existing_owner', billingAccount, subscription };
  }
  return undefined;
}

/**
 * Resolves ownership for a state from an authenticated provider read or a verified webhook. The account, when
 * supplied, is the caller's resolved account. A checkout reference is only a lookup hint. This performs no writes
 * and does not select entitlements or approve any price change on an existing binding.
 * Callers omit `selection` for renewals of a bound purchase. It is an expected first-binding selection.
 */
export async function resolveDodoOwnershipEvidence(
  deps: OwnershipEvidenceDeps,
  input: Parameters<typeof findStoredDodoOwner>[1]
): Promise<DodoOwnershipEvidence | null> {
  const { provider, state, billingAccountId, selection } = input;
  const { providerSubscriptionId, providerChargeId } = state;
  const storedOwner = await findStoredDodoOwner(deps, input);
  if (storedOwner !== undefined) return storedOwner;

  const adapter = deps.providers.dodo;
  if (adapter?.provider !== provider || !adapter.verifyCheckoutBinding) {
    return null;
  }
  const raw = state.raw ?? {};
  // The adapter can learn the ID from Dodo while it reads a notice that omits it. It finds the checkout and proves nothing.
  const nativeCheckoutId = readString(raw, 'checkout_session_id') ?? state.paymentProviderCheckoutId ?? null;
  if (state.paymentProviderCheckoutId && state.paymentProviderCheckoutId !== nativeCheckoutId) return null;
  const recordedCheckout = await findRecordedDodoCheckout(deps, state, nativeCheckoutId);
  const checkoutSession = recordedCheckout ?? (nativeCheckoutId ? null : await findHintedDodoCheckout(deps, [
    input.checkoutReferenceId,
    readString(asRecord(raw.metadata) ?? {}, 'billfn_checkout_session_id')
  ]));
  if (
    !checkoutSession || checkoutSession.provider !== provider ||
    (billingAccountId !== undefined && billingAccountId !== checkoutSession.billingAccountId) ||
    (checkoutSession.providerSubscriptionId && checkoutSession.providerSubscriptionId !== providerSubscriptionId) ||
    (selection && (selection.planKey !== checkoutSession.planKey || selection.priceId !== checkoutSession.priceId))
  ) {
    return null;
  }
  const { providerCheckoutId, providerSubscriptionId: storedSubscriptionId } = checkoutSession;
  // The old Dodo payment-link flow could create a checkout with only a subscription ID. Only the
  // create response writes requires_action; later billing states can also write the subscription ID.
  const legacySubscriptionId = recordedCheckout && checkoutSession.status === 'requires_action' &&
    storedSubscriptionId === providerSubscriptionId ? storedSubscriptionId : undefined;
  const recordedReference = providerCheckoutId ? { providerCheckoutId }
    : legacySubscriptionId ? { recordedProviderSubscriptionId: legacySubscriptionId }
    : null;
  if (!recordedReference) {
    return null;
  }
  const price = checkoutCatalogPrice(deps.catalog, provider, checkoutSession);
  const billingAccount = price && await getBillingAccountById(deps, checkoutSession.billingAccountId);
  if (!price || !billingAccount) {
    return null;
  }
  const verified = await adapter.verifyCheckoutBinding({
    ...recordedReference,
    providerProductId: checkoutSession.providerProductId || price.providerProductId,
    kind: price.kind,
    providerSubscriptionId,
    providerChargeId, ...(adapter.capabilities.checkoutBindingProofPayment && { includeProofPayment: true })
  });
  // An import can bind the subscription while Dodo answers.
  const boundOwner = await findStoredDodoOwner(deps, { ...input, billingAccountId: billingAccount.id });
  if (boundOwner !== undefined) return boundOwner;
  if (!verified || (providerSubscriptionId && await isReplacedProviderReference(deps, provider, providerSubscriptionId))) return null;
  for (const payment of new Set([
    providerChargeId, checkoutSession.providerChargeId,
    providerCheckoutId?.startsWith('pay_') ? providerCheckoutId : undefined,
    typeof verified === 'object' ? verified.providerChargeId : undefined
  ])) {
    if (!payment) continue;
    if (await isReplacedProviderReference(deps, provider, payment)) return null;
    const holder = await findSubscriptionByProviderRef(deps, provider, undefined, payment);
    if (holder && (holder.provider !== provider || holder.providerChargeId !== payment || isImportPending(holder) ||
        holder.billingAccountId !== billingAccount.id ||
        (holder.providerSubscriptionId && holder.providerSubscriptionId !== providerSubscriptionId))) return null;
    for (const field of ['providerChargeId', 'providerCheckoutId'] as const) {
      const checkouts = await deps.db.findMany<BillFnCheckoutSession>({ model: TABLES.checkoutSessions, namespace: deps.namespace,
        where: [{ field: 'provider', operator: 'eq', value: provider }, { field, operator: 'eq', value: payment }] });
      if (checkouts.some((row) => row.provider === provider && row[field] === payment &&
        row.checkoutSessionId !== checkoutSession.checkoutSessionId)) return null;
    }
  }
  return { kind: 'checkout', billingAccount, checkoutSession };
}

/**
 * The checkout whose stored provider reference is exactly one the purchase names. Payment links created before
 * checkout sessions stored their payment as the checkout ID, while Dodo may still name a session for that payment.
 */
async function findRecordedDodoCheckout(
  deps: OwnershipEvidenceDeps,
  { providerSubscriptionId, providerChargeId }: VerifiedBillingState,
  nativeCheckoutId: string | null
) {
  for (const id of [nativeCheckoutId, providerChargeId]) {
    const found = id ? await findCheckoutSessionByProviderCheckoutId(deps, 'dodo', id) : null;
    if (found && found.providerCheckoutId === id) {
      return found;
    }
  }
  const found = await findCheckoutSessionByProviderRef(deps, 'dodo', providerSubscriptionId, providerChargeId);
  if (
    !found ||
    !((providerSubscriptionId && found.providerSubscriptionId === providerSubscriptionId) ||
      (providerChargeId && found.providerChargeId === providerChargeId))
  ) {
    return null;
  }
  // A checkout stored under another session contradicts the session Dodo names. Only a payment link has none.
  const { providerCheckoutId } = found;
  return nativeCheckoutId && providerCheckoutId && !providerCheckoutId.startsWith('pay_') ? null : found;
}

/**
 * The first checkout a lookup hint names exactly. A restore supplies its purchase reference, which can be a
 * subscription ID that names no checkout, so the hint in the provider's record is tried after it. Neither is proof.
 */
async function findHintedDodoCheckout(deps: OwnershipEvidenceDeps, hints: Array<string | null | undefined>) {
  for (const hint of hints) {
    const found = hint ? await findCheckoutSessionByProviderRef(deps, 'dodo', undefined, undefined, hint) : null;
    if (found && (found.checkoutSessionId === hint || found.providerCheckoutId === hint)) {
      return found;
    }
  }
  return null;
}

async function hasVerifiedImport(deps: OwnershipEvidenceDeps, subscription: BillFnSubscription) {
  // The operator import records its audit before making the binding usable. Subscription metadata alone is no proof.
  if (!subscription.metadata?.[BILLFN_IMPORTED_AT_METADATA_KEY]) {
    return false;
  }
  const audits = await deps.db.findMany<BillFnBillingEvent>({
    model: TABLES.billingEvents,
    where: [
      { field: 'billingAccountId', operator: 'eq', value: subscription.billingAccountId },
      { field: 'type', operator: 'eq', value: 'billfn.subscription.imported' }
    ],
    namespace: deps.namespace
  });
  return audits.some(({ billingAccountId, type, payload }) =>
    billingAccountId === subscription.billingAccountId && type === 'billfn.subscription.imported' &&
    payload.subscriptionId === subscription.id && payload.provider === subscription.provider &&
    payload.providerReference === subscription.providerSubscriptionId &&
    payload.planKey === subscription.planKey && payload.priceId === subscription.priceId
  );
}

/** A price that left the catalog fails the delivery, but the event's record can still prove the trial of its checkout. */
async function failWithTrialRecorded(deps: ServiceDeps, provider: BillingProviderName, event: ParsedProviderEvent,
  state: VerifiedBillingState, error: unknown, account?: string): Promise<never> {
  if (event.signatureVerified && (isBillFnNotFoundError(error) || hasErrorCode(error, 'BILLFN_CATALOG_PRICE_NOT_FOUND'))) {
    const billingAccountId = account ?? (await findCheckoutSessionByProviderRef(
      deps, provider, state.providerSubscriptionId, state.providerChargeId, event.checkoutReferenceId))?.billingAccountId;
    const checkoutReferenceId = event.trialCheckoutReference;
    if (billingAccountId) await recordVerifiedTrial(deps, trialStorage, { billingAccountId, provider, state, checkoutReferenceId });
  }
  throw error;
}

async function processParsedWebhookEvent(
  deps: ServiceDeps,
  providerName: BillingProviderName,
  parsedEvent: ParsedProviderEvent
) {
  const state = parsedEvent.billingState;
  if (!state) {
    return null;
  }
  const event = {
    ...await withTrustedCheckoutReference(deps, providerName, parsedEvent, state),
    trialCheckoutReference: parsedEvent.checkoutReferenceId
  };
  let projection = await resolveProjectionContextForProviderState(deps, {
    provider: providerName,
    state,
    checkoutReferenceId: event.checkoutReferenceId
  }).catch((error) => failWithTrialRecorded(deps, providerName, event, state, error));
  if (!projection) {
    const outcome = await bootstrapOrStoreUnlinkedWebhookEvent(deps, providerName, event, state);
    if (!('linked' in outcome)) {
      return outcome.handled;
    }
    projection = outcome.linked;
  }
  if (projection.subscription) {
    return applyEventToLinkedSubscription(deps, providerName, { ...event, billingState: state }, projection.subscription);
  }
  // The event resolved only through a checkout session, so applying it links the reference:
  // events stored for it before now are replayed after it, newer ones applied and older ones skipped.
  const applied = await applyParsedWebhookEvent(deps, providerName, { ...event, billingState: state }, projection);
  const linked =
    applied?.subscription ??
    (await findSubscriptionByProviderRef(
      deps,
      providerName,
      state.providerSubscriptionId,
      state.providerChargeId,
      event.checkoutReferenceId
    ));
  if (linked) {
    await replayUnlinkedWebhookEventsOrThrow(deps, linked);
  }
  return applied;
}

/**
 * Applies an event that resolved to a subscription. Events stored before its
 * reference was linked go first, so provider event-time order holds; an unread
 * window event does not hold this event back and is retried after it.
 */
async function applyEventToLinkedSubscription(
  deps: ServiceDeps,
  providerName: BillingProviderName,
  event: ParsedProviderEvent & { billingState: VerifiedBillingState },
  subscription: BillFnSubscription
) {
  const state = event.billingState;
  const { windowUnread } = await replayUnlinkedWebhookEventsOrThrow(deps, subscription, { deferWindowUnread: true });
  // This run's replay, or one another run finished, may have replaced the reference this event matched.
  const refreshed = await resolveProjectionContextForProviderState(deps, {
    provider: providerName,
    state,
    checkoutReferenceId: event.checkoutReferenceId
  });
  if (!refreshed) {
    // The event is retained, never applied to the subscription it matched nor used to bootstrap another.
    await storeUnlinkedWebhookEvent(deps, providerName, event, {
      providerReference: (state.providerSubscriptionId ?? state.providerChargeId) as string,
      reason: 'provider_reference_replaced',
      metadataBillingAccountId: readBillingAccountMetadata(event, state)
    });
    if (windowUnread) {
      // The replay that replaced the reference closed the window, so the unread event is now skipped;
      // this delivery's redelivery would no longer reach the subscription, so it is replayed here.
      await replayUnlinkedWebhookEventsOrThrow(deps, subscription);
    }
    return null;
  }
  const linkedBefore = refreshed.subscription;
  const applied = await applyParsedWebhookEvent(deps, providerName, event, refreshed);
  // An event that adds a provider reference links the events stored for it, including an event
  // skipped as older than the subscription's state, which still links its missing references.
  const linkedAfter =
    applied?.subscription ?? (linkedBefore ? await getSubscriptionById(deps, linkedBefore.id) : null);
  const replayAgain = linkedAfter ?? linkedBefore;
  // A newer event closes the window, so the unread event is then skipped; one still unread fails this
  // delivery. One on a reference this event replaced was recorded as replaced by its write.
  if (replayAgain && (windowUnread || (linkedAfter && addsProviderReference(linkedBefore, linkedAfter)))) {
    await replayUnlinkedWebhookEventsOrThrow(deps, replayAgain);
  }
  return applied;
}

function reportsRefundOrDispute(event: ParsedProviderEvent) {
  return event.refund?.scope === 'transaction' || /^(refund|dispute)\./.test(event.type);
}

async function applyParsedWebhookEvent(
  deps: ServiceDeps,
  providerName: BillingProviderName,
  event: ParsedProviderEvent & { billingState: VerifiedBillingState },
  projection: ProviderProjectionContext,
  retained = false
) {
  const { subscription, billingAccount } = projection;
  const state = event.billingState;
  const order = subscription && event.occurredAt ? orderProviderEvent(subscription, event.occurredAt) : 'apply';
  const accessReduced = reducesAccess(state);
  // A partial refund notice never dates the revocation, even when the payment read shows a full refund: `receivedAt`,
  // when BillFn saw that, then does. `occurredAt` may be on the provider's clock and only orders the state.
  const eventTiming: Pick<ApplyVerificationStateInput, 'occurredAt' | 'accessRevokedAt' | 'receivedAt' | 'untimed'> = {
    occurredAt: event.occurredAt,
    receivedAt: event.receivedAt,
    untimed: event.untimed,
    accessRevokedAt: signedWebhookRevocationTime(providerName, event)
  };
  const ordersFacts = ordersSubscriptionFacts(providerName);
  const refundOrDispute = reportsRefundOrDispute(event);
  const transactionScoped = accessReduced && (refundOrDispute || (providerName === 'apple' && state.subscriptionStatus === 'canceled'));
  const retired = subscription && !projection.price && event.signatureVerified;
  const partialRevocation = providerName === 'apple' && /^REFUND(\.|$)/.test(event.type) && event.refund?.scope !== 'transaction';
  // A partial refund never revokes, but one inside a committed mutation window may hide a full revocation the read shows.
  if (retired && order !== 'reconcile' && partialRevocation) {
    return null;
  }
  const reference = transactionScoped || !state.providerSubscriptionId ? 'providerChargeId' : 'providerSubscriptionId';
  const requiredReference = accessReduced || (retired && order === 'reconcile') ? reference : undefined;
  if (subscription && requiredReference && !matchesProviderStateReference(subscription, state, requiredReference, Boolean(projection.price))) {
    if (event.signatureVerified) {
      // The state is not this subscription's, but the record can still prove the trial of the checkout it names.
      await recordVerifiedTrial(deps, trialStorage, {
        billingAccountId: billingAccount.id, provider: providerName, state, checkoutReferenceId: event.trialCheckoutReference
      });
    }
    if (
      providerName === 'apple' && requiredReference === 'providerChargeId' && order !== 'skip' && state.providerChargeId &&
      matchesProviderStateReference(subscription, state, 'providerSubscriptionId')
    ) {
      // The notice may name a renewal BillFn has not linked yet; the provider read shows whether that charge is current.
      await reconcileMutationWindowEvent(deps, subscription, projection.price
        ? { billingAccount, ...((await resolveProviderEventPriceReference(deps, providerName, event, subscription)) ?? requireProjectionSelection(deps, projection)), subscription, state, requiredReference, ...eventTiming, providerEventId: event.providerEventId, partialRevocation }
        : { billingAccount, subscription, state, requiredReference, ...eventTiming, providerEventId: event.providerEventId, partialRevocation });
    }
    // An earlier delivery may have saved the revocation before its snapshot write failed; a redelivery finishes it.
    if (providerName === 'apple' && accessReduced) await projectSubscriptionEntitlements(deps, subscription.billingAccountId);
    return null;
  }
  if (subscription && retired && requiredReference) {
    const applied = await applyEventState(deps, {
      billingAccount, subscription, state, requiredReference, ...eventTiming, providerEventId: event.providerEventId, partialRevocation,
      trialCheckoutReference: event.trialCheckoutReference
    });
    // A skipped Apple revocation may follow a saved state whose snapshot write failed.
    if (!applied && providerName === 'apple' && accessReduced) await projectSubscriptionEntitlements(deps, subscription.billingAccountId);
    return applied;
  }
  // Where facts are ordered separately, an older event with a price can still name a newer plan or charge.
  const skipped = order === 'skip' && (!projection.price || !ordersFacts);
  if (subscription && event.signatureVerified && (skipped || (retired && !accessReduced))) {
    await recordVerifiedTrial(deps, trialStorage, {
      billingAccountId: billingAccount.id, provider: providerName, state, checkoutReferenceId: event.trialCheckoutReference
    });
  }
  if (subscription && skipped) {
    await completeTermRevocation(deps, subscription, { state, ...eventTiming, partialRevocation });
    await recordLateCheckoutPayment(deps, projection.checkoutSession, subscription, state, {
      type: event.type, occurredAt: event.occurredAt, alreadySettledOnly: true
    });
    // An earlier delivery of an access-reducing notice may have saved its state before the snapshot write failed.
    if (accessReduced && providerName === 'apple') await projectSubscriptionEntitlements(deps, subscription.billingAccountId);
    if (projection.price) {
      await linkSkippedEventReferences(deps, subscription, state);
    } else if (retired) {
      await linkRetiredPriceCharge(deps, subscription, state);
    }
    deps.metrics.track('reconciliation.event.skipped', {
      provider: providerName,
      providerEventId: event.providerEventId,
      reason: 'out_of_order'
    });
    return null;
  }
  // A retained activation without a price cannot apply or hold back a later revocation.
  if (retained && !projection.price && !accessReduced) return null;
  const selection = requireProjectionSelection(deps, projection);
  const namesPlan = ordersFacts && !refundOrDispute;
  const eventPrice = namesPlan
    ? await resolveNamedPlan(deps, providerName, event, subscription, projection.checkoutSession)
      .catch((error) => failWithTrialRecorded(deps, providerName, event, state, error, billingAccount.id))
    : !ordersFacts || order === 'reconcile' ? await resolveProviderEventPriceReference(deps, providerName, event, subscription) : null;
  const applied = await applyEventState(deps, {
    billingAccount: projection.billingAccount,
    provider: providerName,
    ...(eventPrice ?? selection),
    namesPlan: namesPlan && Boolean(eventPrice),
    checkoutSession: projection.checkoutSession ?? undefined,
    trialCheckoutReference: event.trialCheckoutReference,
    subscription: projection.subscription ?? undefined,
    state: event.billingState,
    requiredReference: subscription ? requiredReference : undefined,
    ...eventTiming,
    // The provider event keys its lifecycle entry, so a delivery and a replay of it record it once.
    providerEventId: event.providerEventId,
    providerEventType: event.type,
    refundOrDispute,
    partialRevocation
  });
  if (!applied) {
    deps.metrics.track('reconciliation.event.skipped', {
      provider: providerName,
      providerEventId: event.providerEventId,
      reason: 'out_of_order'
    });
  }
  return applied;
}

function requireProjectionSelection(deps: ServiceDeps, projection: ProviderProjectionContext): CatalogSelection {
  const plan = projection.plan ?? requirePlan(deps.catalog, projection.planKey);
  return { plan, price: projection.price ?? requirePriceById(plan, projection.priceId, projection.subscription?.provider) };
}

function reducesAccess(state: VerifiedBillingState) {
  return state.subscriptionStatus !== 'pending' && entitlementStatus(state.subscriptionStatus) === 'inactive';
}

/** Whether `current` lost the access `atRead` had, while `state` grants access without a later period start. */
function lostAccessSinceRead(atRead: BillFnSubscription, current: BillFnSubscription, state: VerifiedBillingState) {
  const grants = (status: SubscriptionStatus) => entitlementStatus(status) !== 'inactive';
  const laterPeriod = Date.parse(state.currentPeriodStart ?? '') > Date.parse(current.currentPeriodStart ?? '');
  return grants(atRead.status) && !grants(current.status) && grants(state.subscriptionStatus) && !laterPeriod;
}

/** Whether `current` regained the access `atRead` lacked, while `state` takes access away. */
function regainedAccessSinceRead(atRead: BillFnSubscription, current: BillFnSubscription, state: VerifiedBillingState) {
  return entitlementStatus(atRead.status) === 'inactive' && entitlementStatus(current.status) !== 'inactive' && reducesAccess(state);
}

/** StoreKit revocations and access-preserving observations must describe the bound charge. */
function appleReadRequiresCharge(subscription: BillFnSubscription, state: VerifiedBillingState) {
  return subscription.provider === 'apple' &&
    (state.subscriptionStatus === 'canceled' || (Boolean(subscription.providerChargeId) && !reducesAccess(state)));
}

function matchesProviderStateReference(
  subscription: BillFnSubscription,
  state: Pick<VerifiedBillingState, ProviderStateReference>,
  field: ProviderStateReference,
  allowChargeLink = false
) {
  return Boolean(state[field] && (
    state[field] === subscription[field] ||
    // A configured-price event can complete a charge-only binding, as long as the charge still matches.
    (allowChargeLink && field === 'providerSubscriptionId' && !subscription.providerSubscriptionId &&
      state.providerChargeId && state.providerChargeId === subscription.providerChargeId) ||
    // An Apple row with no stored charge has only its original transaction, which is also its first charge.
    (field === 'providerChargeId' && subscription.provider === 'apple' && !subscription.providerChargeId &&
      state.providerChargeId === subscription.providerSubscriptionId)
  ));
}

/**
 * Handles a verified event whose provider reference matches no local
 * subscription or checkout. Provider metadata naming an existing billing
 * account bootstraps the subscription from the provider record; any other
 * event is stored as unlinked, so the webhook is acknowledged and the event is
 * replayed once the reference is linked.
 */
async function bootstrapOrStoreUnlinkedWebhookEvent(
  deps: ServiceDeps,
  providerName: BillingProviderName,
  event: ParsedProviderEvent,
  state: VerifiedBillingState
): Promise<{ linked: ProviderProjectionContext } | { handled: ProjectionResult | null }> {
  const providerReference = state.providerSubscriptionId ?? state.providerChargeId;
  if (!providerReference) {
    deps.metrics.track('reconciliation.event.skipped', {
      provider: providerName,
      providerEventId: event.providerEventId,
      reason: 'provider_reference_missing'
    });
    return { handled: null };
  }
  const metadataBillingAccountId = readBillingAccountMetadata(event, state);
  const existing = await findSubscriptionByProviderRef(
    deps,
    providerName,
    state.providerSubscriptionId,
    state.providerChargeId,
    event.checkoutReferenceId
  );
  let reason: BillFnUnlinkedWebhookEventReason;
  const importPending = isImportPending(existing);
  if (importPending) {
    // Its import replays this event once it accepts the row; a refused import leaves it unlinked.
    reason = 'subscription_import_pending';
  } else if (existing) {
    // A link that committed after this event's first lookup is applied to like any linked reference.
    const projection = await resolveProjectionContextForProviderState(deps, {
      provider: providerName,
      state,
      checkoutReferenceId: event.checkoutReferenceId
    });
    if (projection) {
      return { linked: projection };
    }
    // The subscription's billing account is gone; the reference must not be rebound to another one.
    reason = 'billing_account_unavailable';
  } else if (await namesReplacedReference(deps, providerName, event, state)) {
    // No subscription holds a reference a write replaced: the event never bootstraps another one.
    reason = 'provider_reference_replaced';
  } else if (metadataBillingAccountId) {
    const bootstrap = await bootstrapFromMetadata(deps, providerName, event, state, metadataBillingAccountId);
    if (typeof bootstrap !== 'string') {
      return bootstrap;
    }
    reason = bootstrap;
  } else {
    reason = 'billing_account_metadata_missing';
  }

  await storeUnlinkedWebhookEvent(deps, providerName, event, {
    providerReference,
    reason,
    metadataBillingAccountId
  });
  if (existing && !importPending) {
    return { handled: null };
  }
  // A link (or an import's acceptance) that committed while this event was being stored would have missed it;
  // replay it now. The replay skips a row still pending.
  const linked = await findSubscriptionByProviderRef(
    deps,
    providerName,
    state.providerSubscriptionId,
    state.providerChargeId,
    event.checkoutReferenceId
  );
  if (linked) {
    await replayUnlinkedWebhookEventsOrThrow(deps, linked);
  }
  return { handled: null };
}

/** Bootstraps the subscription for the account the metadata names, or returns why the event is stored unlinked. */
async function bootstrapFromMetadata(
  deps: ServiceDeps,
  providerName: BillingProviderName,
  event: ParsedProviderEvent,
  state: VerifiedBillingState,
  billingAccountId: string
): Promise<{ handled: ProjectionResult | null } | BillFnUnlinkedWebhookEventReason> {
  const billingAccount = await getBillingAccountById(deps, billingAccountId);
  if (!billingAccount) {
    return 'billing_account_not_found';
  }
  const eventPrice = await resolveProviderEventPriceReference(deps, providerName, event, null);
  if (!eventPrice) {
    if (event.signatureVerified) {
      // The price left the catalog, but the record can still prove the trial of the checkout it names.
      await recordVerifiedTrial(deps, trialStorage, {
        billingAccountId: billingAccount.id, provider: providerName, state, checkoutReferenceId: event.trialCheckoutReference
      });
    }
    return 'price_not_found';
  }
  return {
    handled: await bootstrapSubscriptionFromWebhookEvent(deps, providerName, event, {
      billingAccount,
      plan: eventPrice.plan,
      price: eventPrice.price,
      state
    })
  };
}

async function bootstrapSubscriptionFromWebhookEvent(
  deps: ServiceDeps,
  providerName: BillingProviderName,
  event: ParsedProviderEvent,
  input: {
    billingAccount: BillFnBillingAccount;
    plan: ReturnType<typeof requirePlan>;
    price: BillFnPriceDefinition;
    state: VerifiedBillingState;
  }
) {
  // A concurrent delivery that creates the same reference first makes this an ordered update.
  const refundOrDispute = reportsRefundOrDispute(event);
  const applied = await applyEventState(deps, {
    billingAccount: input.billingAccount,
    provider: providerName,
    plan: input.plan,
    price: input.price,
    state: input.state,
    trialCheckoutReference: event.trialCheckoutReference,
    namesPlan: !refundOrDispute,
    refundOrDispute,
    occurredAt: event.occurredAt,
    receivedAt: event.receivedAt,
    providerEventId: event.providerEventId,
    providerEventType: event.type
  });
  deps.metrics.track('webhook.subscription.bootstrapped', {
    provider: providerName,
    applied: Boolean(applied)
  });
  if (!applied) {
    deps.metrics.track('reconciliation.event.skipped', {
      provider: providerName,
      providerEventId: event.providerEventId,
      reason: 'out_of_order'
    });
  }
  const subscription =
    applied?.subscription ??
    (await findSubscriptionByProviderRef(
      deps,
      providerName,
      input.state.providerSubscriptionId,
      input.state.providerChargeId
    ));
  if (subscription) {
    await replayUnlinkedWebhookEventsOrThrow(deps, subscription);
  }
  return applied;
}

async function storeUnlinkedWebhookEvent(
  deps: ServiceDeps,
  providerName: BillingProviderName,
  event: ParsedProviderEvent,
  input: {
    providerReference: string;
    reason: BillFnUnlinkedWebhookEventReason;
    metadataBillingAccountId: string | null;
  }
) {
  const now = deps.now();
  const timestamp = toIsoString(now);
  const record: BillFnUnlinkedWebhookEvent = {
    id: buildUnlinkedWebhookEventId(providerName, event.providerEventId),
    provider: providerName,
    providerEventId: event.providerEventId,
    providerReference: input.providerReference,
    // The charge of an event that also names its subscription, so linking either reference finds it.
    providerSecondaryReference:
      event.billingState?.providerChargeId && event.billingState.providerChargeId !== input.providerReference
        ? event.billingState.providerChargeId
        : null,
    eventType: event.type,
    occurredAt: event.occurredAt ?? null,
    reason: input.reason,
    metadataBillingAccountId: input.metadataBillingAccountId,
    status: 'unlinked',
    event: serializeParsedWebhookEvent(event, event.receivedAt),
    replayClaimId: null,
    replayClaimedAt: null,
    replayedAt: null,
    subscriptionId: null,
    error: null,
    expiresAt: toIsoString(new Date(now.getTime() + UNLINKED_WEBHOOK_EVENT_RETENTION_MS)),
    createdAt: timestamp,
    updatedAt: timestamp
  };
  try {
    await deps.db.create({
      model: TABLES.unlinkedWebhookEvents,
      data: record,
      namespace: deps.namespace
    });
  } catch (error) {
    // A redelivered or replayed event keeps the row it already has, but a replaced reference is recorded
    // on it, so the event never bootstraps a subscription later.
    if (!isDuplicateRecordError(error)) {
      throw error;
    }
    if (input.reason === 'provider_reference_replaced') {
      await deps.db.updateMany({
        model: TABLES.unlinkedWebhookEvents,
        where: [{ field: 'id', operator: 'eq', value: record.id }],
        data: { reason: input.reason, updatedAt: timestamp },
        namespace: deps.namespace
      });
    }
    return;
  }
  deps.metrics.track('webhook.event.unlinked', {
    provider: providerName,
    reason: input.reason
  });
  await purgeExpiredUnlinkedWebhookEvents(deps, timestamp);
}

async function purgeExpiredUnlinkedWebhookEvents(deps: ServiceDeps, timestamp: string) {
  try {
    await deps.db.deleteMany({
      model: TABLES.unlinkedWebhookEvents,
      where: [{ field: 'expiresAt', operator: 'lt', value: timestamp }],
      namespace: deps.namespace
    });
  } catch (error) {
    // Retention cleanup must not make the provider redeliver an event that is already stored.
    deps.metrics.track('webhook.unlinked.purge_failed', {
      error: error instanceof Error ? error.message : String(error)
    });
  }
}

type UnlinkedReplayResult = {
  applied: number;
  skipped: number;
  /** Events left for a later replay, counted from the one the replay stopped at. */
  pending: number;
  /** Set when the replay stopped at an event another, unexpired replay run holds. */
  held?: boolean;
  /** Set when the replay reached its per-run bound with events left. */
  bounded?: boolean;
  /** Set when the replay stopped because applying an event failed. */
  failure?: { error: unknown };
  /** The first window-read failure of an event left retained so the operation is retried. */
  windowUnread?: { error: unknown };
  /** Every event this pass left window-unread; one whose reference was then lost no longer counts. */
  unreadRows?: Array<{ row: BillFnUnlinkedWebhookEvent; error: unknown }>;
};

/**
 * What replaying one retained event did. `displaced`: an event replayed before
 * it replaced the reference it matched; `window_unread`: it is inside a
 * committed mutation's window and the provider read failed with no queue.
 */
type UnlinkedReplayOutcome =
  | { kind: 'replayed' | 'skipped'; subscriptionId: string }
  | { kind: 'displaced' | 'unresolved' }
  | { kind: 'window_unread'; error: unknown };

/**
 * Applies unexpired unlinked events for the subscription's provider references
 * in provider event-time order, as one ordered queue. When an applied or
 * skipped event gives the subscription a provider reference, including one it
 * held earlier in the run, the events stored for that reference (as primary or
 * secondary reference) are merged into the queue in order before the next
 * event, so an event naming a reference the subscription held only between two
 * replayed events is still found. An event
 * older than the subscription's current provider state (the last applied
 * event, or a live provider read) is marked skipped. An event that no longer
 * resolves to a subscription, because an earlier replayed event replaced its
 * reference, stays unlinked with reason `provider_reference_replaced` and the
 * replay continues past it. Every write that drops a reference records it as
 * replaced (`recordReplacedProviderReferences`) and marks the events still
 * unlinked on it, as does the end of the pass for one held during it and lost
 * since; they no longer count as left at the bound. An event inside a
 * committed mutation's window whose provider read fails (no queue) stays
 * unlinked with the error, the replay continues, and the operation fails
 * afterwards so it is retried. A
 * replay stops at the first event another replay holds or that fails to apply,
 * leaving it and later events for the next replay, so the order is kept.
 */
async function replayUnlinkedWebhookEvents(
  deps: ServiceDeps,
  subscription: BillFnSubscription
): Promise<UnlinkedReplayResult> {
  const result: UnlinkedReplayResult = { applied: 0, skipped: 0, pending: 0 };
  if (isImportPending(subscription)) {
    // A pending import row is not linked yet: its import replays the events once it accepts the row.
    return result;
  }
  const queue = createUnlinkedReplayQueue(deps, subscription.provider);
  let latest = subscription;
  await queue.discover(subscription);
  for (let processed = 0; processed < UNLINKED_WEBHOOK_EVENT_REPLAY_MAX_EVENTS; processed += 1) {
    const candidate = queue.next();
    if (!candidate) {
      break;
    }
    const step = await replayUnlinkedWebhookEvent(deps, candidate, result);
    if (step === 'stopped') {
      result.pending = queue.remaining() + 1;
      break;
    }
    if (step === 'continue') {
      // Left unlinked (or finished elsewhere): it is queued again if its reference is regained.
      queue.release(candidate);
    }
    // Applied events, skipped ones that linked a missing reference, and events another run finished
    // (which may have stopped before replaying what they linked) can add a reference.
    const current = await getSubscriptionById(deps, subscription.id);
    if (current) {
      latest = current;
      await queue.discover(current);
    }
  }
  // Events on a reference held earlier in the pass and lost since (including to another run) are
  // marked replaced; they are no longer replayable.
  const latestReferences = providerReferencesOf(latest);
  const lost = queue.heldReferences().filter((reference) => !latestReferences.includes(reference));
  await recordReplacedReferenceEvents(deps, subscription.provider, lost, latestReferences);
  // An unread event on a reference the subscription no longer holds is recorded as replaced, not retried.
  result.windowUnread = result.unreadRows?.find((unread) => namesAnyReference(unread.row, latestReferences));
  const remaining = queue.remaining(latestReferences);
  if (!result.held && !result.failure && remaining > 0) {
    // The bound was reached with replayable events left: the replay is unfinished, so the operation is retried.
    result.pending = remaining;
    result.bounded = true;
  }

  if (result.applied > 0 || result.skipped > 0) {
    deps.metrics.track('webhook.unlinked.replayed', {
      provider: subscription.provider,
      applied: result.applied,
      skipped: result.skipped
    });
  }
  return result;
}

/**
 * The ordered replay queue. `discover` merges the unexpired events stored for
 * every reference the subscription gained since the previous discovery (a
 * first gain or a regain); `release` lets a visited event that stayed unlinked
 * be queued again. `heldReferences` lists every reference seen in the pass.
 */
function createUnlinkedReplayQueue(deps: ServiceDeps, provider: BillingProviderName) {
  const timestamp = toIsoString(deps.now());
  let observed = new Set<string>();
  const held = new Set<string>();
  const queued = new Set<string>();
  let pending: BillFnUnlinkedWebhookEvent[] = [];
  return {
    async discover(subscription: BillFnSubscription) {
      const current = providerReferencesOf(subscription);
      const gained = current.filter((reference) => !observed.has(reference));
      observed = new Set(current);
      current.forEach((reference) => held.add(reference));
      if (gained.length === 0) {
        return;
      }
      const found = await findUnlinkedWebhookEventsForReferences(deps, provider, gained, timestamp);
      const added = found.filter((row) => !queued.has(row.id));
      added.forEach((row) => queued.add(row.id));
      pending = [...pending, ...added].sort(compareUnlinkedWebhookEvents);
    },
    release: (row: BillFnUnlinkedWebhookEvent) => queued.delete(row.id),
    /** Every reference the subscription held during the pass. */
    heldReferences: () => [...held],
    next: () => pending.shift(),
    /** Queued events, or with `references` only those naming one: the ones a later replay still finds. */
    remaining: (references?: string[]) =>
      references ? pending.filter((row) => namesAnyReference(row, references)).length : pending.length
  };
}

/**
 * Marks every unfinished event stored for a reference a subscription dropped,
 * and naming none it kept, with reason `provider_reference_replaced`, whatever
 * it was left as (window-unread, unresolved, not visited, or claimed by a
 * replay run that may never release it). The recorded reference, not this
 * reason, keeps such an event from bootstrapping. Only the reason (and an
 * unclaimed event's last error) is written, never on an event another run
 * finished, so a run holding the event
 * keeps its claim. A regain still replays it, since discovery ignores the
 * reason, as does the subscription that holds a reference it names.
 */
async function recordReplacedReferenceEvents(deps: ServiceDeps, provider: BillingProviderName, dropped: string[], kept: string[]) {
  if (dropped.length === 0) {
    return;
  }
  const timestamp = toIsoString(deps.now());
  const rows = await findUnlinkedWebhookEventsForReferences(deps, provider, dropped, timestamp);
  const stale = rows.filter((row) => row.reason !== 'provider_reference_replaced' && !namesAnyReference(row, kept));
  const replaced = { reason: 'provider_reference_replaced', updatedAt: timestamp };
  const record = (row: BillFnUnlinkedWebhookEvent, statuses: string[], data: Record<string, unknown>) =>
    deps.db.updateMany({
      model: TABLES.unlinkedWebhookEvents,
      where: [
        { field: 'id', operator: 'eq', value: row.id },
        { field: 'status', operator: 'in', value: statuses }
      ],
      data,
      namespace: deps.namespace
    });
  // An unclaimed event also drops its last replay error; a claimed one gets only the reason.
  await Promise.all(
    stale.map(async (row) => {
      if ((await record(row, ['unlinked'], { ...replaced, error: null })) === 0) {
        await record(row, ['unlinked', 'replaying'], replaced);
      }
    })
  );
}

/**
 * Before a write from `before` to `after`, records each reference it drops, and
 * each one `before` has pending that `after` does not hold, as replaced
 * (`recordReplacedProviderReferences`), then marks the retained events on them.
 * A failure throws, except during a committed provider mutation, which is never
 * failed by it: the references it could not record are returned, and its write
 * saves them pending (`withPendingReplacements`). Pending references are
 * recorded here before the caller's write clears them, so a guard that reads
 * pending and then recorded references never misses one
 * (`namesReplacedReference`).
 */
async function recordDroppedReferences(
  deps: ServiceDeps,
  before: BillFnSubscription,
  after: BillFnSubscription,
  committed: boolean
): Promise<string[]> {
  const kept = providerReferencesOf(after);
  const dropped = [...new Set([...providerReferencesOf(before), ...pendingReplacedReferencesOf(before)])].filter(
    (reference) => !kept.includes(reference)
  );
  if (dropped.length === 0) {
    return [];
  }
  try {
    await recordReplacedProviderReferences(deps, before, dropped);
  } catch (error) {
    if (!committed) {
      throw error;
    }
    return dropped;
  }
  try {
    await recordReplacedReferenceEvents(deps, before.provider, dropped, kept);
  } catch (error) {
    // Once the reference is recorded, the events' reason is informational.
    if (!committed) {
      throw error;
    }
  }
  return [];
}

/**
 * Records references a subscription dropped in `replacedProviderReferences`,
 * one row per provider and reference, naming the subscription that dropped it
 * last. While no subscription holds the reference, no event naming it, with
 * any event id or billing account metadata, bootstraps a subscription.
 */
async function recordReplacedProviderReferences(
  deps: ServiceDeps,
  subscription: Pick<BillFnSubscription, 'id' | 'billingAccountId' | 'provider'>,
  references: string[]
) {
  const timestamp = toIsoString(deps.now());
  const data = { subscriptionId: subscription.id, billingAccountId: subscription.billingAccountId, replacedAt: timestamp, updatedAt: timestamp };
  await Promise.all(
    references.map(async (providerReference) => {
      const id = `rpr_${subscription.provider}_${Buffer.from(providerReference).toString('base64url')}`;
      const update = () =>
        deps.db.updateMany({
          model: TABLES.replacedProviderReferences,
          where: [{ field: 'id', operator: 'eq', value: id }],
          data,
          namespace: deps.namespace
        });
      if ((await update()) > 0) {
        return;
      }
      try {
        await deps.db.create<BillFnReplacedProviderReference>({
          model: TABLES.replacedProviderReferences,
          data: { id, provider: subscription.provider, providerReference, ...data, createdAt: timestamp },
          namespace: deps.namespace
        });
      } catch (error) {
        // A concurrent write recorded it first.
        if (!isDuplicateRecordError(error)) {
          throw error;
        }
        await update();
      }
    })
  );
}

/** The references a subscription replaced: the ones its writes recorded and the ones it saved pending, without any it holds. */
async function replacedReferencesOf(deps: Pick<ServiceDeps, 'db' | 'namespace'>, subscription: BillFnSubscription) {
  const recorded = await deps.db.findMany<BillFnReplacedProviderReference>({
    model: TABLES.replacedProviderReferences,
    where: [
      { field: 'provider', operator: 'eq', value: subscription.provider },
      { field: 'subscriptionId', operator: 'eq', value: subscription.id }
    ],
    namespace: deps.namespace
  });
  const held = new Set(providerReferencesOf(subscription));
  return [...new Set([...recorded.map((row) => row.providerReference), ...pendingReplacedReferencesOf(subscription)])]
    .filter((reference) => !held.has(reference));
}

/** The references a subscription's write saved pending, without any it holds again. */
function pendingReplacedReferencesOf(subscription: BillFnSubscription) {
  const pending = subscription.metadata?.[PENDING_REPLACED_REFERENCES_METADATA_KEY];
  const held = new Set(providerReferencesOf(subscription));
  return Array.isArray(pending)
    ? pending.filter((reference): reference is string => typeof reference === 'string' && !held.has(reference))
    : [];
}

/** A write's metadata and flag for the references it saves pending; both are cleared once none are. */
function withPendingReplacements(metadata: Record<string, unknown> | undefined, pending: string[]) {
  const { [PENDING_REPLACED_REFERENCES_METADATA_KEY]: _previous, ...rest } = metadata ?? {};
  return pending.length > 0
    ? { metadata: { ...rest, [PENDING_REPLACED_REFERENCES_METADATA_KEY]: pending }, replacedReferencesPending: true }
    : { metadata: rest, replacedReferencesPending: null };
}

/**
 * Whether an event that resolves to no subscription names a replaced
 * reference, whatever its event id or the account its metadata names: one a
 * subscription write dropped and recorded, one a committed mutation's write
 * saved pending (any subscription of the provider), or the one it was
 * retained on when a replay replaced it. A reference a subscription holds
 * again resolves to it first. Only bootstrap is gated by it.
 *
 * Linearization contract with the writers: a write that drops a held
 * reference either records it (`recordDroppedReferences`) before the write or
 * saves it pending in that same write; a later write records a pending
 * reference before its write clears the pending flag; recorded references are
 * never deleted. The reads therefore run one after another in the opposite
 * order, after the caller found no holder: pending, then recorded, then the
 * retained event. A writer that clears pending between them has already
 * recorded the reference, so one of the reads sees it.
 */
async function namesReplacedReference(
  deps: ServiceDeps,
  provider: BillingProviderName,
  event: ParsedProviderEvent,
  state: VerifiedBillingState
) {
  const references = [state.providerSubscriptionId, state.providerChargeId].filter(
    (reference): reference is string => typeof reference === 'string' && reference.length > 0
  );
  const named = new Set(references);
  if (named.size > 0) {
    const pending = await deps.db.findMany<BillFnSubscription>({
      model: TABLES.subscriptions,
      where: [
        { field: 'provider', operator: 'eq', value: provider },
        { field: 'replacedReferencesPending', operator: 'eq', value: true }
      ],
      namespace: deps.namespace
    });
    if (pending.some((subscription) => pendingReplacedReferencesOf(subscription).some((reference) => named.has(reference)))) {
      return true;
    }
    const replaced = await deps.db.findMany<BillFnReplacedProviderReference>({
      model: TABLES.replacedProviderReferences,
      where: [
        { field: 'provider', operator: 'eq', value: provider },
        { field: 'providerReference', operator: 'in', value: references }
      ],
      namespace: deps.namespace
    });
    if (replaced.length > 0) {
      return true;
    }
  }
  const retained = await deps.db.findOne<BillFnUnlinkedWebhookEvent>({
    model: TABLES.unlinkedWebhookEvents,
    where: [{ field: 'id', operator: 'eq', value: buildUnlinkedWebhookEventId(provider, event.providerEventId) }],
    namespace: deps.namespace
  });
  return retained?.reason === 'provider_reference_replaced';
}

function namesAnyReference(row: BillFnUnlinkedWebhookEvent, references: string[]) {
  return [row.providerReference, row.providerSecondaryReference].some(
    (reference) => typeof reference === 'string' && references.includes(reference)
  );
}

async function findUnlinkedWebhookEventsForReferences(
  deps: ServiceDeps,
  provider: BillingProviderName,
  references: string[],
  timestamp: string
) {
  const byField = await Promise.all(
    (['providerReference', 'providerSecondaryReference'] as const).map((field) =>
      deps.db.findMany<BillFnUnlinkedWebhookEvent>({
        model: TABLES.unlinkedWebhookEvents,
        where: [
          { field: 'provider', operator: 'eq', value: provider },
          { field, operator: 'in', value: references },
          { field: 'status', operator: 'in', value: ['unlinked', 'replaying'] }
        ],
        namespace: deps.namespace
      })
    )
  );
  const rows = new Map(byField.flat().map((row) => [row.id, row]));
  return [...rows.values()].filter((row) => row.expiresAt > timestamp);
}

/**
 * Claims and applies one retained event, then finishes or releases its row.
 * `finished`: applied or skipped; `continue`: finished by another run, or
 * displaced, unresolved or window-unread and left unlinked; `stopped`: held by
 * another run or failed.
 * The caller looks for newly linked references after every step but `stopped`.
 */
async function replayUnlinkedWebhookEvent(
  deps: ServiceDeps,
  candidate: BillFnUnlinkedWebhookEvent,
  result: UnlinkedReplayResult
): Promise<'finished' | 'continue' | 'stopped'> {
  const claimId = deps.generateId('uwr');
  const claim = await claimUnlinkedWebhookEvent(deps, candidate, claimId);
  if (claim === 'finished') {
    return 'continue';
  }
  if (claim === 'held') {
    result.held = true;
    return 'stopped';
  }
  let outcome: UnlinkedReplayOutcome | null = null;
  let failure: string | null = null;
  try {
    outcome = await applyUnlinkedWebhookEvent(deps, candidate);
  } catch (error) {
    // Stop on any failure, whatever its message: a later event must not advance past this one.
    failure = errorMessage(error);
    result.failure = { error };
  }
  const finishedAt = toIsoString(deps.now());
  await deps.db.updateMany({
    model: TABLES.unlinkedWebhookEvents,
    where: [
      { field: 'id', operator: 'eq', value: candidate.id },
      { field: 'replayClaimId', operator: 'eq', value: claimId }
    ],
    data: unlinkedReplayRowUpdate(outcome, failure, finishedAt),
    namespace: deps.namespace
  });
  if (!outcome) {
    deps.metrics.track('webhook.unlinked.replay_stopped', {
      provider: candidate.provider,
      providerEventId: candidate.providerEventId,
      reason: 'error'
    });
    return 'stopped';
  }
  if (outcome.kind === 'replayed' || outcome.kind === 'skipped') {
    result[outcome.kind === 'replayed' ? 'applied' : 'skipped'] += 1;
    return 'finished';
  }
  if (outcome.kind === 'window_unread') {
    // Retained with its error; the operation fails after the pass, so its retry reads the provider again.
    result.unreadRows = [...(result.unreadRows ?? []), { row: candidate, error: outcome.error }];
  }
  // A displaced event, delivered in order, would have been stored unlinked as well, so it stays
  // unlinked (and replays if its reference is linked again) and does not hold back later events.
  deps.metrics.track('webhook.unlinked.replay_unresolved', {
    provider: candidate.provider,
    providerEventId: candidate.providerEventId,
    reason: outcome.kind
  });
  return 'continue';
}

/** Finishes a replayed or skipped row, or releases it as unlinked with its error and, if displaced, reason. */
function unlinkedReplayRowUpdate(outcome: UnlinkedReplayOutcome | null, failure: string | null, finishedAt: string) {
  const released = { replayClaimId: null, replayClaimedAt: null, updatedAt: finishedAt };
  if (outcome?.kind === 'replayed' || outcome?.kind === 'skipped') {
    return { ...released, status: outcome.kind, subscriptionId: outcome.subscriptionId, replayedAt: finishedAt, error: null };
  }
  return {
    ...released,
    status: 'unlinked',
    error: outcome?.kind === 'window_unread' ? errorMessage(outcome.error) : failure,
    // A replaced reference is recorded, so the event never bootstraps another subscription later.
    ...(outcome?.kind === 'displaced' ? { reason: 'provider_reference_replaced' } : {})
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function providerReferencesOf(subscription: BillFnSubscription) {
  return [...new Set([subscription.providerSubscriptionId, subscription.providerChargeId])].filter(
    (reference): reference is string => typeof reference === 'string' && reference.length > 0
  );
}

/** Whether a write gave the subscription a provider reference it did not have, linking events stored for it. */
function addsProviderReference(before: BillFnSubscription | null | undefined, after: BillFnSubscription) {
  const previous = before ? providerReferencesOf(before) : [];
  return providerReferencesOf(after).some((reference) => !previous.includes(reference));
}

async function applyUnlinkedWebhookEvent(
  deps: ServiceDeps,
  row: BillFnUnlinkedWebhookEvent
): Promise<UnlinkedReplayOutcome> {
  const storedEvent = deserializeParsedWebhookEvent(row.event);
  const state = storedEvent?.billingState;
  if (!storedEvent || !state) {
    return { kind: 'unresolved' };
  }
  const event = {
    ...await withTrustedCheckoutReference(deps, row.provider, storedEvent, state),
    trialCheckoutReference: storedEvent.trialCheckoutReference ?? storedEvent.checkoutReferenceId
  };
  const projection = await resolveProjectionContextForProviderState(deps, {
    provider: row.provider,
    state,
    checkoutReferenceId: event.checkoutReferenceId
  });
  if (!projection?.subscription) {
    // The row was found by a reference of the subscription, which an event replayed before it replaced.
    return { kind: 'displaced' };
  }
  // An event without a provider time is ordered by when it was stored, through the same ordered write.
  const occurredAt = event.occurredAt ?? row.createdAt;
  let applied: ProjectionResult | null;
  try {
    applied = await applyParsedWebhookEvent(deps, row.provider, {
      // When it was stored is the best known time for an event retained without its receipt time.
      ...event, occurredAt, untimed: !event.occurredAt, receivedAt: event.receivedAt ?? row.createdAt, billingState: state
    }, projection, true);
  } catch (error) {
    // An unread event inside a mutation window stays retained without holding back the events after it.
    if (isWindowReadFailure(error)) {
      return { kind: 'window_unread', error };
    }
    throw error;
  }
  return applied
    ? { kind: 'replayed', subscriptionId: applied.subscription.id }
    : { kind: 'skipped', subscriptionId: projection.subscription.id };
}

/**
 * Claims a row for this replay run. `finished` means another run completed it
 * since it was read; `held` means another run holds an unexpired claim on it,
 * or released it after a failure, so it is not finished.
 */
async function claimUnlinkedWebhookEvent(
  deps: ServiceDeps,
  row: BillFnUnlinkedWebhookEvent,
  claimId: string
): Promise<'claimed' | 'held' | 'finished'> {
  const claimTime = deps.now();
  const where: WhereClause[] = [
    { field: 'id', operator: 'eq', value: row.id },
    { field: 'status', operator: 'eq', value: row.status }
  ];
  if (row.status === 'replaying') {
    const previousClaimedAt = row.replayClaimedAt ? Date.parse(row.replayClaimedAt) : Number.NaN;
    if (
      Number.isFinite(previousClaimedAt) &&
      claimTime.getTime() - previousClaimedAt < UNLINKED_WEBHOOK_EVENT_REPLAY_LEASE_MS
    ) {
      return 'held';
    }
    where.push({ field: 'replayClaimId', operator: 'eq', value: row.replayClaimId ?? null });
  }
  const claimed = await deps.db.updateMany({
    model: TABLES.unlinkedWebhookEvents,
    where,
    data: {
      status: 'replaying',
      replayClaimId: claimId,
      replayClaimedAt: toIsoString(claimTime),
      updatedAt: toIsoString(claimTime)
    },
    namespace: deps.namespace
  });
  if (claimed === 1) {
    return 'claimed';
  }
  const current = await deps.db.findOne<BillFnUnlinkedWebhookEvent>({
    model: TABLES.unlinkedWebhookEvents,
    where: [{ field: 'id', operator: 'eq', value: row.id }],
    namespace: deps.namespace
  });
  return !current || current.status === 'replayed' || current.status === 'skipped' ? 'finished' : 'held';
}

function compareUnlinkedWebhookEvents(left: BillFnUnlinkedWebhookEvent, right: BillFnUnlinkedWebhookEvent) {
  const leftTime = left.occurredAt ? parseProviderEventTime(left.occurredAt) : null;
  const rightTime = right.occurredAt ? parseProviderEventTime(right.occurredAt) : null;
  if (leftTime !== rightTime) {
    // Events without a provider time cannot be ordered against timed ones and go last.
    if (leftTime === null) {
      return 1;
    }
    if (rightTime === null) {
      return -1;
    }
    return leftTime - rightTime;
  }
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1;
  }
  if (left.id === right.id) {
    return 0;
  }
  return left.id < right.id ? -1 : 1;
}

/**
 * Replays and fails the operation that linked the reference unless every
 * retained event for it is finished, so that operation is retried (a webhook
 * receipt stays unprocessed and the provider redelivers it, a queued webhook
 * job is retried after the replay lease expires, and checkout verification or
 * restore can be called again). An event that could not be applied is
 * released first and its error rethrown; an event another replay run still
 * holds, including a run interrupted before it released the event, raises a
 * lease conflict. An event inside a mutation window whose read failed raises
 * that window-read error once the rest of the replay is done, unless its
 * reference was replaced meanwhile or `deferWindowUnread` returns it for the
 * caller to raise later.
 */
async function replayUnlinkedWebhookEventsOrThrow(
  deps: ServiceDeps,
  subscription: BillFnSubscription,
  options: { deferWindowUnread?: boolean } = {}
) {
  const result = await replayUnlinkedWebhookEvents(deps, subscription);
  if (result.failure) {
    throw result.failure.error;
  }
  if (result.held) {
    throw reconciliationLeaseConflict('Unlinked webhook events for this provider reference are being replayed');
  }
  if (result.bounded) {
    throw unlinkedReplayBounded(result.applied + result.skipped > 0);
  }
  if (result.windowUnread && !options.deferWindowUnread) {
    throw result.windowUnread.error;
  }
  return result;
}

const unlinkedReplayBoundErrors = new WeakSet<object>();
const productiveReplayBoundErrors = new WeakSet<object>();

/**
 * An unfinished replay that reached its bound, reported as `bounded`. One that
 * finished events (`productive`) is continued by a queue worker in a fresh
 * message; otherwise, and without a queue, it is retried like a lease conflict.
 */
function unlinkedReplayBounded(productive: boolean) {
  const error = reconciliationLeaseConflict('Unlinked webhook event replay reached its bound with events left');
  unlinkedReplayBoundErrors.add(error);
  if (productive) {
    productiveReplayBoundErrors.add(error);
  }
  return error;
}

function isProductiveReplayBound(error: unknown) {
  return typeof error === 'object' && error !== null && productiveReplayBoundErrors.has(error);
}

function replayDeferredReason(error: unknown) {
  if (typeof error === 'object' && error !== null && unlinkedReplayBoundErrors.has(error)) {
    return 'bounded';
  }
  return isReconciliationLeaseConflict(error) ? 'held' : 'error';
}

/**
 * Applies state from a live provider read or a provider mutation response
 * (checkout verification, restore, sync, cancel, change, resume, refund).
 * `liveStateObservedAt` is when the provider call started: a read saves it as
 * the subscription's provider-state time, and a state an event newer than it
 * has superseded only links its references. A committed mutation is ordered by
 * `committedAt`, when the provider call returned, instead. The retained unlinked events for the
 * resulting reference set are then replayed every time, not only when this
 * call added a reference, so a retry after an interrupted replay applies them;
 * events older than the read are skipped. Returns the projection after replay.
 *
 * A read (verification, restore, sync) fails when the replay does not finish,
 * so the read is retried. After a provider mutation has committed, the replay
 * is best-effort (`onReplayDeferred` set): an unfinished replay is recorded and
 * handed to `onReplayDeferred`, its events stay retained for the next webhook,
 * sync or live read, and the mutation still returns its result, because
 * retrying it would repeat the provider mutation.
 */
async function applyLiveProviderState(
  deps: ServiceDeps,
  input: (ApplyVerificationStateInput | RetiredPriceStateInput) & { occurredAt?: undefined; liveStateObservedAt: string },
  options: { onReplayDeferred?: (subscription: BillFnSubscription) => Promise<void> } = {}
): Promise<ProjectionResult> {
  if (!input.price || (input.requiredReference && input.subscription)) {
    const binding = input.subscription!;
    if (!input.price && input.chargeUnconfirmed) {
      throw createBillFnError({ code: 'BILLFN_PROVIDER_ERROR', message: 'Provider did not confirm the current charge state' });
    }
    const applied = await applyVerificationState(deps, { ...input, keepMutationWindow: true });
    const read = { subscription: binding, requiredReference: input.requiredReference, state: input.state };
    if (applied) {
      await closeMutationWindow(deps, binding, read, applied);
    }
    const subscription = applied?.subscription ?? await getSubscriptionById(deps, binding.id);
    if (!subscription || subscription.billingAccountId !== input.billingAccount.id) {
      throw createBillFnError({ code: 'BILLFN_CONFLICT', message: 'Subscription changed during linked provider sync' });
    }
    await replayUnlinkedWebhookEventsOrThrow(deps, subscription);
    if (!applied) await closeMutationWindow(deps, binding, read, applied);
    return refreshProjectionAfterReplay(deps, applied ?? {
      subscription,
      checkoutSession: undefined,
      entitlements: await projectSubscriptionEntitlements(deps, input.billingAccount.id)
    });
  }
  const result = (options.onReplayDeferred ? await applyVerificationState(deps, input) : await applyEventState(deps, input))!;
  if (!options.onReplayDeferred) {
    await replayUnlinkedWebhookEventsOrThrow(deps, result.subscription);
    return refreshProjectionAfterReplay(deps, result);
  }
  await replayAfterCommittedMutation(deps, result, options.onReplayDeferred);
  try {
    return { ...(await refreshProjectionAfterReplay(deps, result)), providerStateRaced: result.providerStateRaced };
  } catch (error) {
    // The provider mutation and its state are committed; a failed re-read returns the written state.
    deps.metrics.track('webhook.unlinked.replay_refresh_failed', {
      provider: result.subscription.provider,
      subscriptionId: result.subscription.id,
      error: error instanceof Error ? error.message : String(error)
    });
    return result;
  }
}

/** A replay after a committed provider mutation that cannot finish now is deferred, never failing the mutation. */
async function replayAfterCommittedMutation(
  deps: ServiceDeps,
  { subscription }: ProjectionResult,
  onReplayDeferred: (subscription: BillFnSubscription) => Promise<void>
) {
  try {
    await replayUnlinkedWebhookEventsOrThrow(deps, subscription);
  } catch (error) {
    deps.metrics.track('webhook.unlinked.replay_deferred', {
      provider: subscription.provider,
      subscriptionId: subscription.id,
      reason: replayDeferredReason(error),
      error: error instanceof Error ? error.message : String(error)
    });
    try {
      await onReplayDeferred(subscription);
    } catch (deferError) {
      deps.metrics.track('webhook.unlinked.replay_defer_failed', {
        provider: subscription.provider,
        subscriptionId: subscription.id,
        error: deferError instanceof Error ? deferError.message : String(deferError)
      });
    }
  }
}

/** Another run may have replayed events for these references since the write, so the state is read again. */
async function refreshProjectionAfterReplay(deps: ServiceDeps, result: ProjectionResult): Promise<ProjectionResult> {
  const subscription = (await getSubscriptionById(deps, result.subscription.id)) ?? result.subscription;
  const entitlements = (await findEntitlementSnapshot(deps, subscription.billingAccountId)) ?? result.entitlements;
  const checkoutSession = result.checkoutSession
    ? ((await getCheckoutSession(deps, result.checkoutSession.checkoutSessionId)) ?? result.checkoutSession)
    : undefined;
  return { checkoutSession, subscription, entitlements };
}

/**
 * The event with its checkout reference kept only when it can be trusted. A reference the provider reported from
 * its own record (`checkoutReferenceSource` other than `metadata`) that equals a session's provider checkout id,
 * or any reference to a session that already holds the event's provider references, is the provider's. A
 * reference copied from metadata anyone paying the provider can set, or one naming a BillFn checkout session id,
 * links the event to that session (and its plan and billing account) only when the event pays for the session's
 * product, as the provider reported it, and any billing account its metadata names is the session's. Otherwise it
 * is dropped and the event is linked, bootstrapped or stored unlinked by its own references, as if it named no
 * session.
 */
async function withTrustedCheckoutReference<T extends ParsedProviderEvent>(
  deps: ServiceDeps,
  provider: BillingProviderName,
  event: T,
  state: VerifiedBillingState
): Promise<T> {
  const reference = event.checkoutReferenceId;
  if (!reference) {
    return event;
  }
  // An event stored before sources were recorded is the provider's when its raw record names the reference as
  // the provider's own checkout id (Dodo's checkout_session_id).
  const rawData = asRecord(event.raw.data);
  const source =
    event.checkoutReferenceSource ??
    (readString(rawData ?? event.raw, 'checkout_session_id') === reference ? 'provider' : undefined);
  const byProviderId = await findCheckoutSessionByProviderCheckoutId(deps, provider, reference);
  // Only a reference the adapter says it read from the provider's own record is trusted as the provider's; one
  // without a source (an adapter that does not say, or an event stored before sources were recorded) is checked.
  if (byProviderId && source === 'provider') {
    return event;
  }
  const session =
    byProviderId ??
    (await deps.db.findOne<BillFnCheckoutSession>({
      model: TABLES.checkoutSessions,
      where: [{ field: 'checkoutSessionId', operator: 'eq', value: reference }],
      namespace: deps.namespace
    }));
  if (!session || await checkoutReferenceMatchesSession(deps, provider, event, state, session)) {
    return event;
  }
  deps.metrics.track('webhook.checkout_reference.dropped', {
    provider,
    providerEventId: event.providerEventId
  });
  return { ...event, checkoutReferenceId: undefined, checkoutReferenceSource: undefined };
}

async function checkoutReferenceMatchesSession(
  deps: ServiceDeps,
  provider: BillingProviderName,
  event: Pick<ParsedProviderEvent, 'type' | 'priceId' | 'billingState' | 'raw'>,
  state: VerifiedBillingState,
  session: BillFnCheckoutSession
): Promise<boolean> {
  if (session.provider !== provider) {
    return false;
  }
  const holdsReference =
    (state.providerSubscriptionId !== undefined && session.providerSubscriptionId === state.providerSubscriptionId) ||
    (state.providerChargeId !== undefined && session.providerChargeId === state.providerChargeId);
  if (holdsReference) {
    return true;
  }
  const metadataBillingAccountId = readBillingAccountMetadata(event, state);
  if (metadataBillingAccountId && metadataBillingAccountId !== session.billingAccountId) {
    return false;
  }
  const sessionPrice = checkoutCatalogPrice(deps.catalog, provider, session);
  if (!sessionPrice) {
    return false;
  }
  const adapter = state.providerProductId;
  const recorded = session.providerProductId;
  const current = sessionPrice.providerProductId;
  if (!recorded) {
    return providerReportedProducts(provider, state).includes(current) || adapter === sessionPrice.priceId;
  }
  const rawProducts = providerReportedProducts(provider, { ...state, providerProductId: undefined });
  const matchesProduct = rawProducts.length > 0
    ? rawProducts.includes(recorded)
    : current === recorded && (adapter === recorded || adapter === sessionPrice.priceId);
  // The checkout records what was sold. If the notice also resolves a catalog plan, it must agree.
  const eventPrice = matchesProduct ? await resolveProviderEventPriceReference(deps, provider, event, null) : null;
  return matchesProduct && (!eventPrice || eventPrice.plan.planKey === session.planKey);
}

/** The session's own price, looked up in its plan because a price id may repeat across plans. */
function checkoutCatalogPrice(catalog: BillFnCatalog, provider: BillingProviderName, session: BillFnCheckoutSession) {
  return resolvePlan(catalog, session.planKey)?.prices.find((price) => price.priceId === session.priceId && price.provider === provider);
}

/**
 * The products a provider's own record says the event paid for: the state's product, and the product fields of
 * its raw record (its transaction's for Apple, its cart's for a Dodo one-time payment). Metadata is never read.
 */
function providerReportedProducts(provider: BillingProviderName, state: VerifiedBillingState | undefined): string[] {
  const raw = asRecord(state?.raw);
  const records = [raw, asRecord(raw?.transaction)];
  // A Dodo cart lists a payment's one-time items; a payment that also charges a subscription keeps the
  // subscription's product elsewhere, so its cart says nothing about the subscription's plan.
  const cart = dodoCartNamesProduct(provider, state) && Array.isArray(raw?.product_cart) ? raw.product_cart : [];
  return [
    state?.providerProductId,
    ...records.flatMap((record) => (record ? [readString(record, 'product_id'), readString(record, 'productId')] : [])),
    ...cart.map((item) => readString(asRecord(item) ?? {}, 'product_id'))
  ].filter((product): product is string => typeof product === 'string' && product.length > 0);
}

/**
 * Whether a record's Dodo product_cart names the product paid for: only for a Dodo payment that says it is one-time
 * (a null subscription_id, or a subscription_ids list) and charges no subscription. A cart lists a payment's one-time
 * items, so it says nothing about a subscription's plan, nor about a payment that does not say which it is.
 */
function dodoCartNamesProduct(provider: BillingProviderName, state: VerifiedBillingState | undefined): boolean {
  const raw = asRecord(state?.raw);
  const saysOneTime = raw !== null && (raw.subscription_id === null || Array.isArray(raw.subscription_ids));
  return provider === 'dodo' && saysOneTime && !chargesSubscription(state);
}

/** Whether a record charges a subscription: it names one, or (Dodo) lists subscription ids or is multi-subscription. */
function chargesSubscription(state: VerifiedBillingState | undefined): boolean {
  const raw = asRecord(state?.raw);
  return (
    Boolean(state?.providerSubscriptionId) ||
    Boolean(readString(raw ?? {}, 'subscription_id')) ||
    (Array.isArray(raw?.subscription_ids) && raw.subscription_ids.length > 0) ||
    raw?.is_multi_subscription === true
  );
}

function readCheckoutReferenceSource(value: unknown): 'provider' | 'metadata' | undefined {
  return value === 'provider' || value === 'metadata' ? value : undefined;
}

function readBillingAccountMetadata(event: Pick<ParsedProviderEvent, 'raw'>, state: VerifiedBillingState) {
  const stateRaw = asRecord(state.raw);
  const candidates = [
    asRecord(stateRaw?.metadata),
    asRecord(event.raw.metadata),
    asRecord(asRecord(event.raw.data)?.metadata)
  ];
  for (const metadata of candidates) {
    const value = metadata ? readString(metadata, BILLING_ACCOUNT_METADATA_KEY) : null;
    if (value) {
      return value;
    }
  }
  return null;
}

const trialStorage = {
  findBillingEvent,
  recordBillingEvent,
  providerReportedProducts,
  isImportPending,
  replacedReferencesOf
};

function buildUnlinkedWebhookEventId(provider: BillingProviderName, providerEventId: string) {
  return `uwe_${provider}_${Buffer.from(providerEventId).toString('base64url')}`;
}

async function resolveProviderEventPriceReference(
  deps: ServiceDeps,
  provider: BillingProviderName,
  event: {
    type: string;
    priceId?: string;
    billingState?: NonNullable<Awaited<ReturnType<NonNullable<BillFnProviderAdapter['verifyCheckout']>>>>;
  },
  subscription: BillFnSubscription | null
) {
  const normalizedType = event.type.toLowerCase();
  const schedulingOnly = normalizedType.includes('change_renewal_pref');
  if (!schedulingOnly) {
    const raw = asRecord(event.billingState?.raw);
    // A provider record may carry its product on the transaction it describes (Apple).
    const records = [raw, asRecord(raw?.transaction)];
    // A Dodo payment whose cart does not name its product, and that reports no product, names its plan nowhere: a
    // hint an older adapter stored from its cart is not used.
    const rawCart = asRecord(event.billingState?.raw)?.product_cart;
    const staleCartHint =
      provider === 'dodo' &&
      Array.isArray(rawCart) &&
      rawCart.length > 0 &&
      !dodoCartNamesProduct(provider, event.billingState) &&
      providerReportedProducts(provider, event.billingState).length === 0;
    const references = [
      event.billingState?.providerProductId,
      staleCartHint ? undefined : event.priceId,
      ...records.flatMap((record) =>
        record ? ['product_id', 'productId', 'price_id', 'priceId'].map((key) => readString(record, key)) : []
      )
    ];
    // When the provider reported what the event paid for, a price id (which can come from metadata) selects only
    // a catalog price of this provider with that id that sells a reported product; the reported products then
    // select by product id alone, so neither can stand in for the other.
    const paidProducts = providerReportedProducts(provider, event.billingState);
    const resolved =
      paidProducts.length === 0
        ? findCatalogPriceReference(deps.catalog, provider, references, subscription?.priceId)
        : (selectPaidPriceById(deps.catalog, provider, references, paidProducts, event.billingState?.providerProductId) ??
          findCatalogPriceReference(deps.catalog, provider, paidProducts, subscription?.priceId, { productsOnly: true }));
    if (resolved) {
      return resolved;
    }
  }

  if (!subscription || (!normalizedType.includes('renew') && !normalizedType.includes('plan_changed'))) {
    return null;
  }
  const changeRequests = await deps.db.findMany<BillFnSubscriptionChangeRequest>({
    model: TABLES.subscriptionChangeRequests,
    where: [
      { field: 'subscriptionId', operator: 'eq', value: subscription.id },
      { field: 'effectiveAt', operator: 'eq', value: 'next_renewal' },
      { field: 'status', operator: 'eq', value: 'applied' }
    ],
    orderBy: [{ field: 'updatedAt', direction: 'desc' }],
    namespace: deps.namespace
  });
  const latest = changeRequests[0];
  return latest ? requirePriceReference(deps.catalog, latest.targetPriceId) : null;
}

/**
 * The plan a message names. A subscription payment without a product names none. A product that the message's only
 * checkout recorded as sold names that checkout's plan after the catalog moved it, unless the row's own price sells it now.
 */
async function resolveNamedPlan(
  deps: ServiceDeps, provider: BillingProviderName, event: Parameters<typeof resolveProviderEventPriceReference>[2],
  subscription: BillFnSubscription | null, checkout?: BillFnCheckoutSession | null
): Promise<CatalogSelection | null> {
  const { billingState: state } = event;
  const products = providerReportedProducts(provider, state);
  if (products.length === 0 && event.type.startsWith('payment.') && chargesSubscription(state)) return null;
  const resolved = await resolveProviderEventPriceReference(deps, provider, event, subscription);
  if (products.length === 0 || (resolved?.price.priceId === subscription?.priceId && resolved?.plan.planKey === subscription?.planKey)) return resolved;
  const where: WhereClause[] = [
    { field: 'provider', operator: 'eq', value: provider },
    { field: 'providerSubscriptionId', operator: 'eq', value: state?.providerSubscriptionId }
  ];
  const linked = state?.providerSubscriptionId
    ? await deps.db.findMany<BillFnCheckoutSession>({ model: TABLES.checkoutSessions, where, namespace: deps.namespace }) : [];
  const sold = checkout ?? linked[0];
  const exact = sold && linked.every((other) => other.checkoutSessionId === sold.checkoutSessionId) &&
    products.every((product) => product === sold.providerProductId);
  const plan = exact && sold.planKey !== resolved?.plan.planKey && resolvePlan(deps.catalog, sold.planKey);
  // While the sold price still sells the product, the catalog did not move it and the message may mean another plan.
  const price = plan && plan.prices.find((candidate) => candidate.priceId === sold.priceId && candidate.provider === provider &&
    candidate.providerProductId !== sold.providerProductId);
  return price ? { plan, price } : resolved;
}

/**
 * The first catalog price of this provider whose id a reference names and whose product was paid for, or that the
 * adapter's own providerProductId names directly.
 */
function selectPaidPriceById(
  catalog: BillFnCatalog,
  provider: BillingProviderName,
  references: Array<string | null | undefined>,
  paidProducts: readonly string[],
  /** The adapter's providerProductId, which may name the catalog price itself rather than a product. */
  adapterPriceReference?: string
): CatalogSelection | null {
  for (const reference of references) {
    if (!reference) {
      continue;
    }
    for (const plan of catalog.plans) {
      const price = plan.prices.find(
        (candidate) =>
          candidate.priceId === reference &&
          candidate.provider === provider &&
          (paidProducts.includes(candidate.providerProductId) || candidate.priceId === adapterPriceReference)
      );
      if (price) {
        return { plan, price };
      }
    }
  }
  return null;
}

/**
 * The catalog price the references name: an exact catalog price id first, then
 * a provider product id. A product several prices share names the current
 * price if it is one of them, else the first of them when they are all in one
 * plan; across plans it names none, so the caller keeps its stored selection.
 * With `productsOnly`, only the product-id pass runs.
 */
function findCatalogPriceReference(
  catalog: BillFnCatalog,
  provider: BillingProviderName,
  references: Array<string | null | undefined>,
  currentPriceId?: string,
  options: { productsOnly?: boolean } = {}
): CatalogSelection | null {
  const prices = catalog.plans.flatMap((plan) =>
    plan.prices.filter((price) => price.provider === provider).map((price) => ({ plan, price }))
  );
  const named = references.filter((reference): reference is string => Boolean(reference));
  for (const reference of options.productsOnly ? [] : named) {
    const exact = prices.find((candidate) => candidate.price.priceId === reference);
    if (exact) {
      return exact;
    }
  }
  for (const reference of named) {
    const products = prices.filter((candidate) => candidate.price.providerProductId === reference);
    const current = products.find((candidate) => candidate.price.priceId === currentPriceId);
    if (current || new Set(products.map((candidate) => candidate.plan.planKey)).size === 1) {
      return current ?? products[0];
    }
  }
  return null;
}

function jobToQueuePayload(job: BillFnReconciliationJob): BillFnQueuedJob {
  switch (job.kind) {
    case 'webhook-event':
      return {
        type: 'webhook-event',
        jobId: job.id,
        provider: job.provider as BillingProviderName,
        providerEventId: job.providerEventId as string
      };
    case 'subscription-sync':
      return {
        type: 'subscription-sync',
        jobId: job.id,
        provider: job.provider as BillingProviderName,
        subscriptionId: job.subscriptionId as string
      };
    case 'account-scan':
      return {
        type: 'account-scan',
        jobId: job.id,
        provider: job.provider,
        billingAccountId: job.billingAccountId as string
      };
    case 'notification-history-backfill':
      return {
        type: 'notification-history-backfill',
        jobId: job.id,
        provider: job.provider as BillingProviderName,
        cursor: job.cursor
      };
    case 'webhook-replay':
      return {
        type: 'webhook-replay',
        jobId: job.id,
        provider: job.provider as BillingProviderName,
        providerEventId: job.providerEventId as string
      };
    case 'lifecycle-events':
      return { type: 'lifecycle-events', jobId: job.id };
  }
}

function buildWebhookReceiptId(provider: BillingProviderName, providerEventId: string) {
  return `whr_${provider}_${Buffer.from(providerEventId).toString('base64url')}`;
}

function serializeParsedWebhookEvent(event: {
  providerEventId: string;
  type: string;
  signatureVerified: boolean;
  occurredAt?: string;
  planKey?: string;
  priceId?: string;
  providerSubscriptionId?: string;
  providerChargeId?: string;
  checkoutReferenceId?: string;
  checkoutReferenceSource?: 'provider' | 'metadata';
  trialCheckoutReference?: string;
  billingState?: NonNullable<Awaited<ReturnType<NonNullable<BillFnProviderAdapter['verifyCheckout']>>>>;
  refund?: BillFnParsedRefundSettlement;
  raw: Record<string, unknown>;
}, receivedAt?: string) {
  return {
    providerEventId: event.providerEventId,
    type: event.type,
    signatureVerified: event.signatureVerified,
    occurredAt: event.occurredAt,
    ...(receivedAt ? { receivedAt } : {}),
    planKey: event.planKey,
    priceId: event.priceId,
    providerSubscriptionId: event.providerSubscriptionId,
    providerChargeId: event.providerChargeId,
    checkoutReferenceId: event.checkoutReferenceId,
    ...(event.checkoutReferenceSource ? { checkoutReferenceSource: event.checkoutReferenceSource } : {}),
    ...(event.trialCheckoutReference ? { trialCheckoutReference: event.trialCheckoutReference } : {}),
    billingState: event.billingState,
    ...(event.refund ? { refund: event.refund } : {}),
    raw: event.raw
  };
}

function deserializeParsedWebhookEvent(value: unknown) {
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  return {
    providerEventId: readString(record, 'providerEventId') ?? 'unknown',
    type: readString(record, 'type') ?? 'unknown',
    signatureVerified: record.signatureVerified === true,
    occurredAt: readString(record, 'occurredAt') ?? undefined,
    receivedAt: readString(record, 'receivedAt') ?? undefined,
    planKey: readString(record, 'planKey') ?? undefined,
    priceId: readString(record, 'priceId') ?? undefined,
    providerSubscriptionId: readString(record, 'providerSubscriptionId') ?? undefined,
    providerChargeId: readString(record, 'providerChargeId') ?? undefined,
    checkoutReferenceId: readString(record, 'checkoutReferenceId') ?? undefined,
    checkoutReferenceSource: readCheckoutReferenceSource(record.checkoutReferenceSource),
    trialCheckoutReference: readString(record, 'trialCheckoutReference') ?? undefined,
    billingState: asRecord(record.billingState) as unknown as NonNullable<
      Awaited<ReturnType<NonNullable<BillFnProviderAdapter['verifyCheckout']>>>
    > | undefined,
    refund: readRefundSettlement(record.refund),
    raw: asRecord(record.raw) ?? {}
  };
}

function readRefundSettlement(value: unknown): BillFnParsedRefundSettlement | undefined {
  const record = asRecord(value);
  const outcome = record?.outcome;
  if (!record || (outcome !== 'succeeded' && outcome !== 'failed')) {
    return undefined;
  }
  const providerRefundId = readString(record, 'providerRefundId');
  const occurredAt = readString(record, 'occurredAt');
  const billfnRefundId = readString(record, 'billfnRefundId');
  const billfnBillingAccountId = readString(record, 'billfnBillingAccountId');
  const { amount, partial } = record;
  return {
    outcome,
    ...(providerRefundId ? { providerRefundId } : {}),
    ...(typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0 ? { amount } : {}),
    ...(typeof partial === 'boolean' ? { partial } : {}),
    ...(occurredAt ? { occurredAt } : {}),
    ...(record.scope === 'transaction' ? { scope: 'transaction' as const } : {}),
    ...(billfnRefundId ? { billfnRefundId } : {}),
    ...(billfnBillingAccountId ? { billfnBillingAccountId } : {})
  };
}

function readString(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readProviderStateOccurredAt(subscription: BillFnSubscription | null | undefined) {
  const metadata = asRecord(subscription?.metadata);
  return metadata ? readString(metadata, PROVIDER_EVENT_OCCURRED_AT_METADATA_KEY) : null;
}

/** Orders a message against the time of one fact: above zero when it is newer or either has no usable time. */
function compareFactTime(subscription: BillFnSubscription, key: string, at: string | undefined) {
  const stored = parseProviderEventTime(readString(subscription.metadata ?? {}, key) ?? readProviderStateOccurredAt(subscription) ?? '');
  const incoming = at ? parseProviderEventTime(at) : null;
  return stored === null || incoming === null ? 1 : incoming - stored;
}

/**
 * The fact times of a write. A named fact takes the message's time, or none for a read or mutation, whose time the state
 * takes; any other keeps its time, stored once the state time moves away from it.
 */
function factTimes(subscription: BillFnSubscription | null, at: string | undefined, stateAt: string | null, named: { plan: boolean; charge: boolean }) {
  const previous = readProviderStateOccurredAt(subscription);
  const kept = (key: string) => readString(subscription?.metadata ?? {}, key) ?? (stateAt && previous !== stateAt ? previous ?? undefined : undefined);
  return {
    [PLAN_OCCURRED_AT_METADATA_KEY]: named.plan ? at : kept(PLAN_OCCURRED_AT_METADATA_KEY),
    [CHARGE_OCCURRED_AT_METADATA_KEY]: named.charge ? at : kept(CHARGE_OCCURRED_AT_METADATA_KEY)
  };
}

/** The later of two provider-state times; an unparsable current time is replaced. */
function laterProviderEventTime(current: string | null, candidate: string) {
  const currentTime = current ? parseProviderEventTime(current) : null;
  const candidateTime = parseProviderEventTime(candidate);
  if (currentTime === null || candidateTime === null) {
    return currentTime === null ? candidate : (current as string);
  }
  return candidateTime > currentTime ? candidate : (current as string);
}

function isProviderEventOlderThanSubscription(subscription: BillFnSubscription, occurredAt: string) {
  const lastOccurredAt = readProviderStateOccurredAt(subscription);
  if (!lastOccurredAt) {
    return false;
  }
  const incomingTime = parseProviderEventTime(occurredAt);
  const currentTime = parseProviderEventTime(lastOccurredAt);
  return incomingTime !== null && currentTime !== null && incomingTime < currentTime;
}

/**
 * Orders an event against the subscription's provider state. A newer event is
 * applied and an older one skipped; one at the same time is applied. An event
 * inside the open window of the committed provider mutation that set that
 * state (after the provider call started, up to and including when it
 * returned) cannot be ordered against the mutation and is never applied over
 * it: the subscription is reconciled with a provider read instead.
 */
function orderProviderEvent(subscription: BillFnSubscription, occurredAt: string): 'apply' | 'skip' | 'reconcile' {
  const startedAt = readMutationStartedAt(subscription);
  const stateAt = readProviderStateOccurredAt(subscription);
  const startTime = startedAt ? parseProviderEventTime(startedAt) : null;
  const stateTime = stateAt ? parseProviderEventTime(stateAt) : null;
  const incomingTime = parseProviderEventTime(occurredAt);
  if (startTime !== null && stateTime !== null && incomingTime !== null && incomingTime > startTime && incomingTime <= stateTime) {
    return 'reconcile';
  }
  return isProviderEventOlderThanSubscription(subscription, occurredAt) ? 'skip' : 'apply';
}

function readMutationStartedAt(subscription: BillFnSubscription) {
  const metadata = asRecord(subscription.metadata);
  return metadata ? readString(metadata, PROVIDER_MUTATION_STARTED_AT_METADATA_KEY) : null;
}

const windowReadFailures = new WeakSet<object>();

/** No provider read succeeded for an event inside a committed mutation's window and no sync could be queued. */
function windowReadFailed(cause: unknown) {
  const error = createBillFnError({
    code: 'BILLFN_PROVIDER_ERROR',
    message: `Provider read for an event inside a committed mutation window failed: ${
      cause instanceof Error ? cause.message : String(cause)
    }`
  });
  windowReadFailures.add(error);
  return error;
}

function isWindowReadFailure(error: unknown) {
  return typeof error === 'object' && error !== null && windowReadFailures.has(error);
}

function withoutMutationWindow(metadata: Record<string, unknown> | undefined) {
  if (!metadata || !(PROVIDER_MUTATION_STARTED_AT_METADATA_KEY in metadata)) {
    return metadata;
  }
  const { [PROVIDER_MUTATION_STARTED_AT_METADATA_KEY]: _closed, ...rest } = metadata;
  return rest;
}

/**
 * Handles an event inside a committed mutation's window: links its missing
 * references and reconciles the subscription with an inline provider read
 * (`reconcileProviderState`). When the provider cannot be read, the committed
 * mutation's state stands. The event is never applied over the mutation.
 */
async function reconcileMutationWindowEvent(
  deps: ServiceDeps,
  subscription: BillFnSubscription,
  input: ApplyVerificationStateInput | RetiredPriceStateInput
) {
  // The notice may date a revocation the row already has; that needs no provider read, which can fail.
  await completeTermRevocation(deps, subscription, input);
  // A signed notice can link its charge for retained replay; an Apple charge stays unpinned until StoreKit confirms it.
  const linked = input.price
    ? (subscription.provider === 'apple' && input.requiredReference === 'providerChargeId'
      ? subscription
      : await linkSkippedEventReferences(deps, subscription, input.state))
    : await linkRetiredPriceCharge(deps, subscription, input.state);
  const provider = deps.providers[linked.provider];
  const readable = Boolean(deps.reconcileProviderState) && (input.price
    ? typeof provider?.fetchSubscription === 'function'
    : provider?.capabilities.syncLinkedSubscription === true && typeof provider.fetchLinkedSubscription === 'function');
  deps.metrics.track(readable ? 'subscription.mutation.window_event' : 'subscription.mutation.window_event_unreconciled', {
    provider: linked.provider,
    subscriptionId: linked.id
  });
  if (readable) {
    await deps.reconcileProviderState?.(linked, {
      providerEventId: input.providerEventId,
      requiredReference: input.requiredReference,
      selection: input.price ? { plan: input.plan, price: input.price } : undefined,
      eventChargeId: input.state.providerChargeId,
      occurredAt: input.occurredAt,
      accessRevokedAt: input.accessRevokedAt,
      ...(input.receivedAt && !input.partialRevocation ? { received: { at: input.receivedAt, status: input.state.subscriptionStatus } } : {}),
      // Only an event inside the window counts as covered by it; one signed after the mutation committed does not.
      ...(readMutationStartedAt(subscription) && input.occurredAt && orderProviderEvent(subscription, input.occurredAt) === 'reconcile'
        ? { windowStartedAt: readMutationStartedAt(subscription)! }
        : {}),
      ...(reducesAccess(input.state)
        ? { revocation: true, chargeBinding: linked.providerChargeId ?? null, ...(input.partialRevocation ? { partialRevocation: true } : {}) }
        : {})
    });
  } else if (!input.price) {
    throw windowReadFailed('Provider cannot read a retired price binding');
  }
}

/**
 * Closes the committed mutation window a reconcile read covered, once its
 * effects are recorded; a newer mutation's window is left open.
 */
async function closeMutationWindow(
  deps: ServiceDeps,
  window: BillFnSubscription,
  read: { subscription: BillFnSubscription; requiredReference?: ProviderStateReference; state?: { providerChargeId?: string } },
  applied: ProjectionResult | null
) {
  const startedAt = readMutationStartedAt(window);
  if (!startedAt) return;
  const { subscription: binding, requiredReference } = read;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const current = await getSubscriptionById(deps, window.id);
    const metadata = asRecord(current?.metadata);
    if (!current || !metadata || readMutationStartedAt(current) !== startedAt) {
      return;
    }
    if (!applied || (requiredReference && (
      current.provider !== binding.provider || current.billingAccountId !== binding.billingAccountId ||
      current.providerSubscriptionId !== binding.providerSubscriptionId ||
      (requiredReference === 'providerChargeId' && current.providerChargeId !== binding.providerChargeId &&
        // The write may have just stored the charge the read confirmed on a row that had none.
        !(!binding.providerChargeId && current.providerChargeId === read.state?.providerChargeId))
    ))) {
      throw windowReadFailed('Provider read did not settle the current mutation window');
    }
    const closed = {
      ...current,
      metadata: withoutMutationWindow(metadata),
      updatedAt: nextSubscriptionUpdatedAt(deps.now(), current.updatedAt)
    };
    if (await writeOrderedSubscription(deps, current, closed)) {
      return;
    }
  }
  throw createBillFnError({
    code: 'BILLFN_CONFLICT',
    message: 'Unable to close the mutation window after multiple retries'
  });
}

function nextSubscriptionUpdatedAt(now: Date, previous?: string) {
  const currentTime = now.getTime();
  const previousTime = previous ? Date.parse(previous) : Number.NaN;
  return toIsoString(new Date(Number.isFinite(previousTime) && currentTime <= previousTime ? previousTime + 1 : currentTime));
}

function parseProviderEventTime(value: string): number | null {
  if (/^\d+$/.test(value)) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
    }
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function assertFiniteAmount(value: number, fieldName: string) {
  if (!Number.isFinite(value)) {
    throw createBillFnError({
      code: 'BILLFN_VALIDATION_ERROR',
      message: `${fieldName} must be a finite number`
    });
  }
}

function isDuplicateRecordError(error: unknown) {
  const seen = new Set<unknown>();
  let current = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    if (current instanceof DuplicateKeyError) {
      return true;
    }
    seen.add(current);
    const record = current as Record<string, unknown>;
    const code = record.code;
    const errno = record.errno;
    if (
      ((typeof code === 'string' || typeof code === 'number') && DUPLICATE_RECORD_ERROR_CODES.has(String(code))) ||
      errno === 1062
    ) {
      return true;
    }
    const message = typeof record.message === 'string' ? record.message.toLowerCase() : '';
    if (
      message.includes('unique constraint failed') ||
      message.includes('duplicate key value violates unique constraint') ||
      message.includes('duplicate entry') ||
      message.includes('e11000 duplicate key')
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

function isBillFnNotFoundError(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as { code?: string }).code === 'BILLFN_NOT_FOUND'
  );
}

function mergeJson(
  existing: Record<string, unknown> | undefined,
  incoming: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!existing && !incoming) {
    return undefined;
  }
  return {
    ...(existing ?? {}),
    ...(incoming ?? {})
  };
}
