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
    // The results as they streamed in: a report without its own results list still gets each request's diagnostics.
    let streamed: unknown[] = [];
    return {
        onStart(collection: LogfnCollection, options: LogfnRunOptions) {
            streamed = []; // A raw result never outlives its run, an interrupted one included.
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
            streamed.push(unsanitized);
            const result = boundary.result(unsanitized);
            // The streamed record carries only the outcome: a request's name, URL, error and assertions may echo a
            // value a later request reveals as a credential, so they are logged once, in onComplete, against the
            // run's complete registry. A failed or errored request is a warning here; its one error-level event is
            // the diagnostics record.
            const ctx = logfn.child({
                method: result.method,
                duration_ms: result.duration,
            });
            if (result.status === "failed" || result.status === "error") {
                ctx.warn("collection_request_complete", { status: result.status });
            } else {
                ctx.info("collection_request_complete", { status: result.status });
            }
        },
        onComplete(unsanitized: LogfnRunReport) {
            // The buffer is released before anything that may throw, so a later run never replays it.
            const results = streamed;
            streamed = [];
            const report = boundary.report(withResults(unsanitized, results));
            // Each request's name, URL and diagnostics, sanitized with the complete registry: one info record for a
            // passed or skipped request, one error-level record for a failed or errored one.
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

/** The report, or a copy of it holding the streamed results when it carries no results list of its own. */
function withResults(report: LogfnRunReport, streamed: unknown[]): LogfnRunReport {
    try {
        return Array.isArray(report?.results) ? report : { ...report, results: streamed };
    } catch {
        return { results: streamed } as unknown as LogfnRunReport;
    }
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
