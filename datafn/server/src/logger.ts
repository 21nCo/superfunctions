/**
 * Pluggable logger interface and default implementation.
 * LOG-001 / Decision #14
 */

export interface DatafnLogger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
  debug(message: string, context?: Record<string, unknown>): void;
}

/**
 * Create the default console-based logger.
 *
 * - `debug: true`  → pretty-print: `[LEVEL] msg {context}`
 * - `debug: false` → JSON: `{"level":"info","msg":"...","ts":...,...ctx}`
 */
export function createDefaultLogger(debug: boolean): DatafnLogger {
  if (debug) {
    return {
      info: (msg, ctx) =>
        console.log(`[INFO] ${msg}${ctx ? " " + JSON.stringify(ctx) : ""}`),
      warn: (msg, ctx) =>
        console.warn(`[WARN] ${msg}${ctx ? " " + JSON.stringify(ctx) : ""}`),
      error: (msg, ctx) =>
        console.error(`[ERROR] ${msg}${ctx ? " " + JSON.stringify(ctx) : ""}`),
      debug: (msg, ctx) =>
        console.log(`[DEBUG] ${msg}${ctx ? " " + JSON.stringify(ctx) : ""}`),
    };
  }

  return {
    info: (msg, ctx) =>
      console.log(JSON.stringify({ ...(ctx ?? {}), level: "info", msg, ts: Date.now() })),
    warn: (msg, ctx) =>
      console.warn(JSON.stringify({ ...(ctx ?? {}), level: "warn", msg, ts: Date.now() })),
    error: (msg, ctx) =>
      console.error(JSON.stringify({ ...(ctx ?? {}), level: "error", msg, ts: Date.now() })),
    debug: () => {},
  };
}

/** `String(error)`, or a placeholder for a value that can't be printed. */
export function describeError(error: unknown): string {
  try {
    return String(error);
  } catch {
    return "unprintable error";
  }
}

/**
 * Writes one log entry without letting the host logger change the caller's
 * result. A logger that throws, or an asynchronous one whose transport
 * rejects, is swallowed, and the failure is reported on the console with
 * `fallback.context` only (never the entry's own context) instead.
 */
export function logWithoutFailing(
  logger: DatafnLogger | undefined,
  level: "info" | "warn" | "error" | "debug",
  message: string,
  context: Record<string, unknown>,
  fallback: { message: string; context: Record<string, unknown> },
): void {
  const reportLoggerFailure = (error: unknown) => {
    try {
      console.error(JSON.stringify({ level: "error", msg: fallback.message, ...fallback.context, error: describeError(error) }));
    } catch {
      // Nothing else can report it; the caller's result stands regardless.
    }
  };
  try {
    const pending = logger?.[level](message, context) as unknown;
    if (pending && typeof (pending as { then?: unknown }).then === "function") {
      (pending as PromiseLike<unknown>).then(undefined, reportLoggerFailure);
    }
  } catch (error) {
    reportLoggerFailure(error);
  }
}

/** No-op logger for tests or silent operation. */
export const noopLogger: DatafnLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};
