export type {
  DatafnFieldSchema,
  DatafnHookContext,
  DatafnLogger,
  DatafnDefaultPermissionsFieldMode,
  DatafnDefaultPermissionsPolicy,
  DatafnPermissionsPolicy,
  DatafnRelationDeletePolicies,
  DatafnRelationDeletePolicy,
  DatafnRelationIntegrityMode,
  DatafnPlugin,
  DatafnRelationSchema,
  DatafnResourceSchema,
  DatafnSchema,
} from "@datafn/core/types";
export type { CapabilityEntry } from "@datafn/core/capabilities";
export type { DatafnEnvelope, DatafnError, DatafnErrorCode } from "@datafn/core/errors";
export type { NormalizedRelation } from "@datafn/core/relations";
export type { SortTerm } from "@datafn/core/sort";
import type { ObservabilityConfigInput, ObservabilityInput } from "@superfunctions/observability";
import type { DataFnEvent } from "./events.js";

export interface HookError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type BeforeHookResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HookError };

export interface RetentionConfig {
  /** Number of days to retain change log entries. Default: unlimited. */
  changeLogDays?: number;
  /** Number of days to retain idempotency records. Default: unlimited. */
  idempotencyDays?: number;
  /** Whether to run pruning on server startup. Default: false. */
  pruneOnStartup?: boolean;
  /** Interval in milliseconds for periodic pruning. Minimum: 60000. Default: disabled. */
  pruneIntervalMs?: number;
}

export interface RateLimitConfig<TContext = any> {
  /** Enable rate limiting. Default: false. */
  enabled: boolean;
  /** Store guarantee for rate limiting. Default: "strict" when stores.atomicKv exists, otherwise "local". */
  mode?: "strict" | "best-effort" | "local";
  /** Max requests per window per client. Default: 100. */
  maxRequests?: number;
  /** Window duration in seconds. Default: 60. */
  windowSeconds?: number;
  /** Per-endpoint overrides */
  endpoints?: Partial<Record<
    'query' | 'mutation' | 'transact' | 'push' | 'pull' | 'clone' | 'reconcile' | 'seed' | 'search',
    { maxRequests: number; windowSeconds: number }
  >>;
  /**
   * Names the client a request counts for. Default: the namespace from
   * `namespaceProvider`. Without either, all clients share one count.
   */
  keyExtractor?: (ctx: TContext) => string | Promise<string>;
  /**
   * Send `datafn.rate_limit_near` when a client's count reaches `ratio` of its
   * limit, rounded up. On at 0.8 by default; `false` turns it off.
   */
  nearLimit?: false | { ratio?: number };
}

export type ObservabilityConfig = ObservabilityInput<DataFnEvent> | (ObservabilityConfigInput<DataFnEvent> & {
  /** Emit execution timing events. Default: false. */
  timing?: boolean;
  /** Custom timing event handler. Default: console.debug. */
  onTiming?: (event: import("./middleware/timing.js").ExecutionTimingEvent) => void;
});
