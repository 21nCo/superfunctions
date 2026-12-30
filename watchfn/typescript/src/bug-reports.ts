import { createHash } from "node:crypto";
import type { Adapter } from "@superfunctions/db";
import type { BugReportIngestResult, BugReports } from "./bug-report-types.js";
import { bugReportSchema, bugReportTimeMs, canonicalJson, type BugReport } from "./core/bug-report.js";
import { errorInfo } from "./errors.js";
import { identifiedEvents } from "./identified-ingest.js";
import { githubIssuePathMatches } from "./integrations/botfn/provider.js";
import { BotFnBugIssues } from "./integrations/botfn/store.js";
import {
  BugIssueConflictError,
  BugIssueValidationError,
  MAX_ISSUE_URL_LENGTH,
  type BotFnIssueConfig,
  type BugIssueStatus,
  type BugReportReference,
} from "./integrations/botfn/types.js";
import type { JsonValue, Watch } from "./types.js";
import { LIMITS, copyData, isPlainObject, isTimestampMs, normalizeEvent, ownField } from "./validation.js";

export type { BugReportIngestResult, BugReports } from "./bug-report-types.js";
export { BUG_ISSUES_TABLE, BUG_REPORTS_TABLE, getSchema } from "./integrations/botfn/schema.js";
export {
  BugIssueValidationError,
  type BotFnGitHubClient,
  type BotFnIssueConfig,
  type BotFnIssueRoute,
  type BotFnLinearClient,
  type BugIssueState,
  type BugIssueStatus,
  type BugReportReference,
} from "./integrations/botfn/types.js";

export interface BugReportDelivery extends BotFnIssueConfig {
  /** An adapter with transactions on a database that has the tables of `getSchema()`. */
  database: Adapter;
}

export interface BugReportsOptions {
  /** Turns reports into GitHub or Linear issues. Without it, reports are stored as runtime events. */
  delivery?: BugReportDelivery;
}

type Item = { report: BugReport } | { event: unknown };

/** Identifies a report among runtime events; a hash, because app names may be longer than an attribute. */
const KEY_ATTRIBUTE = "bugReportKey";
const isReport = (value: unknown): value is Record<string, unknown> => isPlainObject(value) && ownField(value, "type") === "bug_report";
const refuse = (status: number, code: string, message: string) => ({ ok: false as const, status, error: { code, message } });
const conflict = () => refuse(409, "bug_report_conflict", "a bug report with this app and ID has different content; nothing was written");
const unavailable = () => ({ ok: false as const, error: errorInfo("storage_failed", "bug report storage failed") });

/** Checks every member before anything is written. */
function readItems(body: unknown, maxDepth: number): { ok: true; items: Item[] } | Extract<BugReportIngestResult, { ok: false }> {
  const batch = Array.isArray(body);
  const members: unknown[] = batch ? body : [body];
  if (members.length > LIMITS.maxBatchSize) {
    return { ok: false, error: errorInfo("invalid_event", `a batch must be an array of 1 to ${LIMITS.maxBatchSize} events`) };
  }
  const items: Item[] = [];
  const issues: string[] = [];
  for (const [index, member] of members.entries()) {
    const path = batch ? `events[${index}]` : "event";
    if (!isReport(member)) {
      const event = normalizeEvent(member, path);
      if (event.ok) {
        // The checked copy, so a caller that changes its object while reports are stored changes nothing here.
        const { type, attributes } = event.value;
        items.push({ event: { type, timestamp: ownField(event.value, "timestampMs"), attributes, data: ownField(event.value, "data") } });
      } else issues.push(...event.issues);
      continue;
    }
    const { copy, chargedBytes, issues: problems } = copyData(member, path, LIMITS.maxDataBytes, maxDepth);
    if (chargedBytes > LIMITS.maxDataBytes) return refuse(413, "bug_report_too_large", `a bug report may have at most ${LIMITS.maxDataBytes} bytes; nothing was written`);
    issues.push(...problems);
    if (copy === undefined) continue;
    const parsed = bugReportSchema.safeParse(copy);
    if (parsed.success) items.push({ report: copy as BugReport });
    else issues.push(...parsed.error.issues.map((issue) => `${[path, ...issue.path].join(".")}: ${issue.message}`));
  }
  return issues.length > 0 ? { ok: false, error: errorInfo("invalid_event", "the request is invalid; nothing was written", issues) } : { ok: true, items };
}

