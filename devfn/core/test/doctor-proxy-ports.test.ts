import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

import { validateDevFnConfig } from "@devfn/config";
import { scanListenerState } from "@devfn/ports";
import { DevFnOrchestrator } from "../src/index.js";

const SETTINGS = ["DEVFN_PROXY_ADMIN_PORT", "DEVFN_PROXY_HTTP_PORT", "DEVFN_PROXY_HTTPS_PORT"] as const;
const original = Object.fromEntries(SETTINGS.map((key) => [key, process.env[key]]));
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const key of SETTINGS) if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  while (cleanups.length) await cleanups.pop()!();
});

const proxied = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
  processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 1000 } } },
  profiles: { default: { processes: ["app"], proxy: true } }, hostnames: { app: { target: "app" } } });
const plain = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
  processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 1000 } } },
  profiles: { default: { processes: ["app"] } } });

async function hold(): Promise<number> {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  return (server.address() as net.AddressInfo).port;
}

it("doctor reports foreign admin and listener port holders of a proxy profile, and nothing for a profile without a proxy", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "devfn-doctor-ports-"));
  cleanups.push(async () => { await rm(root, { recursive: true, force: true }); });
  const stateDir = path.join(root, "state");
  const [admin, http, https] = [await hold(), await hold(), await hold()];
  process.env.DEVFN_PROXY_ADMIN_PORT = String(admin);
  process.env.DEVFN_PROXY_HTTP_PORT = String(http);
  process.env.DEVFN_PROXY_HTTPS_PORT = String(https);
  const result = await new DevFnOrchestrator().doctor({ config: proxied, root, stateDir });
  expect(result.ok).toBe(false);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "DEVFN_PROXY_ADMIN_PORT_CONFLICT", severity: "error", details: expect.objectContaining({ port: admin, ...((await scanListenerState(false)).listeners.some((listener) => listener.port === admin && listener.pid === process.pid) ? { pid: process.pid } : {}) }) }));
  expect(result.diagnostics.filter((item) => item.code === "DEVFN_PROXY_LISTENER_PORT_CONFLICT").map((item) => (item.details as { port: number }).port).sort()).toEqual([http, https].sort());
  const without = await new DevFnOrchestrator().doctor({ config: plain, root, stateDir });
  expect(without.diagnostics.map((item) => item.code).filter((code) => code.startsWith("DEVFN_PROXY_"))).toEqual([]);
}, 60_000);
