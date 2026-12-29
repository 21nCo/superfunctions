import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ProcessSupervisor } from "@devfn/processes";
import { onTestFinished, vi } from "vitest";

const READY = "fixture connector is listening";

/**
 * Use an OS-assigned port in lifecycle tests that exercise connector promotion
 * and rollback. The real supervisor still launches and checks the child, using
 * the child's listening notification instead of handing it a released port.
 */
export async function useFixtureTunnelConnector(root: string, supervisor: ProcessSupervisor): Promise<string> {
  const script = path.join(root, "owned-connector.cjs");
  await writeFile(script, `
const http = require("node:http");
http.createServer((request, response) => {
  response.writeHead(request.url === "/ready" ? 200 : 404);
  response.end();
}).listen(0, "127.0.0.1", () => console.log(${JSON.stringify(READY)}));
`);

  const start = supervisor.start;
  const readinessLine = `(?:^|\\n)${READY}\\r?\\n`;
  const spy = vi.spyOn(supervisor, "start").mockImplementation(async function (this: ProcessSupervisor, input) {
    const health = input.spec.health;
    if (input.name !== "connector" || input.spec.command?.[1] !== script || health?.type !== "http") return await start.call(this, input);
    let logPath: string | undefined;
    try {
      return await start.call(this, { ...input,
        spec: { ...input.spec, health: { type: "log", pattern: readinessLine, ...(health.timeoutMs === undefined ? {} : { timeoutMs: health.timeoutMs }) } },
        onStarted: async (managed) => {
          logPath = managed.logPath;
          await input.onStarted?.(managed);
        },
      });
    } catch (error) {
      const log = logPath && await readFile(logPath, "utf8").catch(() => undefined);
      if (!log) throw error;
      throw new Error(`${error instanceof Error ? error.message : String(error)} Connector log: ${log.trim()}`, { cause: error });
    }
  });
  onTestFinished(() => { spy.mockRestore(); });
  return script;
}
