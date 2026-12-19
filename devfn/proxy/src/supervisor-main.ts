// The detached Caddy supervisor a DevFn activation starts: node supervisor-main.js <state directory>.
import path from "node:path";

import { CaddyProxyController } from "./index.js";
import { logSupervisorLineSync, runProxySupervisor } from "./supervision.js";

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
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    abortedBy = `Supervisor received ${signal} and stopped; Caddy was left running. Run devfn up to supervise it again.`;
    logSupervisorLineSync(stateDir, "supervisor received signal", { signal, pid: process.pid, ppid: process.ppid });
    abort.abort();
  });
}
process.on("SIGHUP", () => logSupervisorLineSync(stateDir, "supervisor ignored SIGHUP", { signal: "SIGHUP", pid: process.pid, ppid: process.ppid }));
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error) => {
    logSupervisorLineSync(stateDir, `supervisor stopped by ${event}`, { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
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
