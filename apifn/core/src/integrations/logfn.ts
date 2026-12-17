import { createReportBoundary } from "../report-redaction.js";
import type { LogFnClient } from "../types.js";

// Duck-typed interfaces to avoid circular dependency with @apifn/collections
export interface LogfnCollectionItem {
    name: string;
    path: string;
    [key: string]: any;
}

export interface LogfnCollection {
    info: { name: string;[key: string]: any };
    [key: string]: any;
}

export interface LogfnRunOptions {
    environment: string | { name: string;[key: string]: any };
    [key: string]: any;
}

export interface LogfnRequestResult {
    name: string;
    method: string;
    url: string;
    status: "passed" | "failed" | "skipped" | "error";
    duration: number;
    assertions: Array<{ passed: boolean;[key: string]: any }>;
    error?: string;
    [key: string]: any;
}

export interface LogfnRunReport {
    duration: number;
    summary: { total: number; passed: number;[key: string]: any };
    [key: string]: any;
}

export interface LogfnRunReporter {
    onStart?(collection: LogfnCollection, options: LogfnRunOptions): void;
    onRequestStart?(item: LogfnCollectionItem): void;
    onRequestComplete?(result: LogfnRequestResult): void;
    onComplete?(report: LogfnRunReport): void;
}


/**
 * Creates a RunReporter that logs collection run events via logfn (LOG-001).
 * Every result is sanitized before it is logged, so a direct call with a raw
 * result logs no credentials (the runner's results pass through unchanged).
 *
 * @param logfn The configured logfn client
 */
export function logfnReporter(logfn: LogFnClient): LogfnRunReporter {
    // Every callback sanitizes at its own boundary, with one registry seeded from the run's own arguments
    // (environment variables, overrides, redactHeaders, each item's request), so a direct call logs no credential.
    const boundary = createReportBoundary();
    return {
        onStart(collection: LogfnCollection, options: LogfnRunOptions) {
            const names = boundary.start(collection, options);
            logfn.info("collection_run_start", {
                collection: names.collection,
                environment: names.environment,
            });
        },
        onRequestStart(item: LogfnCollectionItem) {
            const names = boundary.item(item);
            logfn.debug("collection_request_start", {
                name: names.name,
                path: names.path,
            });
        },
        onRequestComplete(unsanitized: LogfnRequestResult) {
            const result = boundary.result(unsanitized);
            // Use child() for per-request context
            const ctx = logfn.child({
                request_name: result.name,
                method: result.method,
                url: result.url,
                duration_ms: result.duration,
            });

            if (result.status === "passed") {
                ctx.info("collection_request_complete", { status: "passed" });
            } else if (result.status === "failed") {
                ctx.error("collection_request_complete", "Request failed assertions", {
                    status: "failed",
                    failed_assertions: Array.isArray(result.assertions) ? result.assertions.filter((a: any) => !a?.passed) : result.assertions,
                });
            } else if (result.status === "error") {
                ctx.error("collection_request_complete", result.error ?? "Unknown error", {
                    status: "error",
                });
            } else {
                ctx.info("collection_request_complete", { status: result.status });
            }
        },
        onComplete(unsanitized: LogfnRunReport) {
            const report = boundary.report(unsanitized);
            // A streamed record withholds the name, URL and diagnostics a later request may reveal; the final report's
            // are logged here for every request (passed and skipped too), sanitized with the complete registry.
            for (const result of Array.isArray(report.results) ? report.results : []) {
                if (result?.status !== "failed" && result?.status !== "error") {
                    logfn.info("collection_request_result", {
                        request_name: result?.name,
                        method: result?.method,
                        url: result?.url,
                        status: result?.status,
                        status_code: result?.statusCode,
                    });
                    continue;
                }
                logfn.error("collection_request_diagnostics", result.error ?? "Request failed assertions", {
                    request_name: result.name,
                    method: result.method,
                    url: result.url,
                    status: result.status,
                    failed_assertions: Array.isArray(result.assertions) ? result.assertions.filter((a: any) => !a?.passed) : result.assertions,
                });
            }
            logfn.info("collection_run_complete", {
                duration_ms: report.duration,
                summary: report.summary,
            });
        },
    };
}

export interface CliLoggerOptions {
    level?: "debug" | "info" | "warn" | "error";
    logfn?: LogFnClient;
}

/**
 * CLI logging integration (LOG-002)
 *
 * Provides structured logging using logfn when available, falling back
 * to a simple console logger that respects the chosen log level.
 */
export function createCliLogger(options: CliLoggerOptions = {}): LogFnClient {
    const { level = "info", logfn } = options;

    if (logfn) {
        return logfn;
    }

    // Fallback console logger
    const levels = { debug: 0, info: 1, warn: 2, error: 3 };
    const currentLevel = levels[level] ?? 1;

    function shouldLog(l: keyof typeof levels) {
        return levels[l] >= currentLevel;
    }

    return {
        info(eventType: string, payload?: unknown) {
            if (shouldLog("info")) console.info(`[INFO] ${eventType}`, payload ?? "");
        },
        warn(eventType: string, payload?: unknown) {
            if (shouldLog("warn")) console.warn(`[WARN] ${eventType}`, payload ?? "");
        },
        error(eventType: string, err: Error | string, payload?: unknown) {
            if (shouldLog("error")) console.error(`[ERROR] ${eventType}`, err, payload ?? "");
        },
        debug(eventType: string, payload?: unknown) {
            if (shouldLog("debug")) console.debug(`[DEBUG] ${eventType}`, payload ?? "");
        },
        child(context: Record<string, unknown>) {
            // Very basic child support for the fallback
            return {
                ...this,
                info: (e: string, p?: any) => this.info(e, { ...context, ...p }),
                warn: (e: string, p?: any) => this.warn(e, { ...context, ...p }),
                error: (event: string, err: Error | string, p?: any) =>
                    this.error(event, err, { ...context, ...p }),
                debug: (e: string, p?: any) => this.debug(e, { ...context, ...p }),
            };
        },
    };
}
