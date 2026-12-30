/**
 * Core type definitions for LogFn
 */

import type { HttpSinkDropReason } from "./sinks/http.js";

// ============================================================================
// Log Levels
// ============================================================================

/**
 * Log severity levels
 */
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

/**
 * Numeric representation of log levels for comparison
 */
export const LOG_LEVEL_VALUES: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};

// ============================================================================
// Log Event Schema
// ============================================================================

/**
 * Structured log event matching v0 spec
 */
export interface LogEvent {
  /** RFC3339 timestamp with milliseconds */
  ts: string;

  /** Log severity level */
  level: LogLevel;

  /** Human-readable message */
  msg: string;

  /** Logger/component name */
  name: string;

  /** Arbitrary context (JSON-serializable after validation) */
  ctx?: Record<string, unknown>;

  /**
   * Facts the program checked itself: filled from trustedContext only, never from ctx. The redaction
   * replacement text when the app lists `trusted` as a sensitive key.
   */
  trusted?: Record<string, unknown> | string;

  /** Tags for categorization (<= 20 entries) */
  tags?: string[];

  /** W3C TraceContext trace ID */
  traceId?: string;

  /** W3C TraceContext span ID */
  spanId?: string;

  /** Request correlation ID */
  requestId?: string;

  /** User identifier (may be redacted) */
  userId?: string;

  /** Tenant identifier (may be redacted) */
  tenantId?: string;

  /** Schema version */
  version: string;
}

// ============================================================================
// Pipeline & Sinks
// ============================================================================

/**
 * Pipeline stage processes and optionally modifies events
 * Returns null to drop the event (sampling)
 */
export type PipelineStage = (event: LogEvent) => LogEvent | null;

/**
 * Sink receives batches of log events and sends them to a destination.
 * Loggers pass JSON-safe events that are not size-bounded, so that a sink
 * which redacts (sinkHttp) does so before any truncation; a sink that needs
 * the MAX_EVENT_SIZE bound applies validateAndSerialize itself, after its own
 * redaction. Both built-in sinks do.
 */
export interface Sink {
  /** Process a batch of log events */
  (batch: LogEvent[]): Promise<void> | void;

  /** Optional: flush any buffered events */
  flush?(): Promise<void>;
}

// ============================================================================
// Logger Configuration
// ============================================================================

/** Correlation ids, written as top-level fields of every event */
export type LogCorrelation = Pick<LogEvent, "traceId" | "spanId" | "requestId" | "userId" | "tenantId">;

/**
 * Logger configuration options
 */
export interface LoggerOptions {
  /** Logger/component name (required) */
  name: string;

  /** Minimum log level to emit (default: 'info' in prod, 'debug' in dev) */
  level?: LogLevel;

  /** Pipeline stages to apply in order (default: empty) */
  pipeline?: PipelineStage[];

  /**
   * Sinks to send events to (default: a local console sink). Remote sinks
   * such as sinkHttp are never added implicitly.
   */
  sinks?: Sink[];

  /** Custom timestamp function for testing (default: () => new Date()) */
  now?: () => Date;

  /** Base context to include in all events */
  baseContext?: Record<string, unknown>;

  /**
   * Facts the program has checked itself, for the `trusted` field of all
   * events. Read once, at construction, into a JSON-safe copy of at most
   * MAX_TRUSTED_SIZE bytes. Never merged with ctx.
   */
  trustedContext?: Record<string, unknown>;

  /** Base tags to include in all events */
  baseTags?: string[];

  /** Correlation ids to include in all events; copied, and inherited by children */
  correlation?: LogCorrelation;

  /** Receives pipeline and sink failures (default: console.error) */
  onError?: ErrorHandler;
}

/**
 * Options for creating child loggers
 */
export interface ChildLoggerOptions {
  /** Override logger name */
  name?: string;

  /** Override log level */
  level?: LogLevel;

  /** Additional context to merge */
  ctx?: Record<string, unknown>;

  /** Additional checked facts; for the same key they win over the inherited ones */
  trustedContext?: Record<string, unknown>;

  /** Additional tags to merge */
  tags?: string[];

  /** Correlation ids to merge over the parent's; undefined clears an inherited one */
  correlation?: { [Field in keyof LogCorrelation]?: LogCorrelation[Field] | undefined };
}

/** Why a sink lost an event: a reason of sinkHttp, or `sink_failed` when the sink call threw or rejected */
export type SinkDropReason = HttpSinkDropReason | "sink_failed";

/** What one sink of a logger lost */
export interface LoggerSinkStats {
  /** Function name of the sink, as in the onError context */
  sink: string;
  /** Async calls that have not settled; it keeps rising when a sink never settles */
  pending: number;
  /** flush() calls of the sink that threw or rejected */
  failedFlushes: number;
  /** Events lost, by reason; every reason is always present */
  dropped: Record<SinkDropReason, number>;
}

/** Loss counters of a logger, its parent and its children together */
export interface LoggerStats {
  /** Events lost before any sink: a pipeline stage or the logger failed. Sampled events are not counted. */
  dropped: number;
  /** One entry per distinct sink, in the order of the `sinks` option, then the sinks addSink() attached; entries that are not functions share `invalidSink` */
  sinks: LoggerSinkStats[];
}

// ============================================================================
// Validation Constants
// ============================================================================

/**
 * Maximum event size in UTF-8 bytes after serialization
 */
export const MAX_EVENT_SIZE = 64 * 1024; // 64KB

/**
 * Maximum size of trustedContext in UTF-8 bytes of JSON
 */
export const MAX_TRUSTED_SIZE = 8 * 1024; // 8KB

/**
 * Maximum number of tags per event
 */
export const MAX_TAGS = 20;

/**
 * Default schema version
 */
export const DEFAULT_VERSION = "0";

// ============================================================================
// Utility Types
// ============================================================================

/**
 * Internal error handler for pipeline/sink failures
 */
export type ErrorHandler = (
  error: Error,
  context: { stage?: string; sink?: string }
) => void;

/**
 * Serialization result
 */
export interface SerializationResult {
  event: LogEvent;
  truncated: boolean;
}
