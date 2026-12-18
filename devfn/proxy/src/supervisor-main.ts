// The detached Caddy supervisor a DevFn activation starts: node supervisor-main.js <state directory>.
import { CaddyProxyController } from "./index.js";
import { runProxySupervisor } from "./supervision.js";

const stateDir = process.argv[2];
if (!stateDir) {
  process.stderr.write("usage: supervisor-main <state directory>\n");
  process.exit(2);
}
const abort = new AbortController();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, () => abort.abort());
const pollMs = Number(process.env.DEVFN_PROXY_SUPERVISOR_POLL_MS) || undefined;
const backoffBaseMs = Number(process.env.DEVFN_PROXY_SUPERVISOR_BACKOFF_MS) || undefined;
await runProxySupervisor(stateDir, {
  createController: (onCaddyStarted) => new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { supervise: false, onCaddyStarted }),
  ...(pollMs ? { pollMs } : {}), ...(backoffBaseMs ? { backoffBaseMs } : {}), signal: abort.signal,
});
process.exit(0);
