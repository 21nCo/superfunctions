import type { DatafnRequestAction } from '@datafn/core';
import type { ObservationEvent } from '@superfunctions/observability';

export type DataFnEventType =
  | 'datafn.authorization.denied'
  | 'datafn.payload.rejected'
  | 'datafn.rate_limited'
  | 'datafn.rate_limit_near'
  | 'datafn.request.failed'
  | 'datafn.retention.pruned'
  | 'datafn.retention.prune_failed'
  | 'datafn.namespace.erased';

export type DataFnAction = DatafnRequestAction;

export interface DataFnRequestEventMetadata extends Record<string, unknown> {
  action?: DataFnAction;
  path?: string;
  method?: string;
}

export interface DataFnAuthorizationDeniedMetadata extends DataFnRequestEventMetadata {
  reason: 'internal-resource' | 'plugin-authorize' | 'authorize-callback';
}

export interface DataFnPayloadRejectedMetadata extends DataFnRequestEventMetadata {
  reason: 'payload-too-large' | 'invalid-json';
  code: string;
}

export interface DataFnRateLimitedMetadata extends DataFnRequestEventMetadata {
  reason: 'rate-limit';
}

/** Holds no client key, path or address. */
export interface DataFnRateLimitNearMetadata extends Record<string, unknown> {
  action: DataFnAction;
  limit: number;
  /** Requests counted in the window, with this one. */
  count: number;
  windowMs: number;
}

export interface DataFnRequestFailedMetadata extends DataFnRequestEventMetadata {
  error: string;
}

export interface DataFnRetentionPrunedMetadata extends Record<string, unknown> {
  mode: 'startup' | 'periodic';
  target: 'changes' | 'idempotency';
  deleted: number;
}

export interface DataFnRetentionPruneFailedMetadata extends Record<string, unknown> {
  mode: 'startup' | 'periodic';
  error: string;
}

export interface DataFnNamespaceErasedMetadata extends Record<string, unknown> {
  namespace: string;
  /** Rows removed per model or internal table. */
  deleted: Record<string, number>;
  total: number;
  /** Id-only delete changes recorded for the namespace's clients. */
  tombstones: number;
  /** Permission-directory tasks left for their drainer. */
  pendingDirectoryTasks: number;
  /** Erase plan parts whose rows are still there: non-zero means the erase is incomplete. */
  pendingPlanParts: number;
}

export type DataFnAuthorizationDeniedEvent = ObservationEvent<
  'datafn',
  'datafn.authorization.denied',
  DataFnAuthorizationDeniedMetadata
>;

export type DataFnPayloadRejectedEvent = ObservationEvent<
  'datafn',
  'datafn.payload.rejected',
  DataFnPayloadRejectedMetadata
>;

export type DataFnRateLimitedEvent = ObservationEvent<
  'datafn',
  'datafn.rate_limited',
  DataFnRateLimitedMetadata
>;

export type DataFnRateLimitNearEvent = ObservationEvent<
  'datafn',
  'datafn.rate_limit_near',
  DataFnRateLimitNearMetadata
>;

export type DataFnRequestFailedEvent = ObservationEvent<
  'datafn',
  'datafn.request.failed',
  DataFnRequestFailedMetadata
>;

export type DataFnRetentionPrunedEvent = ObservationEvent<
  'datafn',
  'datafn.retention.pruned',
  DataFnRetentionPrunedMetadata
>;

export type DataFnRetentionPruneFailedEvent = ObservationEvent<
  'datafn',
  'datafn.retention.prune_failed',
  DataFnRetentionPruneFailedMetadata
>;

export type DataFnNamespaceErasedEvent = ObservationEvent<
  'datafn',
  'datafn.namespace.erased',
  DataFnNamespaceErasedMetadata
>;

export interface DataFnEventMap {
  'datafn.authorization.denied': DataFnAuthorizationDeniedEvent;
  'datafn.payload.rejected': DataFnPayloadRejectedEvent;
  'datafn.rate_limited': DataFnRateLimitedEvent;
  'datafn.rate_limit_near': DataFnRateLimitNearEvent;
  'datafn.request.failed': DataFnRequestFailedEvent;
  'datafn.retention.pruned': DataFnRetentionPrunedEvent;
  'datafn.retention.prune_failed': DataFnRetentionPruneFailedEvent;
  'datafn.namespace.erased': DataFnNamespaceErasedEvent;
}

export type DataFnEvent = DataFnEventMap[DataFnEventType];
