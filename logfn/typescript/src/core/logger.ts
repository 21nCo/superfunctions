/**
 * Core Logger implementation
 */

import type {
  LogCorrelation,
  LogEvent,
  LogLevel,
  LoggerOptions,
  ChildLoggerOptions,
  ErrorHandler,
  LoggerSinkStats,
  LoggerStats,
  PipelineStage,
  Sink,
  SinkDropReason,
} from "../types.js";
import { isPageFlush, withPageFlush } from "../page-flush.js";
import { LOG_LEVEL_VALUES, DEFAULT_VERSION } from "../types.js";
import { mergeContext, sanitizeEvent, sanitizeValue, trustedFacts, trustedField, type TrustedFacts } from "../validation.js";
import { sinkConsole } from "../sinks/console.js";
import { ignoreRejection, isErrorValue, isRecord, setOwn, tagText, toError } from "../pipeline/redact.js";

// The error handlers whose work is running: those on the stack, plus, while
// an async sink failure is reported, those that were running when that sink
// was called. Replaced, never mutated, so a snapshot keeps its provenance.
let activeHandlers: ReadonlySet<ErrorHandler> = new Set();

const defaultErrorHandler: ErrorHandler = (error, context) => {
  console.error("[logfn internal error]", context, error);
};

// Sinks and stages are caller objects: reading their name may run a getter
// that throws, which must not replace the error being reported.
function callableName(fn: unknown): string {
  try {
    const name = (fn as { name?: unknown }).name;
    return typeof name === "string" && name ? name : "unknown";
  } catch {
    return "unknown";
  }
}

// A call, base or child context that is not a record is kept under a key, never spread.
function normalizeContext(ctx: unknown): Record<string, unknown> | undefined {
  if (ctx === undefined || ctx === null) return undefined;
  if (isErrorValue(ctx)) return { error: ctx };
  return isRecord(ctx) ? ctx : { value: ctx };
}

// Tags that are not an array are ignored, never split into characters.
const normalizeTags = (tags: unknown): string[] => (Array.isArray(tags) ? [...(tags as string[])] : []);

const CORRELATION_FIELDS = ["traceId", "spanId", "requestId", "userId", "tenantId"] as const;

// A copy of the correlation fields only, later layers winning, so no other
// key of a caller's object can reach the top level of an event. A field set to
// null or undefined clears the inherited value. Ids are text: any other value
// is written the way a tag is, so a sink never gets a number for a string.
function mergeCorrelation(...layers: Array<ChildLoggerOptions["correlation"]>): LogCorrelation {
  const merged: LogCorrelation = {};
  for (const layer of layers) {
    if (layer === null || typeof layer !== "object" || layer === Object.prototype) continue;
    for (const field of CORRELATION_FIELDS) {
      try {
        if (!Object.hasOwn(layer, field)) continue;
        const value = layer[field];
        if (value === undefined || value === null) delete merged[field];
        else merged[field] = tagText(value);
      } catch {
        // An unreadable field leaves the inherited value in place.
      }
    }
  }
  return merged;
}

// A sanitized event is a tree of plain objects, arrays and primitives, at most
// MAX_REDACTION_DEPTH deep. Not a JSON round trip, which turns -0 into 0.
function copyPlain<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyPlain) as T;
  if (typeof value !== "object" || value === null) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) setOwn(copy, key, copyPlain(item));
  return copy as T;
}

// Untyped callers can configure a sink that is not a function. Every call to it
// fails; all such entries share one set of counts, under this name.
const invalidSink: Sink = () => {};
const countable = (sink: Sink): Sink => (typeof sink === "function" ? sink : invalidSink);

/** Shared call sequence and per-sink counts, with no references to events. */
interface Losses {
  dropped: number;
  calls: number;
  sinks: WeakMap<Sink, { lastCall: number; pending: number; failed: number; failedFlushes: number }>;
}

interface ResolvedOptions {
  name: string;
  level: LogLevel;
  pipeline: PipelineStage[];
  sinks: Sink[];
  now: () => Date;
  baseContext?: Record<string, unknown>;
  baseTags?: string[];
  correlation: LogCorrelation;
  onError: ErrorHandler;
}

/**
 * Logger class for structured logging. Logging calls and flush() never throw:
 * pipeline and sink failures are reported to onError.
 */
export class Logger {
  private readonly options: ResolvedOptions;
  // Unsettled async sink calls, shared with child loggers so flush() on any
  // of them waits for every call made through the shared sinks.
  private pending = new Set<Promise<void>>();
  // Shared with child loggers too, so stats() on any of them covers all.
  private losses: Losses = { dropped: 0, calls: 0, sinks: new WeakMap() };
  // One entry per addSink() call, so one sink may be there more than once. Shared with child loggers.
  private attached = new Map<object, Sink>();
  // Kept uncut for child loggers, which apply the size limit to their own merged facts; never put into an event.
  private facts: TrustedFacts;
  private trusted?: Record<string, unknown>;

