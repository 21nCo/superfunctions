import { parseBugIssueStatus } from "@watchfn/browser";
import type { BrowserBugIssueStatus, BugIssueReference, IssueStatusConfig } from "./types.js";

export interface PollOptions {
  signal?: AbortSignal;
  /** Called with every status read; null while WatchFn does not know the report. */
  onStatus?: (status: BrowserBugIssueStatus | null) => void;
}

export function checkIssueStatusConfig(config: IssueStatusConfig | undefined): void {
  if (config === undefined) return;
  if (typeof config !== "object" || config === null || Array.isArray(config) ||
      !["undefined", "boolean"].includes(typeof config.enabled) || !["undefined", "function"].includes(typeof config.read)) {
    throw new TypeError("Invalid issueStatus configuration");
  }
  for (const [key, min, max] of [["maxAttempts", 1, 30], ["intervalMs", 100, 10_000], ["timeoutMs", 10, 60_000]] as const) {
    const value = config[key];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) throw new RangeError(`Invalid issueStatus ${key}`);
  }
}

/**
 * Reads the status until it is final, the attempts run out (then the last
 * status is returned), the time is up or a signal aborts. The last two reject
 * at once, also when `read` ignores its signal.
 */
export async function pollStatus(
  read: NonNullable<IssueStatusConfig["read"]>,
  reference: BugIssueReference,
  { maxAttempts = 10, intervalMs = 1000, timeoutMs = 15_000 }: IssueStatusConfig,
  { signal, onStatus }: PollOptions,
  stopped: AbortSignal
): Promise<BrowserBugIssueStatus | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let end!: (reason: unknown) => void;
  const ended = new Promise<never>((_, reject) => {
    end = (reason) => {
      reject(reason);
      controller.abort();
    };
  });
  const cancel = () => end(new Error("Issue status polling canceled"));
  const deadline = setTimeout(() => end(new Error("Issue status polling timed out")), timeoutMs);
  const signals = [signal, stopped];
  for (const each of signals) each?.addEventListener("abort", cancel, { once: true });

  const poll = async () => {
    for (let attempt = 1; ; attempt += 1) {
      const value = await read({ ...reference }, { signal: controller.signal });
      if (controller.signal.aborted) return null; // `ended` already rejected.
      const status = value === null ? null : parseBugIssueStatus(value, reference);
      if (onStatus) {
        void Promise.resolve(onStatus(status && { ...status })).catch((reason: unknown) => {
          if (!controller.signal.aborted) end(reason);
        });
      }
      if (status?.state === "linked" || status?.state === "reconciliation" || attempt >= maxAttempts) {
        // Give an already-rejected observer a turn without waiting for one that is still pending.
        if (onStatus) await Promise.resolve();
        return status;
      }
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, intervalMs);
      });
    }
  };
  try {
    if (signals.some((each) => each?.aborted)) cancel();
    return await Promise.race([ended, controller.signal.aborted ? ended : poll()]);
  } finally {
    clearTimeout(deadline);
    clearTimeout(timer);
    for (const each of signals) each?.removeEventListener("abort", cancel);
    controller.abort();
  }
}