function reportKey(report: BugReport): string {
  return createHash("sha256").update(JSON.stringify([report.app.name, report.id])).digest("hex");
}

/**
 * Stores a checked request through the runtime, in one write, leaving out reports it
 * already has. The report's key is also its event ID, so when another request stores the
 * same report first, from this router, another one or another process, storage refuses
 * the whole write and the request is checked again.
 */
async function storeInRuntime(watch: Watch, items: Item[]): Promise<BugReportIngestResult> {
  const runtime = identifiedEvents(watch);
  if (!runtime) return unavailable();
  const { find, ingest } = runtime;
  const keys = [...new Set(items.flatMap((item) => "report" in item ? [reportKey(item.report)] : []))];
  const known = new Map<string, string>();
  async function readStored(keys: string[]) {
    const batchSize = 8;
    for (let start = 0; start < keys.length; start += batchSize) {
      await Promise.all(keys.slice(start, start + batchSize).map(async (key) => {
        const event = await find(`bug_${key}`, "bug_report", [KEY_ATTRIBUTE, key]);
        if (event) known.set(key, canonicalJson(event.data));
      }));
    }
  }
  await readStored(keys);
  for (let attempt = 1; ; attempt += 1) {
    const seen = new Map(known);
    const added: string[] = [];
    const events: unknown[] = [];
    const ids: Array<string | undefined> = [];
    for (const item of items) {
      if (!("report" in item)) {
        events.push(item.event);
        ids.push(undefined);
        continue;
      }
      const { report } = item;
      const key = reportKey(report);
      const content = canonicalJson(report);
      const existing = seen.get(key);
      if (existing !== undefined && existing !== content) return conflict();
      seen.set(key, content);
      if (existing !== undefined) continue;
      const timestampMs = bugReportTimeMs(report.timestamp);
      events.push({
        type: "bug_report",
        // The runtime keeps 1970 to 9999. A report from a wrong clock is stored under its arrival time instead.
        ...(isTimestampMs(timestampMs) ? { timestamp: timestampMs } : {}),
        attributes: { [KEY_ATTRIBUTE]: key },
        data: report as JsonValue,
      });
      ids.push(`bug_${key}`);
      added.push(key);
    }
    if (events.length === 0) return { ok: true, accepted: items.length };
    const receipt = await ingest(events, ids);
    if (receipt.ok) return { ok: true, accepted: items.length };
    // Every lost race leaves at least one report fewer to add, so this ends.
    if (receipt.error.code !== "storage_failed" || attempt > items.length) return receipt;
    await readStored(added);
    if (!added.some((key) => known.has(key))) return receipt;
  }
}

function readReference(body: unknown): BugReportReference | undefined {
  if (!isPlainObject(body) || Object.keys(body).some((key) => key !== "app" && key !== "reportId")) return undefined;
  const app = ownField(body, "app");
  const reportId = ownField(body, "reportId");
  if (typeof app !== "string" || !app.trim() || app.length > 200) return undefined;
  if (typeof reportId !== "string" || !reportId.trim() || reportId.length > 256) return undefined;
  return { app, reportId };
}

