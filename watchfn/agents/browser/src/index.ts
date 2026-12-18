import { parseBugIssueStatus, type BugIssueReference, type BrowserBugIssueStatus } from "./issue-status";
export { parseBugIssueStatus, type BugIssueReference, type BrowserBugIssueStatus } from "./issue-status";
import { onCLS, onFID, onLCP } from "./vitals";

export interface BrowserConfig {
  endpoint: string;
  /** Override when ingestion does not end in /ingest. Otherwise its mount prefix is retained. */
  issueStatusEndpoint?: string;
  projectId: string;
  sampleRate?: number;
  autoTrack?: boolean;
  apiKey?: string | (() => string);
  headers?: HeadersInit | (() => HeadersInit);
  maxQueueSize?: number;
  batchSize?: number;
  /** Additional attempts after the first request; defaults to two. */
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  onError?: (error: Error) => void;
}

export class BrowserDeliveryError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

export class BrowserDeliveryDiscardedError extends BrowserDeliveryError {
  constructor() { super("WatchFn pending delivery was discarded"); this.name = "BrowserDeliveryDiscardedError"; }
}

/** The server permanently refused a batch's content (HTTP 400, 409, 413 or 422).
 * Its events are removed so later deliveries continue; retrying cannot succeed. */
export class BrowserDeliveryRejectedError extends BrowserDeliveryError {
  constructor(status: number, readonly count: number) {
    super(`WatchFn ingestion rejected ${count} event(s) with HTTP ${status}`, status);
    this.name = "BrowserDeliveryRejectedError";
  }
}

const REJECTED_STATUSES = new Set([400, 409, 413, 422]);

interface QueuedEvent { readonly body: string; rejected?: BrowserDeliveryRejectedError; acknowledged?: boolean }

function assertDeliveryActive(signal: AbortSignal): void {
  if (signal.aborted) throw new BrowserDeliveryDiscardedError();
}

/** Race even transports that ignore AbortSignal; always detach the listener. */
async function untilDiscarded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const discarded = new Promise<never>((_, reject) => {
    abort = () => reject(new BrowserDeliveryDiscardedError());
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([operation, discarded]); }
  finally { signal.removeEventListener("abort", abort); }
}

export class BrowserClient {
  private readonly config: BrowserConfig;
  private readonly queue: QueuedEvent[] = [];
  private pending?: Promise<void>;
  private closed = false;
  private deliveryGeneration = new AbortController();
  private discarded = 0;
  private rejected = 0;
  private readonly statusReadCancels = new Set<() => void>();
  private readonly disposers: Array<() => void> = [];