  constructor(options: LoggerOptions) {
    // An own-key check: `in` would accept inherited names such as "toString".
    if (
      options.level !== undefined &&
      !Object.prototype.hasOwnProperty.call(LOG_LEVEL_VALUES, options.level)
    ) {
      throw new Error(`Unknown log level: ${String(options.level)}`);
    }
    if (options.sinks && options.sinks.length === 0) {
      throw new Error("At least one sink is required");
    }

    this.options = {
      name: options.name,
      level: options.level ?? this.defaultLevel(),
      pipeline: options.pipeline ?? [],
      // The default is local console output only; no remote sink is implied.
      sinks: options.sinks ?? [sinkConsole()],
      now: options.now ?? (() => new Date()),
      baseContext: normalizeContext(options.baseContext),
      baseTags: normalizeTags(options.baseTags),
      correlation: mergeCorrelation(options.correlation),
      onError: options.onError ?? defaultErrorHandler,
    };
    this.facts = trustedFacts({}, normalizeContext(options.trustedContext));
    this.trusted = trustedField(this.facts);
  }

  /**
   * Attach a sink to this logger's whole family: its parents and its existing
   * and later children. A sink attached more than once, or also configured in
   * `sinks`, receives each event once, until every attachment is detached.
   * The returned detach may be called more than once and affects later events
   * only: flush() still waits for calls already made. A flush already in
   * progress can still flush the sink. Later flushes include it only if it
   * is still configured or attached. Flush a buffering sink before detaching it.
   */
  addSink(sink: Sink): () => void {
    if (typeof sink !== "function") throw new TypeError("A sink must be a function");
    const key = {};
    let attached: Map<object, Sink> | undefined = this.attached;
    attached.set(key, sink);
    return () => {
      attached?.delete(key);
      attached = undefined;
    };
  }

  // The configured list iterates once, then the attachments present at the start.
  // For ordinary arrays, an attachment failure can also append a live fallback.
  private deliverToSinks(deliver: (sink: Sink) => boolean): void {
    const configured = this.options.sinks;
    const attached = new Set(this.attached.values());
    if (attached.size === 0) {
      for (const sink of configured) deliver(sink);
      return;
    }

    const iterator = configured[Symbol.iterator];
    const configuredOccurrences = iterator === Array.prototype.values ? new Map<Sink, number>() : undefined;
    const delivered = new Set<Sink>();
    for (const sink of { [Symbol.iterator]: () => Reflect.apply(iterator, configured, []) }) {
      if (attached.has(sink)) {
        if (delivered.has(sink)) continue;
        delivered.add(sink);
      } else if (configuredOccurrences) {
        configuredOccurrences.set(sink, (configuredOccurrences.get(sink) ?? 0) + 1);
      }
      deliver(sink);
    }
    let attachedFailed = false;
    for (const sink of attached) {
      if (!delivered.has(sink) && !deliver(sink)) attachedFailed = true;
    }

    if (!attachedFailed || !configuredOccurrences) return;
    // An attachment failure can replace entries as well as append them.
    // Skip prior occurrences and deliver any newly configured ones.
    for (let index = 0; index < configured.length; index++) {
      const sink = configured[index];
      if (attached.has(sink)) continue;
      const remaining = configuredOccurrences.get(sink) ?? 0;
      if (remaining > 0) configuredOccurrences.set(sink, remaining - 1);
      else deliver(sink);
    }
  }

  /**
   * Get default log level based on environment
   */
  private defaultLevel(): LogLevel {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process?.env;
    return env?.NODE_ENV === "production" ? "info" : "debug";
  }

  private report(
    error: unknown,
    context: { stage?: string; sink?: string },
    provenance: ReadonlySet<ErrorHandler> = activeHandlers
  ): void {
    // An onError that logs through a failing sink fails again, at once or
    // when the async sink call rejects. That nested failure goes to the
    // default console reporter, never back into the handler that caused it,
    // so one error cannot start a recursion.
    const handler = provenance.has(this.options.onError)
      ? defaultErrorHandler
      : this.options.onError;
    const previous = activeHandlers;
    activeHandlers = new Set(provenance).add(handler);
    try {
      ignoreRejection(handler(toError(error), context));
    } catch {
      // A failing error handler must not reach the caller either.
    } finally {
      activeHandlers = previous;
    }
  }

  /**
   * Check if a log level should be emitted
   */
  private shouldLog(level: LogLevel): boolean {
    return LOG_LEVEL_VALUES[level] >= LOG_LEVEL_VALUES[this.options.level];
  }

