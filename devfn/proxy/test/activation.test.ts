import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

const scan = vi.hoisted(() => ({ unattributable: false }));
const faults = vi.hoisted(() => ({ ownerWrite: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile: typeof actual.writeFile = async (file, ...rest) => {
    if (faults.ownerWrite && String(file).endsWith("proxy-owner.json")) throw Object.assign(new Error("EACCES: owner record"), { code: "EACCES" });
    return await actual.writeFile(file, ...rest);
  };
  return { ...actual, default: { ...actual, writeFile }, writeFile };
});
vi.mock("@devfn/ports", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devfn/ports")>();
  return {
    ...actual,
    // A non-dumpable owner (setcap Caddy on Linux) is invisible to same-user
    // socket inspection even though inspection itself succeeds.
    scanListenerState: async (includeDocker?: boolean) => scan.unattributable
      ? { listeners: [], inspection: { tcp: true, udp: true, docker: false } }
      : await actual.scanListenerState(includeDocker),
  };
});

import { requestedProxySettings, isPortAvailable, withFileLock } from "@devfn/ports";
import { CaddyProxyController, proxyListenerPorts, registerDomain, type ProxyRoute } from "../src/index.js";
import { caddyAdminLockPath } from "../../test-support/shared-locks.mjs";

// Stands in for `caddy run`: its admin endpoint answers immediately, like
// Caddy's, and it confirms startup through --pingback only when told to.
// "pingback-open" echoes the nonce but keeps the connection open, as Caddy 2.10 does.
const fakeRun = `import { connect } from "node:net";
import dgram from "node:dgram";
import http from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
const pingback = process.argv[process.argv.indexOf("--pingback") + 1];
if (process.env.DEVFN_TEST_RUN_MODE === "slow-exit") {
  // Holds an HTTP/3-style UDP listener and takes a while to exit on SIGTERM.
  dgram.createSocket("udp4").bind(Number(process.env.DEVFN_TEST_UDP_PORT), "127.0.0.1", () => writeFileSync(process.env.DEVFN_TEST_PID_FILE, String(process.pid)));
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 800));
}
http.createServer((_request, response) => response.end(readFileSync(process.env.DEVFN_TEST_ADMIN_CONFIG, "utf8"))).listen(Number(process.env.DEVFN_PROXY_ADMIN_PORT), "127.0.0.1");
if (process.env.DEVFN_TEST_RUN_MODE === "exit-before-pingback") setTimeout(() => process.exit(1), 600);
else {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => { const socket = connect(Number(pingback.split(":").pop()), "127.0.0.1", () => process.env.DEVFN_TEST_RUN_MODE === "pingback-open" ? socket.write(Buffer.concat(chunks)) : socket.end(Buffer.concat(chunks))); });
  setInterval(() => undefined, 1000);
}
`;

let stateDir: string;
let toolsDir: string;
const { adminPort } = requestedProxySettings();
const originalEnv = { ...process.env };
const route = (instanceId: string, id = `${instanceId}-app`): Omit<ProxyRoute, "updatedAt"> =>
  ({ id, instanceId, hostname: `${id}.localhost`, targetHost: "127.0.0.1", targetPort: 4100, tls: "off" });

/** Whether the Caddy admin port is free within a bounded wait. */
async function adminPortReleased(): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await isPortAvailable(adminPort)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return await isPortAvailable(adminPort);
}

/** Stop the recorded owner, if any; resolves whether the admin port was released. */
async function stopOwner(): Promise<boolean> {
  let pid: number;
  try { ({ pid } = JSON.parse(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8")) as { pid: number }); }
  catch { return await adminPortReleased(); }
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* already exited */ } }
  return await adminPortReleased();
}

async function setUp(): Promise<void> {
  stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-activation-"));
  toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-activation-tools-"));
  await writeFile(path.join(toolsDir, "fake-run.mjs"), fakeRun);
  // Like Caddy's validate, fail when a configured certificate file is missing.
  await writeFile(path.join(toolsDir, "check-certs.mjs"), `import { existsSync, readFileSync } from "node:fs";
for (const match of readFileSync(process.argv[2], "utf8").matchAll(/tls ("[^"]*") ("[^"]*")/g)) {
  if (![match[1], match[2]].every((file) => existsSync(JSON.parse(file)))) process.exit(1);
}
`);
  // `caddy adapt` of the committed Caddyfile and the live admin config.
  await writeFile(path.join(toolsDir, "adapted.json"), JSON.stringify({ admin: { listen: `127.0.0.1:${adminPort}` } }));
  await writeFile(path.join(toolsDir, "admin.json"), JSON.stringify({ admin: { listen: `127.0.0.1:${adminPort}` } }));
  await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh
case "$1" in
  version|reload) exit 0;;
  validate) [ -z "$DEVFN_TEST_VALIDATE_CERTS" ] || exec "${process.execPath}" "${path.join(toolsDir, "check-certs.mjs")}" "$3"; exit 0;;
  adapt) cat "$DEVFN_TEST_ADAPTED"; exit 0;;
  run) exec "${process.execPath}" "${path.join(toolsDir, "fake-run.mjs")}" "$@";;