  constructor(config: BrowserConfig) {
    this.config = { maxQueueSize: 1000, batchSize: 100, retries: 2, retryDelayMs: 250,
      timeoutMs: 10000, sampleRate: 1, ...config };
    for (const [key, min, max] of [["maxQueueSize", 1, 100000], ["batchSize", 1, 500],
      ["retries", 0, 10], ["retryDelayMs", 0, 60000], ["timeoutMs", 1, 300000]] as const) {
      const value = this.config[key]!;
      if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`Invalid ${key}`);
    }
    if (!Number.isFinite(this.config.sampleRate) || this.config.sampleRate! < 0 || this.config.sampleRate! > 1) {
      throw new RangeError("Invalid sampleRate");
    }
    if (config.autoTrack !== false) this.initRUM();
  }

  get pendingCount(): number { return this.queue.length; }
  get discardedCount(): number { return this.discarded; }
  /** Cumulative events removed because the server permanently rejected their batch. */
  get rejectedCount(): number { return this.rejected; }

  /** Forget pending delivery and cancel owned work. Already handed-off requests cannot be retracted. */
  discardPending(): number {
    const count = this.queue.length;
    this.queue.length = 0;
    this.discarded += count;
    const previous = this.deliveryGeneration;
    this.deliveryGeneration = new AbortController();
    this.pending = undefined;
    previous.abort();
    return count;
  }

  /** One bounded authenticated read; does not enqueue, retry or mutate report delivery. */
  async readBugIssueStatus(reference: BugIssueReference, options: { signal?: AbortSignal } = {}): Promise<BrowserBugIssueStatus | null> {
    if (this.closed) throw new Error("WatchFn browser client is closed");
    if (!reference || typeof reference.app !== "string" || !reference.app.trim() || reference.app.length > 200 || typeof reference.reportId !== "string" || !reference.reportId.trim() || reference.reportId.length > 256) throw new TypeError("Invalid bug reference");
    const expected = Object.freeze({ app: reference.app, reportId: reference.reportId });
    const endpoint = new URL(this.config.issueStatusEndpoint ?? this.config.endpoint, typeof location === "undefined" ? undefined : location.href);
    if (!this.config.issueStatusEndpoint) {
      if (!endpoint.pathname.endsWith("/ingest") || endpoint.search || endpoint.hash) throw new TypeError("Configure issueStatusEndpoint for a noncanonical ingestion endpoint");
      endpoint.pathname = endpoint.pathname.slice(0, -"/ingest".length) + "/issues/status";
    }
    if (!["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) throw new TypeError("Invalid issue status endpoint");
    const controller = new AbortController();
    let rejectAbort!: (reason: unknown) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abort = () => { controller.abort(); rejectAbort(new BrowserDeliveryError("Issue status read canceled")); };
    this.statusReadCancels.add(abort);
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { controller.abort(); rejectAbort(new BrowserDeliveryError("Issue status read timed out")); }, this.config.timeoutMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    if (options.signal?.aborted) abort();
    try {
      return await Promise.race([aborted, (async () => {
        if (controller.signal.aborted) throw new BrowserDeliveryError("Issue status read canceled");
        const headers = new Headers(typeof this.config.headers === "function" ? this.config.headers() : this.config.headers);
        headers.set("Content-Type", "application/json");
        const key = typeof this.config.apiKey === "function" ? this.config.apiKey() : this.config.apiKey;
        if (key) headers.set("Authorization", `Bearer ${key}`);
        const response = await fetch(endpoint.href, { method: "POST", headers, body: JSON.stringify(expected), signal: controller.signal, redirect: "error" });
        if (controller.signal.aborted) { void response.body?.cancel().catch(() => {}); throw new BrowserDeliveryError("Issue status read canceled"); }
        if (response.status === 404) { void response.body?.cancel().catch(() => {}); return null; }
        if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new BrowserDeliveryError(`Issue status returned HTTP ${response.status}`, response.status); }
        if (!response.body || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) { void response.body?.cancel().catch(() => {}); throw new Error("Invalid issue status response"); }
        reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0; let reads = 0;
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.byteLength; reads++; if (size > 16384 || reads > 16384) throw new Error("Issue status response too large"); chunks.push(value);
        }
        const bytes = new Uint8Array(size); let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        return parseBugIssueStatus(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), expected);
      })()]);
    } finally {
      clearTimeout(timer); this.statusReadCancels.delete(abort); options.signal?.removeEventListener("abort", abort);
      controller.abort(); if (reader) void reader.cancel().catch(() => {});
    }
  }

  private initRUM() {
    const track = (metric: any) => { if (!this.closed) this.collect("web_vital", metric); };
    this.disposers.push(onCLS(track), onFID(track), onLCP(track));
    if (typeof window !== "undefined") {
      this.collect("page_view", { path: window.location.pathname, referrer: document.referrer, title: document.title });
    }
  }

  private collect(name: string, properties: any) {
    try { this.track(name, properties); } catch (error) { this.report(error); }
  }

  private report(error: unknown) {
    try {
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (this.config.onError) this.config.onError(normalized);
      else console.error("WatchFn: Failed to send events", normalized);
    } catch { /* Error reporting must not affect retained delivery state. */ }
  }

  track(name: string, properties: any = {}): void {
    if (this.closed) throw new Error("WatchFn browser client is closed");
    if (typeof window === "undefined") return;
    if (!name.trim()) throw new TypeError("Event name is required");
    if (Math.random() >= this.config.sampleRate!) return;
    this.enqueue({ type: "track", name, properties, timestamp: new Date().toISOString(),
      projectId: this.config.projectId, url: window.location.href, userAgent: navigator.userAgent });
    // The shared promise is also available to callers through flush(). Automatic
    // errors are surfaced without creating an unhandled rejection or retry loop.
    if (!this.pending) void this.flush().catch(error => { if (!(error instanceof BrowserDeliveryRejectedError)) this.report(error); });
  }

  /** Deliver a canonical envelope unchanged, independent of DOM availability and RUM sampling.
   * Transient failures remain queued for an explicit flush/close retry; a permanent
   * server rejection of this event's batch rejects with BrowserDeliveryRejectedError. */
  async capture(event: Record<string, unknown>): Promise<void> {
    const signal = this.deliveryGeneration.signal;
    const entry = this.enqueue(event);
    // A capture can arrive as a previous drain is settling. Join that drain,
    // then start another if this snapshot has not yet been acknowledged.
    for (;;) {
      try { await this.flush(); }
      catch (error) {
        assertDeliveryActive(signal);
        if (entry.rejected) throw entry.rejected;
        if (this.queue.includes(entry)) throw error;
        return; // This event was acknowledged; a later batch failed.
      }
      assertDeliveryActive(signal);
      if (entry.rejected) throw entry.rejected;
      if (!this.queue.includes(entry)) return;
    }
  }

  private enqueue(event: Record<string, unknown>): QueuedEvent {
    const signal = this.deliveryGeneration.signal;
    if (this.closed) throw new Error("WatchFn browser client is closed");
    if (!event || typeof event !== "object" || Array.isArray(event)) throw new TypeError("Event must be an object");
    if (this.queue.length >= this.config.maxQueueSize!) throw new Error("WatchFn event queue is full");
    const serialized = JSON.stringify(event);
    if (typeof serialized !== "string" || !serialized.startsWith("{")) throw new TypeError("Event must serialize to an object");
    if (new TextEncoder().encode(serialized).byteLength > 64 * 1024) throw new RangeError("WatchFn event exceeds 64 KiB");
    // Serialization invokes user getters/toJSON, which may reenter this client.
    // Admit only into the generation and state that began this operation.
    assertDeliveryActive(signal);
    if (this.closed) throw new Error("WatchFn browser client is closed");
    if (this.queue.length >= this.config.maxQueueSize!) throw new Error("WatchFn event queue is full");
    const entry: QueuedEvent = { body: serialized };
    this.queue.push(entry);
    return entry;
  }

  /** Join the current delivery attempt. Failed events stay queued for a later call. */
  flush(): Promise<void> {
    if (this.pending) return this.pending;
    const signal = this.deliveryGeneration.signal;
    const operation = Promise.resolve().then(() => { assertDeliveryActive(signal); return this.drain(signal); });
    const pending = operation.finally(() => { if (this.pending === pending) this.pending = undefined; });
    this.pending = pending;
    return pending;
  }

  /** Stop collection and await delivery. After failure, close/flush can be retried. */
  close(): Promise<void> {
    this.closed = true;
    for (const cancel of this.statusReadCancels) cancel();
    for (const dispose of this.disposers.splice(0)) dispose();
    return this.flush();
  }

  private async drain(signal: AbortSignal): Promise<void> {
    assertDeliveryActive(signal);
    let rejection: BrowserDeliveryRejectedError | undefined;
    while (this.queue.length) {
      // Bound both count and bytes for the ingestion endpoint's 8 MiB limit.
      const batch: QueuedEvent[] = [];
      let bytes = 2;
      for (const event of this.queue.slice(0, this.config.batchSize)) {
        const size = new TextEncoder().encode(event.body).byteLength + (batch.length ? 1 : 0);
        if (bytes + size > 1024 * 1024) break;
        batch.push(event); bytes += size;
      }
      try {
        rejection = (await this.deliverIsolating(batch, signal)) ?? rejection;
      } finally {
        // Settled events leave the queue even when a later part of the batch
        // failed transiently; that remainder stays queued for a later retry.
        for (let index = this.queue.length - 1; index >= 0; index--) {
          const event = this.queue[index];
          if (batch.includes(event) && (event.acknowledged || event.rejected)) this.queue.splice(index, 1);
        }
      }
      assertDeliveryActive(signal);
    }
    if (rejection) throw rejection;
  }

  /**
   * The server refuses a whole batch for one invalid or conflicting event. A
   * permanent refusal is bisected so only the events refused on their own are
   * rejected; their co-batched valid events are still delivered.
   */
  private async deliverIsolating(batch: QueuedEvent[], signal: AbortSignal): Promise<BrowserDeliveryRejectedError | undefined> {
    try {
      await this.deliver(`[${batch.map(event => event.body).join(",")}]`, signal);
    } catch (error) {
      assertDeliveryActive(signal);
      if (!(error instanceof BrowserDeliveryError) || error.status === undefined || !REJECTED_STATUSES.has(error.status)) throw error;
      if (batch.length > 1) {
        const middle = Math.ceil(batch.length / 2);
        const first = await this.deliverIsolating(batch.slice(0, middle), signal);
        const second = await this.deliverIsolating(batch.slice(middle), signal);
        return first ?? second;
      }
      // A permanently refused event must not block every later event at the head.
      const rejected = new BrowserDeliveryRejectedError(error.status, 1);
      batch[0].rejected = rejected;
      this.rejected += 1;
      // Report here too: the drain may be owned by a capture whose own event
      // was acknowledged, so its caller would not observe this rejection.
      this.report(rejected);
      return rejected;
    }
    assertDeliveryActive(signal);
    for (const event of batch) event.acknowledged = true;
    return undefined;
  }

  private async deliver(body: string, signal: AbortSignal): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      assertDeliveryActive(signal);
      let failure: unknown;
      let retryable = true;
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const headers = new Headers(typeof this.config.headers === "function" ? this.config.headers() : this.config.headers);
        headers.set("Content-Type", "application/json");
        const key = typeof this.config.apiKey === "function" ? this.config.apiKey() : this.config.apiKey;
        if (key) headers.set("Authorization", `Bearer ${key}`);
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new BrowserDeliveryError("WatchFn delivery timed out"));
          }, this.config.timeoutMs);
        });
        // keepalive is intentionally omitted: browser aggregate keepalive quotas
        // can reject batches above 64 KiB before they reach the endpoint.
        assertDeliveryActive(signal);
        // A redirect (for example to a login page answering 200) is never an
        // acknowledgment: refuse it so the events stay queued.
        const request = fetch(this.config.endpoint, {
          method: "POST", headers, body, signal: controller.signal, redirect: "error",
        }).then(response => {
          if (signal.aborted) void response.body?.cancel().catch(() => {});
          return response;
        });
        const response = await untilDiscarded(Promise.race([request, timeout]), signal);
        assertDeliveryActive(signal);
        void response.body?.cancel().catch(() => {});
        if (response.redirected) {
          retryable = false;
          failure = new BrowserDeliveryError("WatchFn ingestion was redirected; events remain queued");
        } else if (response.ok) return;
        else {
          retryable = response.status === 408 || response.status === 429 || response.status >= 500;
          failure = new BrowserDeliveryError(`WatchFn ingestion returned HTTP ${response.status}`, response.status);
        }
      } catch (error) { failure = error; }
      finally { if (timer !== undefined) clearTimeout(timer); signal.removeEventListener("abort", abort); }
      assertDeliveryActive(signal);
      if (!retryable || attempt >= this.config.retries!) throw failure;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await untilDiscarded(new Promise<void>(resolve => {
          retryTimer = setTimeout(resolve, Math.min(this.config.retryDelayMs! * 2 ** attempt, 60000));
        }), signal);
      } finally { if (retryTimer !== undefined) clearTimeout(retryTimer); }
    }
  }
}

export function init(config: BrowserConfig) { return new BrowserClient(config); }
