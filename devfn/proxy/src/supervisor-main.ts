// The detached Caddy supervisor a DevFn activation starts: node supervisor-main.js <state directory>.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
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
/** Mark this supervisor's own record stopped by a crash, so `devfn status` names it instead of guessing a SIGKILL. */
function errorText(error: unknown): string {
  try { return error instanceof Error ? error.message : String(error); } catch { return "unprintable error"; }
}
function recordCrash(error: unknown): void {
  try {
    const file = path.join(stateDir!, "proxy-supervisor.json");
    const record = JSON.parse(readFileSync(file, "utf8")) as { pid?: number };
    if (record.pid !== process.pid) return;
    const temp = `${file}.${process.pid}.crash.tmp`;
    writeFileSync(temp, `${JSON.stringify({ ...record, state: "stopped", reason: `Supervisor crashed: ${errorText(error)}. See caddy.log. Run devfn restart.`, updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch { /* best effort */ }
}
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error) => {
    let text = "unprintable error";
    try { text = error instanceof Error ? (error.stack ?? error.message) : String(error); } catch { /* keep the fallback */ }
    logSupervisorLineSync(stateDir, `supervisor stopped by ${event}`, { pid: process.pid, error: text });
    recordCrash(error);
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
