import type { BrowserBugIssueStatus, BrowserConfig, BugIssueReference } from "@watchfn/browser";
import type { DeviceInfo } from "../collectors/device.js";
import type { BreadcrumbInput, ConsoleLevel, IgnorePattern, NetworkCollectorOptions } from "../index.js";

export type { BrowserBugIssueStatus, BugIssueReference, DeviceInfo };

export type BugSeverity = "low" | "medium" | "high" | "critical";

export interface Breadcrumb extends BreadcrumbInput {
  timestamp?: number;
}

/** A console call: its level and how many arguments it had, never the arguments. */
export interface ConsoleLogEntry {
  level: ConsoleLevel;
  argumentCount: number;
  timestamp?: number;
}

export interface NetworkRequest {
  url: string;
  method: string;
  status?: number;
  statusText?: string;
  duration?: number;
  timestamp?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
}

export interface AttachmentReference {
  id: string;
  name: string;
  type: string;
  size: number;
  /** Where the file already is: HTTP(S), without credentials. */
  url?: string;
  /** The file's bytes, inline. */
  dataUrl?: string;
  kind?: "screenshot" | "file" | "link";
  mimeType?: string;
  annotationScene?: unknown;
}

/** Attachment metadata after the reporter applies privacy rules. */
export interface ReportedAttachmentReference extends Omit<AttachmentReference, "size"> {
  size?: number;
}

/** Selects an issue destination the WatchFn server already allows. */
export interface BugIntegrationHint {
  target?: "github" | "linear";
  project?: string;
}

export interface BugReportUser {
  id?: string;
  email?: string;
  username?: string;
  [key: string]: unknown;
}

export interface BugReportEvent {
  /** What became of the report. Not part of what is sent. */
  delivery?: "sent" | "local" | "dropped";
  id: string;
  timestamp: number;
  title: string;
  description?: string;
  steps?: string[];
  severity: BugSeverity;
  tags?: string[];
  breadcrumbs?: Breadcrumb[];
  consoleLogs?: ConsoleLogEntry[];
  networkRequests?: NetworkRequest[];
  /** The captured page URL. A beforeSend hook can replace or remove it. */
  url?: string;
  deviceInfo?: DeviceInfo;
  user?: BugReportUser;
  environment?: string;
  release?: string;
  attachments?: ReportedAttachmentReference[];
  integration?: BugIntegrationHint & { issueId?: string; issueUrl?: string };
  metadata?: Record<string, unknown>;
}

export interface CaptureBugOptions
  extends Pick<BugReportEvent, "title" | "description" | "steps" | "tags" | "user" | "environment" | "release" | "metadata"> {
  attachments?: AttachmentReference[];
  severity?: BugSeverity;
  integration?: BugIntegrationHint;
  includeConsoleLogs?: boolean;
  includeNetworkLogs?: boolean;
}

/** Changes a redacted report before it is sent; null drops it. */
export type BeforeSendHook = (event: BugReportEvent) => BugReportEvent | null | Promise<BugReportEvent | null>;

export interface IssueStatusConfig {
  /** Allows `pollIssueStatus`. `captureBug` never polls. */
  enabled?: boolean;
  /** 1 to 30 reads; 10 by default. */
  maxAttempts?: number;
  /** 100 to 10000 ms between reads; 1000 by default. */
  intervalMs?: number;
  /** 10 to 60000 ms in all; 15000 by default. */
  timeoutMs?: number;
  /** Reads the status through your own backend instead of with the WatchFn key. */
  read?: (reference: BugIssueReference, options: { signal: AbortSignal }) => Promise<BrowserBugIssueStatus | null>;
}

/** The envelope WatchFn ingests. */
export interface WatchBugReportEvent {
  id: string;
  type: "bug_report";
  timestamp: string;
  app: { name: string; version?: string };
  user?: BugReportUser;
  sessionId: string;
  context: Record<string, unknown>;
  report: Pick<BugReportEvent, "title" | "description" | "steps" | "severity" | "tags">;
  attachments?: ReportedAttachmentReference[];
  integration?: BugReportEvent["integration"];
}

export interface WatchBugReportClient {
  capture(event: WatchBugReportEvent): Promise<{ integration?: BugReportEvent["integration"] } | void>;
  flush?(): Promise<void>;
  readBugIssueStatus?(reference: BugIssueReference, options: { signal: AbortSignal }): Promise<BrowserBugIssueStatus | null>;
}

/** `@watchfn/browser` settings. The reporter never samples or tracks page views. */
export interface WatchEndpointConfig extends Omit<BrowserConfig, "projectId" | "autoTrack" | "sampleRate"> {
  /** The application name by default. */
  projectId?: string;
}

export interface CatchFnConfig {
  /** Application name. */
  name: string;
  appVersion?: string;
  environment?: string;
  release?: string;
  sessionId?: string;
  user?: BugReportUser;
  featureFlags?: Record<string, boolean | string>;
  /** Where reports go. Without it they stay local. */
  watch?: WatchEndpointConfig | { client: WatchBugReportClient };
  /** Default issue destination. */
  integration?: BugIntegrationHint;
  issueStatus?: IssueStatusConfig;
  defaultSeverity?: BugSeverity;
  /** On by default. */
  enableBreadcrumbs?: boolean;
  maxBreadcrumbs?: number;
  /** Off by default. */
  enableConsoleCapture?: boolean;
  maxConsoleLogs?: number;
  /** Off by default. */
  enableNetworkCapture?: boolean;
  maxNetworkRequests?: number;
  network?: NetworkCollectorOptions;
  beforeSend?: BeforeSendHook;
  /** Reports whose title or description matches are dropped. */
  ignorePatterns?: IgnorePattern[];
  /** Case-insensitive patterns of further field names to redact. */
  sensitiveFields?: string[];
  /** Bytes of the JSON sent: 65536 by default and at most for a WatchFn endpoint, otherwise 262144. */
  maxPayloadSize?: number;
  reporter?: {
    /** Largest attachment kept inline, in decoded bytes; 65536 by default. */
    maxInlineBytes?: number;
  };
  /** Stores an attachment that is too large to send inline. */
  uploadAttachment?: (blob: Blob, attachment: ReportedAttachmentReference) => Promise<{ url: string }>;
}
