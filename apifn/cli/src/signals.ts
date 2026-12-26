import { setTimeout as delay } from "node:timers/promises";

/**
 * Signal ownership for the standalone `apifn` binary. The library (runCli, runCheckCommand and the
 * publisher) never installs, inspects, removes or raises a process signal listener: an embedding
 * host keeps its own handling, and cancellation reaches `apifn check` only as an AbortSignal.
 */

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const OUTPUTS = [process.stderr, process.stdout];
const ignoreError = () => {};

/** What the binary passes to the run: the abort signal and the reports that hand it the signals. */
export interface SignalOwner {
  signal: AbortSignal;
  /** `apifn check`: true while it writes files it must roll back. */
  onPublishing: (publishing: boolean) => void;
  /**
   * `apifn mcp`: true from before it starts its loader until it has stopped, so a signal stops the
   * loader (disconnect, SIGTERM, SIGKILL after a grace) and closes the HTTP server first.
   */
  onMcpRunning: (running: boolean) => void;
}

/**
 * Runs `run`, owning SIGINT, SIGTERM and SIGHUP while it says it needs them: `apifn check` from the
 * moment it starts writing files (`onPublishing`), `apifn mcp` for its whole run (`onMcpRunning`).
 * Before that no listener is installed, so a signal keeps its default action (for check, even if a
 * router never settles; every other command never asks). While owned, a signal aborts the run;
 * once it has settled (the abort rolled back what check wrote, or stopped mcp's
 * loader and server), the listeners are removed and the first signal is raised again, so the process still
 * ends by that signal. After ownership ends (check's commit) a signal keeps its default action at once.
 */
export async function withSignalAbort(run: (owner: SignalOwner) => Promise<number>): Promise<number> {
  const controller = new AbortController();
  let owned = false;
  let received: NodeJS.Signals | undefined;
  const release = () => {
    for (const signal of SIGNALS) process.removeListener(signal, onSignal);
    for (const stream of OUTPUTS) stream.removeListener("error", ignoreError);
  };
  function onSignal(signal: NodeJS.Signals): void {
    if (controller.signal.aborted) return;
    received ??= signal;
    if (owned) {
      // A reader that closes its pipe during the stop must not turn this signal into a crash.
      for (const stream of OUTPUTS) stream.on("error", ignoreError);
      controller.abort(signal);
      return;
    }
    release();
    process.kill(process.pid, signal);
  }
  let installed = false;
  const own = (value: boolean) => {
    owned = value;
    if (!value || installed) return;
    installed = true;
    for (const signal of SIGNALS) process.on(signal, onSignal);
  };
  try {
    return await run({ signal: controller.signal, onPublishing: own, onMcpRunning: own });
  } finally {
    // A signal raised during the run's last synchronous steps reaches the listener first.
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    if (controller.signal.aborted) {
      const writes = OUTPUTS.map((stream) =>
        stream.writableLength === 0 ? undefined : new Promise<void>((resolve) => stream.write("", () => resolve()))
      );
      await Promise.race([Promise.all(writes), delay(2_000, undefined, { ref: false })]);
    }
    release();
    if (controller.signal.aborted && received !== undefined) process.kill(process.pid, received);
  }
}
