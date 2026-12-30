import { DeviceCollector } from "../collectors/device.js";
import { BreadcrumbCollector, ConsoleCollector, NetworkCollector, type BreadcrumbInput, type IgnorePattern } from "../index.js";
import { utf8Length } from "../utils/serialization.js";
import { placeAttachments } from "./attachments.js";
import { CatchFnDeliveryError } from "./delivery-error.js";
import { checkIssueStatusConfig, pollStatus, type PollOptions } from "./issue-status.js";
import { ReportRedactor, integrationHint } from "./redact-report.js";
import { SendFailure, clientTransport, endpointTransport, isTerminal, type Receipt, type Transport } from "./transport.js";
import type { BeforeSendHook, BrowserBugIssueStatus, BugReportEvent, CaptureBugOptions, CatchFnConfig, WatchBugReportEvent } from "./types.js";

const SEVERITIES: readonly unknown[] = ["critical", "high", "medium", "low"];
/** WatchFn's limit for one event. */
const WATCH_EVENT_BYTES = 65_536;
/** Context left out, oldest first, when a report is too large. */
const REMOVABLE = ["consoleLogs", "networkRequests", "breadcrumbs"] as const;
type EnvelopeFields = Pick<WatchBugReportEvent, "app" | "sessionId" | "context">;

function generateId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
}

function checkConfig(config: CatchFnConfig): void {
  if (typeof config.name !== "string" || !config.name.trim()) throw new TypeError("Application name is required");
  integrationHint(config.integration);
  checkIssueStatusConfig(config.issueStatus);
  const { issueStatus, maxPayloadSize, watch } = config;
  if (watch && !("client" in watch) && issueStatus?.enabled && !issueStatus.read && config.name.length > 200) {
    throw new RangeError("WatchFn status polling requires an application name of at most 200 characters");
  }
  if (maxPayloadSize === undefined) return;
  if (!Number.isInteger(maxPayloadSize) || maxPayloadSize <= 0) throw new RangeError("maxPayloadSize must be positive");
  if (watch && !("client" in watch) && maxPayloadSize > WATCH_EVENT_BYTES) throw new RangeError("WatchFn ingestion permits at most 64 KiB per event");
}

function withDefaults(config: CatchFnConfig) {
  const endpoint = config.watch !== undefined && !("client" in config.watch);
  return {
    ...config,
    integration: integrationHint(config.integration),
    issueStatus: config.issueStatus && Object.freeze({ ...config.issueStatus }),
    defaultSeverity: config.defaultSeverity ?? "medium",
    enableBreadcrumbs: config.enableBreadcrumbs ?? true,
    enableConsoleCapture: config.enableConsoleCapture ?? false,
    enableNetworkCapture: config.enableNetworkCapture ?? false,
    maxBreadcrumbs: config.maxBreadcrumbs ?? 50,
    maxConsoleLogs: config.maxConsoleLogs ?? 100,
    maxNetworkRequests: config.maxNetworkRequests ?? 20,
    maxPayloadSize: config.maxPayloadSize ?? (endpoint ? WATCH_EVENT_BYTES : 262_144),
  };
}

function assertReport(report: BugReportEvent, message: string): void {
  if (typeof report.title !== "string" || !report.title.trim() || !SEVERITIES.includes(report.severity) ||
      typeof report.id !== "string" || !report.id.trim() || Number.isNaN(new Date(report.timestamp).getTime()) ||
      (report.url !== undefined && typeof report.url !== "string")) {
    throw new TypeError(message);
  }
}

/** Captures bug reports with their context and delivers them to WatchFn. */
export class CatchFn {
  readonly #config: ReturnType<typeof withDefaults>;
  readonly #redactor: ReportRedactor;
  readonly #transport?: Transport;
  readonly #sessionId: string;
  readonly #breadcrumbs: BreadcrumbCollector;
  readonly #console?: ConsoleCollector;
  readonly #network?: NetworkCollector;
  readonly #hooks: BeforeSendHook[];
  readonly #ignorePatterns: IgnorePattern[];
  #polls = new AbortController();

