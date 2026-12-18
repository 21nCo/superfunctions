import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

import { validateDevFnConfig } from "@devfn/config";
import { allocateEphemeralPort } from "@devfn/ports";
import { DevFnOrchestrator } from "../src/index.js";

const ANCHOR_ENV = "DEVFN_FORWARD_ANCHOR_FILE";
const originalAnchor = process.env[ANCHOR_ENV];
const SETTINGS = ["DEVFN_PROXY_ADMIN_PORT", "DEVFN_PROXY_HTTP_PORT", "DEVFN_PROXY_HTTPS_PORT"] as const;
const original = Object.fromEntries(SETTINGS.map((key) => [key, process.env[key]]));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  if (originalAnchor === undefined) delete process.env[ANCHOR_ENV]; else process.env[ANCHOR_ENV] = originalAnchor;
  for (const key of SETTINGS) if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  while (cleanups.length) await cleanups.pop()!();
});

const profile = (hostnames: Record<string, unknown>) => validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { app: {} },
  processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 1000 } } },
  profiles: { default: { processes: ["app"], proxy: true } }, hostnames });

async function environment(holdHttps: boolean) {
  const root = await mkdtemp(path.join(tmpdir(), "devfn-doctor-routes-"));
  cleanups.push(async () => { await rm(root, { recursive: true, force: true }); });
  const [admin, http, https] = [await allocateEphemeralPort(), await allocateEphemeralPort(), await allocateEphemeralPort()];
  Object.assign(process.env, { DEVFN_PROXY_ADMIN_PORT: String(admin), DEVFN_PROXY_HTTP_PORT: String(http), DEVFN_PROXY_HTTPS_PORT: String(https) });
  if (holdHttps) {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(https, "127.0.0.1", resolve));
    cleanups.push(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  }
  return { root, stateDir: path.join(root, "state"), https };
}

it("reports the HTTPS listener as free or foreign, route names, and certificates it cannot inspect, without changing anything", async () => {
  const free = await environment(false);
  const config = profile({ app: { target: "app", tls: "internal" } });
  const freeResult = await new DevFnOrchestrator().doctor({ config, root: free.root, stateDir: free.stateDir });
  expect(freeResult.diagnostics).toContainEqual(expect.objectContaining({ code: "DEVFN_PROXY_HTTPS_LISTENER", severity: "info", details: expect.objectContaining({ port: free.https, state: "free" }) }));
  expect(freeResult.diagnostics.filter((item) => item.code.startsWith("DEVFN_ROUTE_DNS_"))).toHaveLength(1);
  // Nothing serves the route yet, so its certificate cannot be inspected; the check says why instead of passing.
  expect(freeResult.diagnostics).toContainEqual(expect.objectContaining({ code: "DEVFN_ROUTE_CERTIFICATE_UNAVAILABLE", severity: "warning", message: expect.stringContaining("not active") }));

  const foreign = await environment(true);
  const foreignResult = await new DevFnOrchestrator().doctor({ config, root: foreign.root, stateDir: foreign.stateDir });
  expect(foreignResult.ok).toBe(false);
  expect(foreignResult.diagnostics).toContainEqual(expect.objectContaining({ code: "DEVFN_PROXY_LISTENER_PORT_CONFLICT", severity: "error" }));
  expect(foreignResult.diagnostics).toContainEqual(expect.objectContaining({ code: "DEVFN_PROXY_HTTPS_LISTENER", details: expect.objectContaining({ port: foreign.https, state: expect.stringMatching(/^(foreign|unverifiable)$/) }) }));
}, 60_000);

it("skips certificate inspection for plain-HTTP routes and reports a route that cannot be resolved", async () => {
  const { root, stateDir } = await environment(false);
  const plain = await new DevFnOrchestrator().doctor({ config: profile({ app: { target: "app" } }), root, stateDir });
  expect(plain.diagnostics.some((item) => item.code.startsWith("DEVFN_ROUTE_CERTIFICATE_"))).toBe(false);
  const unregistered = await new DevFnOrchestrator().doctor({ config: profile({ app: { target: "app", domain: "example.test" } }), root, stateDir });
  expect(unregistered.ok).toBe(false);
  expect(unregistered.diagnostics).toContainEqual(expect.objectContaining({ code: "DEVFN_ROUTE_UNRESOLVED", severity: "error", message: expect.stringContaining("not registered") }));
}, 60_000);

it("says the forward target port is not usable directly while the 443 forward is installed", async () => {
  const { root, stateDir, https } = await environment(false);
  const config = profile({ app: { target: "app", tls: "internal" } });
  const before = await new DevFnOrchestrator().doctor({ config, root, stateDir });
  expect(before.diagnostics.some((item) => item.code === "DEVFN_PROXY_FORWARD_TARGET_UNUSABLE")).toBe(false);
  const anchor = path.join(root, "anchor");
  await writeFile(anchor, `rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port ${https}\n`);
  process.env[ANCHOR_ENV] = anchor;
  const after = await new DevFnOrchestrator().doctor({ config, root, stateDir });
  expect(after.diagnostics).toContainEqual(expect.objectContaining({ code: "DEVFN_PROXY_FORWARD_TARGET_UNUSABLE", severity: "info", message: expect.stringContaining("use the 443 address") }));
}, 60_000);