/** The public part of a status row. Throws on a row that does not hold a verified state. */
function publicStatus(ref: BugReportReference, status: BugIssueStatus): Omit<BugIssueStatus, "attempts" | "project" | "failure"> {
  const { app, reportId, target, state, issueId, issueUrl } = status;
  if (app !== ref.app || reportId !== ref.reportId || !["github", "linear"].includes(target) || !["pending", "processing", "reconciliation", "linked"].includes(state)) {
    throw new Error("Invalid issue status");
  }
  if (state === "linked") {
    if (typeof issueId !== "string" || !issueId || issueId.length > 128 || typeof issueUrl !== "string" || issueUrl.length > MAX_ISSUE_URL_LENGTH) throw new Error("Invalid issue link");
    const url = new URL(issueUrl);
    if (url.origin !== (target === "github" ? "https://github.com" : "https://linear.app") || url.username || url.password || url.search || url.hash) {
      throw new Error("Invalid issue link");
    }
    if (target === "github" && !githubIssuePathMatches(status.project, url.pathname, issueId)) throw new Error("Invalid issue destination");
  } else if (issueId !== null || issueUrl !== null) {
    throw new Error("Unverified issue link");
  }
  return { app, reportId, target, state, issueId, issueUrl };
}

/**
 * Accepts `bug_report` events on `createWatchRouter`'s ingest route. With `delivery`,
 * each report is recorded with a pending issue that `processBugIssues` creates through
 * a BotFn client, and the issue status route answers from that record.
 */
export function createBugReports(options: BugReportsOptions = {}): BugReports {
  const { delivery } = options;
  const store = delivery ? new BotFnBugIssues(delivery.database, delivery) : undefined;
  const active = new Set<Promise<unknown>>();
  let stopped = false;

  function required(): BotFnBugIssues {
    if (!store) throw new Error("bug report delivery is not configured");
    return store;
  }

  /** Runs delivery work that `stop()` waits for. */
  async function admit<T>(work: (issues: BotFnBugIssues) => Promise<T>): Promise<T> {
    const issues = required();
    if (stopped) throw new Error("bug report delivery is stopped");
    const run = work(issues);
    active.add(run);
    try {
      return await run;
    } finally {
      active.delete(run);
    }
  }

  async function storeWithDelivery(watch: Watch, items: Item[]): Promise<BugReportIngestResult> {
    try {
      await admit((issues) => issues.ingestAll(items.flatMap((item) => ("report" in item ? [item.report] : []))));
    } catch (error) {
      if (error instanceof BugIssueConflictError) return conflict();
      if (error instanceof BugIssueValidationError) return refuse(400, "invalid_bug_report", `${error.message}; nothing was written`);
      return unavailable();
    }
    // The reports are committed. If this write fails, the resent request finds them and stores only the rest.
    const events = items.flatMap((item) => ("event" in item ? [item.event] : []));
    if (events.length > 0) {
      const receipt = await watch.ingestBatch(events);
      if (!receipt.ok) return receipt;
    }
    return { ok: true, accepted: items.length };
  }

  return {
    processBugIssues: (limit) => admit((issues) => issues.process(limit)),
    reconcileBugIssue: (ref, issueId) => admit((issues) => issues.reconcile(ref, issueId)),
    getBugIssueStatus: (ref) => admit((issues) => issues.status(ref)),
    async stop() {
      stopped = true;
      await Promise.allSettled([...active]);
    },
    includesReport: (body) => (Array.isArray(body) ? body.some(isReport) : isReport(body)),
    async ingest(watch, body) {
      if (watch.state !== "started") return { ok: false, error: errorInfo("not_started", "the runtime is not started") };
      const read = readItems(body, store ? Infinity : LIMITS.maxDataDepth);
      if (!read.ok) return read;
      if (store) return storeWithDelivery(watch, read.items);
      return storeInRuntime(watch, read.items).catch(unavailable);
    },
    async issueStatus(body) {
      const error = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
      const ref = readReference(body);
      if (!ref) return error(400, "invalid_reference", "send only app and reportId");
      try {
        const status = await admit((issues) => issues.status(ref));
        return status ? { status: 200, body: publicStatus(ref, status) } : error(404, "report_not_found", "no such bug report");
      } catch {
        return error(503, "issue_status_unavailable", "issue status is unavailable");
      }
    },
  };
}
