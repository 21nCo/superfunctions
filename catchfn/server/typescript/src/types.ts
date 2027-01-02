/**
 * Report types shared by the CatchFn server and admin packages
 */

/**
 * Bug severity levels
 */
export type BugSeverity = "low" | "medium" | "high" | "critical";

/**
 * Breadcrumb types
 */
export type BreadcrumbType =
  | "navigation"
  | "console"
  | "network"
  | "user"
  | "custom";

/**
 * Breadcrumb entry
 */
export interface Breadcrumb {
  type: BreadcrumbType;
  timestamp: number;
  message?: string;
  data?: Record<string, any>;
  category?: string;
  level?: "debug" | "info" | "warning" | "error";
}

/**
 * Console log entry
 */
export interface ConsoleLogEntry {
  level: "log" | "info" | "warn" | "error" | "debug";
  args: any[];
  timestamp: number;
}

/**
 * Network request summary
 */
export interface NetworkRequest {
  url: string;
  method: string;
  status?: number;
  statusText?: string;
  duration?: number;
  timestamp: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
}

/**
 * Device and environment information
 */
export interface DeviceInfo {
  userAgent?: string;
  platform?: string;
  language?: string;
  screenResolution?: string;
  viewportSize?: string;
  timezone?: string;
  nodeVersion?: string;
  memoryUsage?: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
  };
}

/**
 * Attachment reference
 */
export interface AttachmentReference {
  id: string;
  name: string;
  type: string;
  /** In bytes. A reporter can leave it out for privacy. */
  size?: number | null;
  kind?: string;
  mimeType?: string;
  annotationScene?: Record<string, any>;
  /** `http:`, `https:` or a relative path, without user information */
  url?: string;
  /** A `data:` URL */
  dataUrl?: string;
}

/**
 * Bug report event - the main event sent to watchfn
 */
export interface BugReportEvent {
  id: string;
  /** Whole epoch milliseconds */
  timestamp: number;
  title: string;
  description?: string;
  severity: BugSeverity;
  tags?: string[];
  steps?: string[];

  // Where the report comes from
  app?: { name: string; version?: string | null };
  sessionId?: string;
  replayId?: string;

  // Context
  breadcrumbs?: Breadcrumb[];
  consoleLogs?: ConsoleLogEntry[];
  networkRequests?: NetworkRequest[];
  deviceInfo?: DeviceInfo;

  // User context
  user?: {
    id?: string;
    email?: string;
    username?: string;
    [key: string]: any;
  };

  // Environment
  environment?: string;
  release?: string;

  // Attachments
  attachments?: AttachmentReference[];

  // Integration
  integration?: {
    issueId?: string;
    issueUrl?: string;
  };

  // Custom metadata
  metadata?: Record<string, any>;
}