  constructor(config: CatchFnConfig) {
    checkConfig(config);
    this.#config = withDefaults(config);
    this.#redactor = new ReportRedactor(config.sensitiveFields ?? [], config.network);
    this.#sessionId = typeof config.sessionId === "string" && config.sessionId.trim() ? config.sessionId : generateId("session");
    this.#hooks = config.beforeSend ? [config.beforeSend] : [];
    this.#ignorePatterns = [...(config.ignorePatterns ?? [])];
    if (config.watch) this.#transport = "client" in config.watch ? clientTransport(config.watch.client) : endpointTransport(config.watch, config.name);
    this.#breadcrumbs = new BreadcrumbCollector(this.#config.maxBreadcrumbs);
    // Built before either starts, so an invalid limit leaves nothing patched.
    if (this.#config.enableConsoleCapture) this.#console = new ConsoleCollector(this.#config.maxConsoleLogs);
    if (this.#config.enableNetworkCapture) {
      const { network } = config;
      const blocked = this.#transport?.blockUrls;
      const options = blocked && {
        ...network,
        get blockUrls() { return [...(network?.blockUrls ?? []), ...blocked]; },
      };
      this.#network = new NetworkCollector(this.#config.maxNetworkRequests, options ?? network);
    }
    this.#console?.start();
    try {
      this.#network?.start();
    } catch (error) {
      this.#console?.stop();
      throw error;
    }
  }

  addBreadcrumb(breadcrumb: BreadcrumbInput): void {
    if (this.#config.enableBreadcrumbs) this.#breadcrumbs.add(breadcrumb);
  }

  /** Adds a hook, run after those already added. */
  beforeSend(hook: BeforeSendHook): void {
    this.#hooks.push(hook);
  }

  addIgnorePattern(pattern: IgnorePattern): void {
    this.#ignorePatterns.push(pattern);
  }

  /**
   * Captures a report and, with `watch`, resolves once WatchFn has accepted it.
   * Rejects with a {@link CatchFnDeliveryError} when a prepared report could
   * not be delivered; any other error means it was never sent.
   */
  async captureBug(options: CaptureBugOptions): Promise<BugReportEvent> {
    const captured = this.#collect(options);
    const envelope = this.#transport && this.#captureEnvelopeFields();
    assertReport(captured, "A bug report needs a title and a valid severity");
    let report = this.#redactor.report(captured);
    // Judged before and after redaction, so that redaction cannot hide a match.
    if (this.#isIgnored(captured) || this.#isIgnored(report)) return { ...report, delivery: "dropped" };

    if (this.#hooks.length > 0) {
      const hooked = await this.#applyHooks(report);
      if (!hooked) return { ...report, delivery: "dropped" };
      report = hooked;
    }
    if (report.attachments) {
      const keep = { url: !this.#redactor.isSensitive("url"), size: !this.#redactor.isSensitive("size") };
      report.attachments = await placeAttachments(report.attachments, this.#sizeWithoutData(report, envelope), this.#config, keep);
    }
    this.#trim(report, envelope);
    return this.#transport && envelope ? this.#deliver(this.#transport, report, this.#envelope(report, envelope)) : { ...report, delivery: "local" };
  }

  /** Resends reports still queued after a failure. */
  async flush(): Promise<void> {
    await this.#transport?.flush?.();
  }

  hasTransport(): boolean {
    return this.#transport !== undefined;
  }

  /** Waits, within the `issueStatus` limits, for the issue made from a sent report. Never resends the report. */
  async pollIssueStatus(reportId: string, options: PollOptions = {}): Promise<BrowserBugIssueStatus | null> {
    const config = this.#config.issueStatus;
    if (!config?.enabled) throw new Error("Issue status polling is not enabled");
    const read = config.read ?? this.#transport?.readBugIssueStatus;
    if (!read) throw new Error("Issue status provider is unavailable");
    if (typeof reportId !== "string" || !reportId.trim() || reportId.length > 256) throw new TypeError("Invalid bug reference");
    return pollStatus(read, Object.freeze({ app: this.#config.name, reportId }), config, options, this.#polls.signal);
  }

  /** Forgets the collected context. */
  clear(): void {
    this.#breadcrumbs.clear();
    this.#console?.clear();
    this.#network?.clear();
  }

  /** Stops the collectors and every running status poll. Reports can still be captured and delivered. */
  stop(): void {
    this.#polls.abort();
    this.#polls = new AbortController();
    this.#console?.stop();
    this.#network?.stop();
  }

  getConfig(): Readonly<ReturnType<typeof withDefaults>> {
    return { ...this.#config };
  }

  #collect(options: CaptureBugOptions): BugReportEvent {
    const config = this.#config;
    return {
      id: generateId("bug"),
      timestamp: Date.now(),
      title: options.title,
      description: options.description,
      steps: options.steps,
      severity: options.severity ?? config.defaultSeverity,
      tags: options.tags,
      environment: options.environment ?? config.environment,
      release: options.release ?? config.release,
      user: options.user ?? config.user,
      metadata: options.metadata,
      attachments: options.attachments,
      integration: options.integration === undefined ? config.integration : integrationHint(options.integration),
      url: typeof location === "undefined" ? undefined : location.href,
      breadcrumbs: config.enableBreadcrumbs
        ? this.#breadcrumbs.collect().map(({ type, timestamp, message, data, category, level }) => ({ type, timestamp, message, data, category, level }))
        : undefined,
      consoleLogs: options.includeConsoleLogs === false ? undefined : this.#console?.collect().map(({ level, argumentCount, timestamp }) => ({ level, argumentCount, timestamp })),
      networkRequests: options.includeNetworkLogs === false
        ? undefined
        : this.#network?.collect().map(({ url, method, status, statusText, duration, timestamp, requestHeaders, responseHeaders }) =>
            ({ url, method, status, statusText, duration, timestamp, requestHeaders, responseHeaders })),
      deviceInfo: DeviceCollector.collect(),
    };
  }

  #captureEnvelopeFields(): EnvelopeFields {
    const { name, appVersion, featureFlags } = this.#config;
    // WatchFn requires a nonempty sessionId, so a sensitive one is masked.
    const { appVersion: version, sessionId } = this.#redactor.report({ appVersion, sessionId: this.#sessionId });
    const context = this.#redactor.report({
      locale: typeof navigator === "undefined" ? undefined : navigator.language,
      featureFlags,
      viewport: typeof window === "undefined" ? undefined : { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
    });
    return { app: { name, version }, sessionId, context };
  }

  #isIgnored({ title, description }: BugReportEvent): boolean {
    const text = `${title} ${description ?? ""}`;
    return this.#ignorePatterns.some((pattern) => {
      if (typeof pattern === "string") return text.includes(pattern);
      pattern.lastIndex = 0;
      return pattern.test(text);
    });
  }

  async #applyHooks(report: BugReportEvent): Promise<BugReportEvent | null> {
    let current = this.#redactor.report(report);
    for (const hook of this.#hooks) {
      const changed = await hook(current);
      if (!changed || this.#isIgnored(changed)) return null;
      // Only the generated ID is exempt from redaction.
      current = this.#redactor.report(changed);
      current.id = report.id;
      assertReport(current, "beforeSend returned an invalid bug report");
      if (this.#isIgnored(current)) return null;
    }
    return current;
  }

  /** Bytes of what is sent: the envelope, or the report itself when it stays local. */
  #size(report: BugReportEvent, envelope: EnvelopeFields | undefined): number {
    return utf8Length(JSON.stringify(envelope ? this.#envelope(report, envelope) : report));
  }

  /** The size attachments' inline data adds to. Context is left out: it is trimmed to make room. */
  #sizeWithoutData(report: BugReportEvent, envelope: EnvelopeFields | undefined): number {
    const attachments = report.attachments?.map((attachment) => ({ ...attachment, dataUrl: undefined }));
    const rest = { ...report, attachments, consoleLogs: undefined, networkRequests: undefined, breadcrumbs: undefined };
    return this.#size(rest, envelope) + 256; // Room for the field names and sizes added later.
  }

  #trim(report: BugReportEvent, envelope: EnvelopeFields | undefined): void {
    while (this.#size(report, envelope) > this.#config.maxPayloadSize) {
      const field = REMOVABLE.find((name) => report[name]?.length);
      if (!field) throw new RangeError("Bug report exceeds maxPayloadSize; upload large attachments before capture");
      report[field]?.shift();
    }
  }

  /** Builds the WatchFn envelope from the report and its captured context. */
  #envelope(report: BugReportEvent, captured: EnvelopeFields): WatchBugReportEvent {
    const context: Record<string, unknown> = { ...captured.context, ...this.#redactor.report({ env: report.environment, release: report.release }), url: report.url };
    const keepTimestamp = !this.#redactor.isSensitive("timestamp") && !this.#redactor.isSensitive("ts");
    const keepDuration = !this.#redactor.isSensitive("duration") && !this.#redactor.isSensitive("durationMs");
    const redacted = {
      device: report.deviceInfo,
      console: report.consoleLogs?.map(({ level, argumentCount, timestamp }) => ({ level, argumentCount, ts: keepTimestamp ? timestamp : undefined })),
      networkLogs: report.networkRequests?.map((request) => ({
        ...request,
        duration: keepDuration ? request.duration : undefined,
        durationMs: keepDuration ? request.duration : undefined,
      })),
      breadcrumbs: report.breadcrumbs,
      custom: report.metadata,
    };
    for (const [key, value] of Object.entries(redacted)) if (!this.#redactor.isSensitive(key)) context[key] = value;
    const { id, timestamp, user, title, description, steps, severity, tags, attachments, integration } = report;
    return {
      id,
      type: "bug_report",
      timestamp: new Date(timestamp).toISOString(),
      app: captured.app,
      user,
      sessionId: captured.sessionId,
      context,
      report: { title, description, steps, severity, tags },
      attachments,
      integration,
    };
  }

  async #deliver(transport: Transport, report: BugReportEvent, envelope: WatchBugReportEvent): Promise<BugReportEvent> {
    const sent = (receipt: Receipt): BugReportEvent => ({ ...report, ...(receipt?.integration ? { integration: receipt.integration } : {}), delivery: "sent" });
    try {
      return sent(await transport.send(envelope));
    } catch (error) {
      let { reason, resend } = error as SendFailure;
      const failure: CatchFnDeliveryError = new CatchFnDeliveryError(reason, report.id, async () => {
        // A refused report has left the queue: resending would then look like a success.
        if (!failure.retryable) throw reason;
        try {
          return sent(await resend());
        } catch (next) {
          if (next instanceof SendFailure) ({ reason, resend } = next);
          else reason = next;
          failure.retryable = !isTerminal(reason);
          throw reason;
        }
      });
      failure.retryable = !isTerminal(reason);
      throw failure;
    }
  }
}
