import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { validateDevFnConfig } from "@devfn/config";
import type { PortAllocation } from "@devfn/ports";
import type { ProxyRoute } from "@devfn/proxy";
import { resolveAllocationUrls } from "../src/index.js";
import { routeCheckTargets } from "../src/route-health.js";

const ENV = "DEVFN_FORWARD_ANCHOR_FILE";
const original = process.env[ENV];
let dir = "";
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "devfn-forward-ports-")); });
afterEach(async () => {
  if (original === undefined) delete process.env[ENV]; else process.env[ENV] = original;
  await rm(dir, { recursive: true, force: true });
});

async function installForward(port: number): Promise<void> {
  const file = path.join(dir, "anchor");
  await writeFile(file, `rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port ${port}\n`);
  process.env[ENV] = file;
}

const route = { id: "i:web", instanceId: "i", hostname: "web.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "internal" } as ProxyRoute;
const allocation = { service: "web", protocol: "tcp", port: 4100 } as PortAllocation;
const ports = { httpPort: 8080, httpsPort: 8443 };
const config = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { web: {} },
  processes: { web: { adapter: "command", command: ["node", "server.mjs"], ports: ["web"], health: { type: "http", port: "web", timeoutMs: 1000 } } },
  profiles: { default: { processes: ["web"], proxy: true } }, hostnames: { web: { target: "web", tls: "internal", health: {} } } });

it("emits the 443 address, not the listener port, while the forward is installed", async () => {
  expect(resolveAllocationUrls([allocation], [route], new Set(), {}, ports).web).toBe("https://web.localhost:8443");
  await installForward(8443);
  expect(resolveAllocationUrls([allocation], [route], new Set(), {}, ports).web).toBe("https://web.localhost");
});

it("keeps the listener port when the forward targets another port", async () => {
  await installForward(9443);
  expect(resolveAllocationUrls([allocation], [route], new Set(), {}, ports).web).toBe("https://web.localhost:8443");
});

it("probes routes at 443 and never at the forward target while the forward is installed", async () => {
  const check = () => routeCheckTargets(config, "default", "i", [route], ports)[0].probe;
  expect(check().httpsPort).toBe(8443);
  await installForward(8443);
  expect(check().httpsPort).toBe(443);
  expect(check().httpPort).toBe(8080);
});