  /**
   * Core logging method
   */
  private log(level: LogLevel, msg: string, ctx?: unknown, tags?: string[]): void {
    try {
      this.emit(level, msg, ctx, tags);
    } catch (error) {
      this.losses.dropped += 1;
      this.report(error, {});
    }
  }

  private emit(level: LogLevel, msg: string, ctx?: unknown, tags?: string[]): void {
    if (!this.shouldLog(level)) {
      return;
    }

    // Create base event
    let event: LogEvent = {
      ts: this.options.now().toISOString(),
      level,
      msg: String(msg),
      name: this.options.name,
      version: DEFAULT_VERSION,
      ...this.options.correlation,
    };

    // Merge context and tags
    const callContext = normalizeContext(ctx);
    if (this.options.baseContext || callContext) {
      event.ctx = mergeContext(this.options.baseContext, callContext);
    }

    // A copy per event, so a stage that changes one event changes no later one.
    if (this.trusted) {
      event.trusted = sanitizeValue(this.trusted) as Record<string, unknown>;
    }

    // Like the Python logger, an event without tags has no tags field.
    const mergedTags = [...(this.options.baseTags ?? []), ...(Array.isArray(tags) ? tags : [])];
    if (mergedTags.length > 0) {
      event.tags = mergedTags;
    }

    // Apply pipeline stages. A failing stage drops the event: a broken
    // redaction stage must not let the unredacted event through.
    for (const stage of this.options.pipeline) {
      let result: LogEvent | null;
      try {
        result = stage(event);
      } catch (error) {
        this.losses.dropped += 1;
        this.report(error, { stage: callableName(stage) });
        return;
      }
      if (result === null || result === undefined) {
        // Event dropped by sampling or filtering
        return;
      }
      event = result;
    }

    // JSON-safe but not size-bounded: truncating here could cut a secret's
    // delimiter (an @, a closing quote) before a sink's own redaction runs,
    // so each sink bounds the size after it redacts.
    const finalEvent = sanitizeEvent(event);

    // Send to sinks; each sink gets its own batch array. A later rejection is
    // reported with the handlers running now, so an onError that logged this
    // event is not called for that rejection.
    const provenance = activeHandlers;
    this.deliverToSinks((sink) => {
      const counts = this.countsOf(sink);
      try {
        const batch = [copyPlain(finalEvent)];
        counts.lastCall = ++this.losses.calls;
        const result = sink(batch);
        if (result && typeof (result as Promise<void>).then === "function") {
          // Not awaited here; flush() waits for it.
          const settled = Promise.resolve(result).then(
            () => {
              counts.pending -= 1;
            },
            (error: unknown) => {
              counts.pending -= 1;
              counts.failed += 1;
              this.report(error, { sink: callableName(sink) }, provenance);
            }
          );
          counts.pending += 1;
          this.pending.add(settled);
          void settled.finally(() => this.pending.delete(settled));
        }
        return true;
      } catch (error) {
        counts.failed += 1;
        this.report(error, { sink: callableName(sink) });
        return false;
      }
    });
  }

  /**
   * Log at trace level
   */
  trace(msg: string, ctx?: Record<string, unknown>, tags?: string[]): void {
    this.log("trace", msg, ctx, tags);
  }

  /**
   * Log at debug level
   */
  debug(msg: string, ctx?: Record<string, unknown>, tags?: string[]): void {
    this.log("debug", msg, ctx, tags);
  }

  /**
   * Log at info level
   */
  info(msg: string, ctx?: Record<string, unknown>, tags?: string[]): void {
    this.log("info", msg, ctx, tags);
  }

  /**
   * Log at warn level
   */
  warn(msg: string, ctx?: Record<string, unknown>, tags?: string[]): void {
    this.log("warn", msg, ctx, tags);
  }

  /**
   * Log at error level. An Error may be passed as ctx; it is logged as ctx.error.
   */
  error(msg: string, ctx?: Record<string, unknown> | Error, tags?: string[]): void {
    this.log("error", msg, ctx, tags);
  }

  /**
   * Log at fatal level. An Error may be passed as ctx; it is logged as ctx.error.
   */
  fatal(msg: string, ctx?: Record<string, unknown> | Error, tags?: string[]): void {
    this.log("fatal", msg, ctx, tags);
  }

