/** Structural contracts implemented by BotFn's existing authenticated clients. */
export interface BotFnGitHubClient {
  request<T = any>(endpoint: string, options?: RequestInit): Promise<T>;
}
export interface BotFnLinearClient {
  request<T>(query: string, variables?: Record<string, any>): Promise<T>;
}

/** Where one app's reports go. `project` is `owner/repository` on GitHub and the team ID on Linear. */
export type BotFnIssueRoute =
  | { app: string; target: "github"; project: string; client: BotFnGitHubClient }
  | { app: string; target: "linear"; project: string; client: BotFnLinearClient };

export interface BotFnIssueConfig {
  /** Separates report identities, claims and status in a shared database. It is not tenant isolation. */
  namespace: string;
  /** Everyone the router's `authorize` admits may use every route. Serve one trusted application. */
  routes: BotFnIssueRoute[];
  /** How long a worker waits for a provider; it may not cancel the request itself. Default 10 seconds. */
  timeoutMs?: number;
  /** How long a claim lasts before another worker parks it. Default 30 seconds. */
  leaseMs?: number;
}

export interface BugReportReference {
  app: string;
  reportId: string;
}
export interface BugIssueLink {
  issueId: string;
  issueUrl: string;
}
export const MAX_ISSUE_URL_LENGTH = 4096;
export type BugIssueState = "pending" | "processing" | "reconciliation" | "linked";
export interface BugIssueStatus extends BugReportReference {
  state: BugIssueState;
  attempts: number;
  target: "github" | "linear";
  project: string;
  issueId: string | null;
  issueUrl: string | null;
  failure: string | null;
}

/** The report, its reference or its integration hint cannot be delivered by the configured routes. */
export class BugIssueValidationError extends Error {
  override name = "BugIssueValidationError";
}
/** The same app and report ID already exist with different content. */
export class BugIssueConflictError extends Error {
  override name = "BugIssueConflictError";
}
