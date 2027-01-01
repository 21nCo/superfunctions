import type { BugReportEvent } from "./types.js";

function deliveryMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Bug report delivery failed";
}

/** A prepared report that was not delivered. `retry()` resends it with the same ID and content. */
export class CatchFnDeliveryError extends Error {
  readonly reportId: string;
  /** False once resending cannot succeed: the report was refused or discarded, or its outcome is unknown. */
  retryable = true;
  readonly #deliver: () => Promise<BugReportEvent>;
  #active?: Promise<BugReportEvent>;
  #delivered?: BugReportEvent;

  constructor(cause: unknown, reportId: string, deliver: () => Promise<BugReportEvent>) {
    super(deliveryMessage(cause), { cause });
    this.name = "CatchFnDeliveryError";
    this.reportId = reportId;
    this.#deliver = deliver;
  }

  /** The HTTP status of the latest failed attempt, if WatchFn answered. */
  get status(): number | undefined {
    const status = (this.cause as { status?: unknown } | null | undefined)?.status;
    return typeof status === "number" ? status : undefined;
  }

  /** Concurrent calls share one attempt, and a delivered report is not sent again. */
  retry(): Promise<BugReportEvent> {
    if (this.#delivered) return Promise.resolve(this.#delivered);
    this.#active ??= Promise.resolve().then(() => this.#deliver())
      .then((report) => (this.#delivered = report))
      .catch((cause: unknown) => {
        this.cause = cause;
        this.message = deliveryMessage(cause);
        throw this;
      })
      .finally(() => {
        this.#active = undefined;
      });
    return this.#active;
  }
}

/** WatchFn refused some queued report while this one waited, so whether this one was stored is unknown. */
export class UnknownDeliveryOutcomeError extends Error {
  constructor() {
    super("WatchFn refused a pending report while this report was queued; its delivery outcome is unknown. Submit it again if it is missing.");
    this.name = "UnknownDeliveryOutcomeError";
  }
}
