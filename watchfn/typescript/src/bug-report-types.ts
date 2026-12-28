// Shared with the HTTP routes, whose types must not need the optional @superfunctions/db peer.
import type { BugIssueStatus, BugReportReference } from "./integrations/botfn/types.js";
import type { Watch, WatchErrorInfo } from "./types.js";

export type BugReportIngestResult =
  | { ok: true; accepted: number }
  /** `status` is set when the error's code alone does not decide the HTTP status. */
  | { ok: false; status?: number; error: { code: string; message: string } | WatchErrorInfo };

/** Bug report handling for `createWatchRouter`, and the delivery methods the host calls. */
export interface BugReports {
  /** Creates issues for one page of pending reports (1 to 100, default 20). Schedule it on the server. */
  processBugIssues(limit?: number): Promise<{ processed: number }>;
  /** Links a report whose delivery outcome is unknown to an existing issue, after checking that issue. */
  reconcileBugIssue(ref: BugReportReference, issueId: string): Promise<boolean>;
  getBugIssueStatus(ref: BugReportReference): Promise<BugIssueStatus | null>;
  /** Refuses new delivery work and waits for the work in progress. Call it before closing the database. */
  stop(): Promise<void>;
  /** Used by `createWatchRouter`: whether an ingest body contains a bug report. */
  includesReport(body: unknown): boolean;
  /** Used by `createWatchRouter`: checks the whole body, then stores it. */
  ingest(watch: Watch, body: unknown): Promise<BugReportIngestResult>;
  /** Used by `createWatchRouter`: answers an issue status request. */
  issueStatus(body: unknown): Promise<{ status: number; body: unknown }>;
}
