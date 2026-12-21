// The detached Caddy supervisor a DevFn activation starts: node supervisor-main.js <state directory>.
import path from "node:path";

import { CaddyProxyController } from "./index.js";
import { logSupervisorLineSync, recordSupervisorCrashSync, runProxySupervisor } from "./supervision.js";

const stateDir = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
if (!stateDir) {
  process.stderr.write("usage: supervisor-main <state directory>\n");
  process.exit(2);
}
const abort = new AbortController();
let abortedBy: string | undefined;
// SIGTERM and SIGINT stop supervision and are recorded. SIGHUP is how a closing terminal or session reaches its processes: the
// supervisor outlives it, so previews survive, and logs that it was sent. SIGKILL cannot be caught; `devfn status` reports a
// supervisor that vanished without a recorded stop.
// Kept installed, so a repeated signal cannot kill the supervisor while it writes its stop record; the first signal is the reason.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    logSupervisorLineSync(stateDir, "supervisor received signal", { signal, pid: process.pid, ppid: process.ppid });
    if (abortedBy) return;
    abortedBy = `Supervisor received ${signal} and stopped. Check devfn status for Caddy. Run devfn restart to supervise it again.`;
    abort.abort();
  });
}
process.on("SIGHUP", () => logSupervisorLineSync(stateDir, "supervisor ignored SIGHUP", { signal: "SIGHUP", pid: process.pid, ppid: process.ppid }));
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error) => {
    let message = "unprintable error";
    let stack: string | undefined;
    try {
      message = String(error instanceof Error ? error.message : error);
      if (error instanceof Error && typeof error.stack === "string") stack = error.stack;
    } catch { /* keep the available error text */ }
    logSupervisorLineSync(stateDir, `supervisor stopped by ${event}`, { pid: process.pid, error: stack ?? message });
    recordSupervisorCrashSync(stateDir, message);
    process.exit(1);
  });
}
process.on("exit", (code) => logSupervisorLineSync(stateDir, "supervisor exiting", { pid: process.pid, code }));
const pollMs = Number(process.env.DEVFN_PROXY_SUPERVISOR_POLL_MS) || undefined;
const backoffBaseMs = Number(process.env.DEVFN_PROXY_SUPERVISOR_BACKOFF_MS) || undefined;
await runProxySupervisor(stateDir, {
  createController: (onCaddySpawned) => new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { supervise: false, onCaddySpawned }),
  ...(pollMs ? { pollMs } : {}), ...(backoffBaseMs ? { backoffBaseMs } : {}), signal: abort.signal,
  abortReason: () => abortedBy,
});
process.exit(0);