esac
exit 1
`, { mode: 0o700 });
  process.env.PATH = `${toolsDir}${path.delimiter}${originalEnv.PATH ?? ""}`;
  process.env.DEVFN_TEST_ADMIN_CONFIG = path.join(toolsDir, "admin.json");
  process.env.DEVFN_TEST_ADAPTED = path.join(toolsDir, "adapted.json");
}

async function tearDown(): Promise<void> {
  scan.unattributable = false;
  faults.ownerWrite = false;
  const released = await stopOwner();
  process.env = { ...originalEnv };
  await rm(stateDir, { recursive: true, force: true });
  await rm(toolsDir, { recursive: true, force: true });
  // A Caddy a fixture leaked would hold the admin port for the next one.
  expect(released).toBe(true);
}

function adminTest(name: string, body: () => Promise<void>): void {
  it(name, async () => await withFileLock(caddyAdminLockPath(), async () => {
    expect.hasAssertions();
    await setUp();
    try { await body(); } finally { await tearDown(); }
  }, { timeoutMs: 120_000 }), 150_000);
}

adminTest("does not commit a spawned Caddy whose admin answers but which exits before confirming its listeners", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "exit-before-pingback";
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true);
  await expect(proxy.upsert([route("fixture")])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
  await expect(access(path.join(stateDir, "proxy-routes.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(path.join(stateDir, "proxy-routes.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(path.join(stateDir, "proxy-owner.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

adminTest("commits a confirmed Caddy start and reports instance routes live only while its owner and listeners are", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  let accepting = true;
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => accepting);
  const activated = await proxy.upsert([route("fixture")]);
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(true);
  expect(await proxy.instanceRoutesLive("fixture", [{ ...activated[0], targetPort: 4101 }])).toBe(false);
  expect(await proxy.instanceRoutesLive("fixture", [])).toBe(false);
  expect(await proxy.instanceRoutesLive("unrouted", [])).toBe(true);
  accepting = false;
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(false);
  accepting = true;
  // Accepting sockets alone do not prove the owner still serves these routes:
  // its live configuration must still be the committed one.
  await writeFile(path.join(toolsDir, "admin.json"), JSON.stringify({ admin: { listen: `127.0.0.1:${adminPort}` }, apps: { http: { servers: {} } } }));
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(false);
  await writeFile(path.join(toolsDir, "admin.json"), JSON.stringify({ admin: { listen: `127.0.0.1:${adminPort}` } }));
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(true);
  await writeFile(path.join(stateDir, "Caddyfile"), "{\n}\n");
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(false);
  await stopOwner();
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(false);
});

adminTest("commits a confirmed Caddy start whose pingback connection stays open", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback-open";
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true);
  const started = Date.now();
  const activated = await proxy.upsert([route("fixture")]);
  expect(Date.now() - started).toBeLessThan(8_000);
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(true);
  await stopOwner();
});

adminTest("waits for a sibling's proxy transition before judging an instance's routes live", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  let liveConfigCommitted = true;
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true, async () => liveConfigCommitted);
  const activated = await proxy.upsert([route("fixture")]);
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(true);
  let check: Promise<boolean> | undefined;
  await withFileLock(path.join(stateDir, "proxy.lock"), async () => {
    // A sibling reloaded Caddy and has not yet renamed its committed files,
    // so the live configuration differs from the committed one.
    liveConfigCommitted = false;
    check = proxy.instanceRoutesLive("fixture", activated);
    await new Promise((resolve) => setTimeout(resolve, 300));
    liveConfigCommitted = true;
  });
  expect(await check).toBe(true);
});

adminTest("accepts an owner hidden from socket inspection only when its live admin config is DevFn's committed config", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  const { httpPort, httpsPort } = proxyListenerPorts();
  await new CaddyProxyController(stateDir, undefined, undefined, async () => true).upsert([route("fixture")]);
  scan.unattributable = true;
  const probed: number[] = [];
  const inspected = new CaddyProxyController(stateDir, undefined, undefined, async (port) => { probed.push(port); return true; });
  await expect(inspected.assertActivationReady([route("sibling")], "sibling")).resolves.toBeUndefined();
  // Only listeners of the committed TLS-off configuration count as owned;
  // HTTPS still has to be provably free.
  expect(probed).toContain(httpPort);
  expect(probed).not.toContain(httpsPort);
  probed.length = 0;
  await writeFile(path.join(toolsDir, "admin.json"), JSON.stringify({ admin: { listen: `127.0.0.1:${adminPort}` }, apps: { foreign: {} } }));
  await expect(inspected.assertActivationReady([route("sibling")], "sibling")).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
  expect(probed).toEqual([]);
});

adminTest("closes its startup confirmation listener when the owner record cannot be written", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  faults.ownerWrite = true;
  const createServer = net.createServer.bind(net);
  const servers: net.Server[] = [];
  const spy = vi.spyOn(net, "createServer").mockImplementation(((...args: Parameters<typeof net.createServer>) => {
    const server = createServer(...args);
    servers.push(server);
    return server;
  }) as typeof net.createServer);
  try {
    await expect(new CaddyProxyController(stateDir, undefined, undefined, async () => true).upsert([route("fixture")]))
      .rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
  } finally { spy.mockRestore(); }
  expect(servers.length).toBeGreaterThan(0);
  expect(servers.filter((server) => server.listening)).toEqual([]);
  await expect(access(path.join(stateDir, "proxy-routes.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await adminPortReleased()).toBe(true);
});

adminTest("returns a failed Caddy start only after the spawned Caddy and its listeners are gone", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "slow-exit";
  const pidFile = path.join(toolsDir, "caddy.pid");
  const udp = dgram.createSocket("udp4");
  const udpPort = await new Promise<number>((resolve) => udp.bind(0, "127.0.0.1", () => resolve(udp.address().port)));
  await new Promise<void>((resolve) => udp.close(() => resolve()));
  Object.assign(process.env, { DEVFN_TEST_PID_FILE: pidFile, DEVFN_TEST_UDP_PORT: String(udpPort) });
  // The confirmed Caddy never accepts on its listener, so the start fails.
  await expect(new CaddyProxyController(stateDir, undefined, undefined, async () => false).upsert([route("fixture")]))
    .rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
  const pid = Number(await readFile(pidFile, "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await isPortAvailable(udpPort, "udp", "127.0.0.1")).toBe(true);
  await expect(access(path.join(stateDir, "proxy-owner.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

adminTest("preflights a sibling against activated certificate snapshots after their source files are gone", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  process.env.DEVFN_TEST_VALIDATE_CERTS = "1";
  const sourceDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-activation-cert-"));
  try {
    const certificateFile = path.join(sourceDir, "source.crt.pem");
    const keyFile = path.join(sourceDir, "source.key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certificateFile,
      "-days", "1", "-subj", "/CN=a.dev.example.test", "-addext", "subjectAltName=DNS:a.dev.example.test"], { stdio: "ignore" });
    const resolve = (async () => [{ address: "127.0.0.1", family: 4 }]) as never;
    const registration = await registerDomain(stateDir, { domain: "dev.example.test", projectId: "fixture", repositoryIdentity: sourceDir,
      tls: "certificate", certificateFile, keyFile }, resolve);
    const proxy = new CaddyProxyController(stateDir, resolve, undefined, async () => true);
    await proxy.upsert([{ id: "a", instanceId: "a", hostname: "a.dev.example.test", targetHost: "127.0.0.1", targetPort: 4101, tls: "certificate",
      registeredDomain: registration.domain, projectId: "fixture", repositoryIdentity: registration.repositoryIdentity, certificateFile, keyFile }]);
    await rm(certificateFile);
    await rm(keyFile);
    // Socket inspection would also see unrelated host listeners; the owner is
    // verified through its live configuration instead.
    scan.unattributable = true;
    await expect(proxy.assertActivationReady([route("sibling")], "sibling")).resolves.toBeUndefined();
  } finally { await rm(sourceDir, { recursive: true, force: true }); }
});