  /**
   * Create a child logger with merged configuration
   */
  child(overrides: ChildLoggerOptions): Logger {
    const child = new Logger({
      name: overrides.name ?? this.options.name,
      level: overrides.level ?? this.options.level,
      pipeline: this.options.pipeline,
      sinks: this.options.sinks,
      now: this.options.now,
      baseContext: overrides.ctx == null ? this.options.baseContext : { ...this.options.baseContext, ...normalizeContext(overrides.ctx) },
      baseTags: [...(this.options.baseTags ?? []), ...normalizeTags(overrides.tags)],
      correlation: mergeCorrelation(this.options.correlation, overrides.correlation),
      onError: this.options.onError,
    });
    child.pending = this.pending;
    child.losses = this.losses;
    child.attached = this.attached;
    child.facts = trustedFacts(this.facts, normalizeContext(overrides.trustedContext));
    child.trusted = trustedField(child.facts);
    return child;
  }

  private countsOf(sink: Sink) {
    const key = countable(sink);
    let counts = this.losses.sinks.get(key);
    if (!counts) this.losses.sinks.set(key, (counts = { lastCall: 0, pending: 0, failed: 0, failedFlushes: 0 }));
    return counts;
  }

  /**
   * Snapshot of the events lost by this logger, its parent and its children.
   * Includes the `droppedByReason` counts a sink's own stats() returns, as
   * sinkHttp's does; those cover every logger that uses the sink.
   * A sink whose stats() fails is reported to onError.
   */
  stats(): LoggerStats {
    const sinks = new Set([...Array.from(this.options.sinks, countable), ...this.attached.values()]);
    return { dropped: this.losses.dropped, sinks: Array.from(sinks, (sink) => this.sinkStats(sink)) };
  }

  private sinkStats(sink: Sink): LoggerSinkStats {
    const { pending, failed, failedFlushes } = this.countsOf(sink);
    const dropped: Record<SinkDropReason, number> = { queue_full: 0, delivery_failed: 0, closed: 0, redaction_failed: 0, sink_failed: failed };
    try {
      const own = (sink as { stats?: unknown }).stats;
      const result: unknown = typeof own === "function" ? own.call(sink) : undefined;
      ignoreRejection(result);
      const reasons = isRecord(result) && isRecord(result.droppedByReason) ? result.droppedByReason : {};
      for (const reason of ["queue_full", "delivery_failed", "closed", "redaction_failed"] as const) {
        const count = reasons[reason];
        if (Number.isSafeInteger(count) && (count as number) >= 0) dropped[reason] = count as number;
      }
    } catch (error) {
      this.report(error, { sink: callableName(sink) });
    }
    return { sink: callableName(sink), pending, failedFlushes, dropped };
  }

  /**
   * Wait for pending async sink calls, then flush all sinks. Resolves once
   * every sink has settled; sink failures are reported to onError rather
   * than rejected.
   */
  async flush(): Promise<void> {
    // Taken before the first await, while a calling onError is still on the
    // stack: a flush that onError started reports its failures to the
    // default reporter, not back into that handler.
    const provenance = activeHandlers;
    // Taken here too, and handed on to every sink this flush reaches.
    const pageFlush = isPageFlush();
    // Also flushed: a sink detached while the pending calls settle.
    const attached = new Set(this.attached.values());
    await this.drain();
    for (const sink of this.attached.values()) attached.add(sink);
    const lastFlushed = new Map<Sink, number>();
    const flushSink = async (sink: Sink, calls: number): Promise<void> => {
      lastFlushed.set(sink, calls);
      try {
        // Read once inside the try: a throwing flush getter is this sink's
        // failure, reported like any other, and siblings still flush.
        const flush: unknown = sink.flush;
        if (typeof flush !== "function") return;
        await withPageFlush(pageFlush, () => (flush as () => unknown).call(sink));
      } catch (error) {
        this.countsOf(sink).failedFlushes += 1;
        this.report(error, { sink: callableName(sink) }, provenance);
      }
    };
    // Capture one cutoff for all sinks before flushing the live configured list.
    const cutoff = this.losses.calls;
    await Promise.all(this.options.sinks.map((sink) => flushSink(sink, cutoff)));
    for (const sink of lastFlushed.keys()) attached.delete(sink);

    // A flush can cause more deliveries. Let them settle and take every sink's
    // count before starting the round, so deliveries during it can be flushed next.
    for (let round = 0; round < 16; round++) {
      await this.drain();
      for (const sink of this.attached.values()) attached.add(sink);
      const dirty = [...attached]
        .map((sink) => [sink, this.countsOf(sink).lastCall] as const)
        .filter(([sink, calls]) => calls > (lastFlushed.get(sink) ?? -1));
      attached.clear();
      if (dirty.length === 0) return;
      await Promise.all(dirty.map(([sink, calls]) => flushSink(sink, calls)));
    }
    await this.drain();
  }

  // Also waits for calls an onError starts meanwhile, for at most 16 rounds, so an onError that keeps logging cannot hold flush().
  private async drain(): Promise<void> {
    for (let round = 0; this.pending.size > 0 && round < 16; round++) await Promise.all([...this.pending]);
  }
}
