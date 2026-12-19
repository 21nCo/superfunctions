import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requestedProxySettings, parsePersistedProxyRoutes, withFileLock } from "@devfn/ports";
import { processBirthSignature } from "@devfn/processes";
import { CaddyProxyController, proxyOwnerStatus, renderCaddyfile, UPSTREAM_DIAL_RETRY, UPSTREAM_MAX_CONNECTIONS, type ProxyRoute } from "../src/index.js";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";
import { caddyAdminLockPath } from "../../test-support/shared-locks.mjs";

// Removed after each test, whether it passes, fails or times out.
const tempDir = temporaryDirectories(afterEach);

const withCaddyAdminPort = async <T>(action: () => Promise<T>): Promise<T> =>
  await withFileLock(caddyAdminLockPath(), action, { timeoutMs: 120_000 });

/**
 * A state directory owned by this live process, with a Caddy command stub
 * that accepts every command first on PATH and logs its subcommand for
 * caddyCalls(). cleanup() restores PATH and removes both directories.
 */
async function stubbedCaddyState(prefix: string): Promise<{ stateDir: string; cleanup: () => Promise<void>; caddyCalls: () => Promise<string[]> }> {
  const stateDir = await mkdtemp(path.join(tmpdir(), prefix));
  const toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-tools-"));
  const originalPath = process.env.PATH;
  const birthSignature = await processBirthSignature(process.pid);
  if (!birthSignature) throw new Error("Test process has no birth signature.");
  await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature, ports: requestedProxySettings() }));
  const calls = path.join(toolsDir, "calls.log");
  await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh\necho "$1" >> '${calls}'\nexit 0\n`, { mode: 0o700 });
  process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
  return {
    stateDir,
    caddyCalls: async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean),
    cleanup: async () => {
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
      await rm(stateDir, { recursive: true, force: true });
      await rm(toolsDir, { recursive: true, force: true });
    },
  };
}

// A resolver that fails every lookup with ENOTFOUND, independent of the host's DNS.
const unresolvable = (async () => { throw Object.assign(new Error("not found"), { code: "ENOTFOUND" }); }) as never;

/** The reverse_proxy block a dev-server route renders: a per-upstream connection cap and bounded dial retry. */
const guardedProxy = (target: string, indent: string): string =>
  [`reverse_proxy ${target} {`, `  lb_try_duration ${UPSTREAM_DIAL_RETRY}`, "  transport http {", `    max_conns_per_host ${UPSTREAM_MAX_CONNECTIONS}`, "  }", "}"]
    .map((line) => `${indent}${line}`).join("\n");

describe("Caddy route rendering", () => {
  it("caps upstream connections and retries dials for dev-server routes only", () => {
    expect(UPSTREAM_MAX_CONNECTIONS).toBe(32);
    expect(UPSTREAM_DIAL_RETRY).toBe("10s");
    const route = (overrides: Partial<ProxyRoute>): ProxyRoute => ({ id: "w1:web", instanceId: "w1", hostname: "web-w1.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "now", ...overrides });
    const output = renderCaddyfile([
      route({}),
      route({ id: "w1:api", hostname: "api-w1.localhost", targetPort: 4101, tls: "internal", path: "/api", stripPrefix: true }),
      route({ id: "w1:ipv6", hostname: "v6-w1.localhost", targetHost: "::1", targetPort: 4102 }),
      route({ id: "w1:alias", hostname: "web-main-0123456789abcdef0123.dev.example.test", targetPort: 4103, tls: "internal", registeredDomain: "dev.example.test" }),
      route({ id: "w1:exact", hostname: "local.example.test", targetPort: 4104, tls: "internal", registeredDomain: "local.example.test" }),
      route({ id: "w1:public:web", hostname: "web-w1-0123456789abcdef0123.tunnel.example.test", targetPort: 4105, tls: "internal", exposure: "public", publicDomain: "tunnel.example.test" }),
    ]);
    expect(output).toContain(`http://web-w1.localhost {\n${guardedProxy("127.0.0.1:4100", "  ")}\n}`);
    expect(output).toContain(`      uri strip_prefix /api\n${guardedProxy("127.0.0.1:4101", "      ")}\n    }`);
    expect(output).toContain(guardedProxy("[::1]:4102", "  "));
    expect(output).toContain(guardedProxy("127.0.0.1:4103", "  "));
    // A registered domain's exact name is a dev-server route too.
    expect(output).toContain(`local.example.test {\n${guardedProxy("127.0.0.1:4104", "  ")}\n  tls internal\n}`);
    // A public tunnel origin keeps a plain proxy.
    expect(output).toContain("      reverse_proxy 127.0.0.1:4105\n    }");
    expect(output.match(/max_conns_per_host/g)).toHaveLength(5);
    expect(output.match(/lb_try_duration/g)).toHaveLength(5);
  });


  it("renders explicit routes without a catch-all", () => {
    const output = renderCaddyfile([{ id: "a", instanceId: "i", hostname: "app-i.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "now" }]);
    expect(output).toContain(`http://app-i.localhost {\n${guardedProxy("127.0.0.1:4100", "  ")}\n}`);
    expect(output).toContain("default_bind 127.0.0.1\n");
    expect(renderCaddyfile([], true)).toContain("default_bind 127.0.0.1 [::1]");
    expect(output).toContain("skip_install_trust");
    expect(output).toContain("http:// {\n  respond 404\n}");
    expect(output).not.toContain(":80 {");
    expect(output).not.toContain("* {");
    expect(output).not.toContain(":443 {");
  });

  it("brackets IPv6 loopback targets and rejects invalid route fields", () => {
    const output = renderCaddyfile([{ id: "a", instanceId: "i", hostname: "app-i.localhost", targetHost: "::1", targetPort: 4100, tls: "off", updatedAt: "now" }]);
    expect(output).toContain("reverse_proxy [::1]:4100 {");
    expect(() => renderCaddyfile([{ id: "a", instanceId: "i", hostname: "app.localhost\n:80", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "now" }])).toThrow(/concrete/);
  });

  it("rejects non-integer proxy ports", () => {
    expect(() => renderCaddyfile([{ id: "a", instanceId: "i", hostname: "app.localhost", targetHost: "127.0.0.1", targetPort: Number.NaN, tls: "off", updatedAt: "now" }])).toThrow(/integer/);
  });

  it("rejects route names that DNS treats as the same hostname", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-case-"));
    try {
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [
        { id: "first", instanceId: "owner", hostname: "api-owner.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "now" },
      ] }));
      await expect(new CaddyProxyController(stateDir).upsert([{ id: "second", instanceId: "OWNER", hostname: "API-OWNER.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" }]))
        .rejects.toThrow(/already owned/);
    } finally { await rm(stateDir, { recursive: true, force: true }); }
  });

  it("fails closed on corrupt persisted route state", async () => {
    const stateDir = tempDir("devfn-proxy-");
    await writeFile(path.join(stateDir, "proxy-routes.json"), "{not-json");
    await expect(new CaddyProxyController(stateDir).routes()).rejects.toMatchObject({ code: "DEVFN_PROXY_CONFIG_INVALID" });
  });

  it("reads mixed-case localhost routes through active and pending state while a sibling changes", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-case-state-");
    const retained = { id: "retained", instanceId: "first", hostname: "App.LOCALHOST", targetHost: "127.0.0.1",
      targetPort: 4101, tls: "off" as const, updatedAt: "now" };
    const sibling = { id: "sibling", instanceId: "second", hostname: "Other.localhost", targetHost: "127.0.0.1",
      targetPort: 4102, tls: "off" as const, updatedAt: "now" };
    try {
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [retained] }));
      const controller = new CaddyProxyController(stateDir);
      expect(await controller.routes()).toEqual([retained]);
      await expect(controller.upsert([{ ...sibling, id: "collision", hostname: "app.localhost" }]))
        .rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
      await writeFile(path.join(stateDir, "proxy-routes.pending.json"), JSON.stringify({ version: 1, routes: [retained, sibling] }));
      expect(await controller.routes()).toEqual([retained, sibling]);
      await controller.upsert([sibling]);
      await controller.removeInstance("second");
      expect(await controller.routes()).toEqual([retained]);
      expect(JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8")).routes).toEqual([retained]);
    } finally { await cleanup(); }
  });

  it("removes another instance and recovers its removal when a retained domain loses DNS", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-domain-cleanup-");
    const retained = { id: "a", instanceId: "a", hostname: "a.invalid.test", targetHost: "127.0.0.1", targetPort: 4101,
      tls: "internal" as const, registeredDomain: "invalid.test", projectId: "fixture", repositoryIdentity: stateDir, updatedAt: "now" };
    const removed = { id: "b", instanceId: "b", hostname: "b.localhost", targetHost: "127.0.0.1", targetPort: 4102,
      tls: "off" as const, updatedAt: "now" };
    try {
      const controller = new CaddyProxyController(stateDir, unresolvable);
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [retained, removed] }));
      await controller.removeInstance("b");
      expect(await controller.routes()).toEqual([retained]);
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [retained, removed] }));
      await writeFile(path.join(stateDir, "proxy-routes.pending.json"), JSON.stringify({ version: 1, routes: [retained] }));
      expect(await controller.routes()).toEqual([retained]);
      await expect(controller.upsert([retained])).rejects.toMatchObject({ code: "DEVFN_DOMAIN_UNREGISTERED" });
      await controller.upsert([removed]);
      const committedBefore = await controller.routes();
      await writeFile(path.join(stateDir, "domains.json"), JSON.stringify({ version: 1, domains: [
        { domain: "invalid.test", projectId: "fixture", repositoryIdentity: stateDir, tls: "internal" },
      ] }));
      const failedActivation = { ...retained, id: "new-domain", instanceId: "new", hostname: "new.invalid.test" };
      await writeFile(path.join(stateDir, "proxy-routes.pending.json"), JSON.stringify({ version: 1, routes: [...committedBefore, failedActivation] }));
      expect(await controller.routes()).toEqual(committedBefore);
      expect(JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8"))).toEqual({ version: 1, routes: committedBefore });
      expect(await controller.routes()).toEqual(committedBefore);
      await controller.removeInstance("b");
      expect(await controller.routes()).toEqual([retained]);
      expect(JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8"))).toEqual({ version: 1, routes: [retained] });
      await expect(access(path.join(stateDir, "proxy-routes.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(controller.upsert([failedActivation])).rejects.toMatchObject({ code: "DEVFN_DOMAIN_DNS_INVALID" });
      expect(await controller.routes()).toEqual([retained]);
    } finally { await cleanup(); }
  });

  it("releases the shared lock after a stalled domain lookup so a sibling can stop", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-dns-lock-");
    const sibling = { id: "sibling", instanceId: "sibling", hostname: "sibling.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" as const };
    const stalled = { id: "stalled", instanceId: "stalled", hostname: "stalled.dev.example.test", targetHost: "127.0.0.1", targetPort: 4102,
      tls: "internal" as const, registeredDomain: "dev.example.test", projectId: "fixture", repositoryIdentity: stateDir };
    try {
      await writeFile(path.join(stateDir, "domains.json"), JSON.stringify({ version: 1, domains: [
        { domain: "dev.example.test", projectId: "fixture", repositoryIdentity: stateDir, tls: "internal" },
      ] }));
      let signalLookup!: () => void;
      const lookupStarted = new Promise<void>((resolve) => { signalLookup = resolve; });
      // Route activation holds the proxy lock through its bounded DNS
      // check; a lookup that never answers must end at that bound and
      // release the lock, or the sibling's cleanup never runs.
      const controller = new CaddyProxyController(stateDir, (async () => { signalLookup(); return await new Promise(() => {}); }) as never, 50);
      await controller.upsert([sibling]);
      const activation = controller.upsert([stalled]);
      await lookupStarted;
      const siblingRemoval = controller.removeInstance("sibling");
      await expect(activation).rejects.toMatchObject({ code: "DEVFN_DOMAIN_DNS_INVALID" });
      await expect(siblingRemoval).resolves.toBeUndefined();
      expect(await controller.routes()).toEqual([]);
    } finally { await cleanup(); }
  });

  it("an empty owner selection recovers pending state and removes only that owner's routes", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-empty-");
    const first = { id: "a", instanceId: "a", hostname: "a.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" as const, updatedAt: "now" };
    const sibling = { id: "b", instanceId: "b", hostname: "b.localhost", targetHost: "127.0.0.1", targetPort: 4102, tls: "off" as const, updatedAt: "now" };
    try {
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [first] }));
      await writeFile(path.join(stateDir, "proxy-routes.pending.json"), JSON.stringify({ version: 1, routes: [first, sibling] }));
      const controller = new CaddyProxyController(stateDir);
      await expect(controller.upsert([], "a")).resolves.toEqual([]);
      expect(await controller.routes()).toEqual([sibling]);
      expect(JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8"))).toEqual({ version: 1, routes: [sibling] });
      await expect(access(path.join(stateDir, "proxy-routes.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(controller.upsert([])).rejects.toMatchObject({ code: "DEVFN_PROXY_CONFIG_INVALID" });
    } finally { await cleanup(); }
  });

  it("drops a route whose service process is verified gone at the next transition that changes routes", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-service-");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 200)"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const deadSignature = await processBirthSignature(child.pid!);
    await exited;
    const route = (id: string, targetPort: number, serviceProcess?: { pid: number; birthSignature: string }) =>
      ({ id, instanceId: id, hostname: `${id}.localhost`, targetHost: "127.0.0.1", targetPort, tls: "off" as const, updatedAt: "now", ...(serviceProcess ? { serviceProcess } : {}) });
    const dead = route("dead", 4101, { pid: child.pid!, birthSignature: deadSignature ?? "gone" });
    const live = route("live", 4102, { pid: process.pid, birthSignature: (await processBirthSignature(process.pid))! });
    // A signature in no readable format cannot be judged, so its route stays.
    const unverifiable = route("unverifiable", 4103, { pid: process.pid, birthSignature: "unreadable" });
    const plain = route("plain", 4104);
    try {
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [dead, live, unverifiable, plain] }));
      const controller = new CaddyProxyController(stateDir);
      await controller.removeInstance("unrelated");
      expect(await controller.routes()).toEqual([dead, live, unverifiable, plain]);
      await controller.removeInstance("plain");
      expect(await controller.routes()).toEqual([live, unverifiable]);
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [dead, plain] }));
      await controller.upsert([{ id: "next", instanceId: "next", hostname: "next.localhost", targetHost: "127.0.0.1", targetPort: 4105, tls: "off" }]);
      expect((await controller.routes()).map((item) => item.id)).toEqual(["plain", "next"]);
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [{ ...plain, serviceProcess: { pid: 0, birthSignature: "x" } }] }));
      await expect(controller.routes()).rejects.toMatchObject({ code: "DEVFN_PROXY_CONFIG_INVALID" });
    } finally { await cleanup(); }
  });

  it("lets a replacement take the ID and hostname of a route whose service is verified gone, and never activates a selected one again", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-service-takeover-");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 200)"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const deadProcess = { pid: child.pid!, birthSignature: (await processBirthSignature(child.pid!)) ?? "gone" };
    await exited;
    const statePath = path.join(stateDir, "proxy-routes.json");
    const dead = { id: "relay:callback", instanceId: "relay-old", hostname: "auth.localhost", targetHost: "127.0.0.1" as const, targetPort: 4101, tls: "off" as const, updatedAt: "now", serviceProcess: deadProcess };
    const { serviceProcess: _gone, ...unserviced } = dead;
    const replacement = { ...unserviced, instanceId: "relay-new", targetPort: 4102 };
    const controller = new CaddyProxyController(stateDir);
    try {
      for (const route of [replacement, { ...replacement, id: "relay:other" }]) {
        await writeFile(statePath, JSON.stringify({ version: 1, routes: [dead] }));
        await expect(controller.assertRouteOwnershipAvailable([route], route.instanceId)).resolves.toBeUndefined();
        await expect(controller.upsert([route])).resolves.toEqual([expect.objectContaining({ id: route.id, targetPort: 4102 })]);
        expect((await controller.routes()).map((item) => item.instanceId)).toEqual(["relay-new"]);
        await controller.removeInstance("relay-new");
      }
      // Its own instance reselecting the dead route does not commit it again.
      await expect(controller.upsert([dead])).resolves.toEqual([]);
      expect(await controller.routes()).toEqual([]);
      await writeFile(statePath, JSON.stringify({ version: 1, routes: [dead] }));
      const snapshot = await controller.captureInstanceRoutes("relay-new");
      await expect(controller.restoreInstanceRoutes("relay-new", { ...snapshot, committed: [{ ...replacement, updatedAt: "now" }] })).resolves.toBeUndefined();
      expect((await controller.routes()).map((item) => item.instanceId)).toEqual(["relay-new"]);
    } finally { await cleanup(); }
  });

  it("drops a selected, proposed or restored route whose service is verified gone before it can conflict with a live owner", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-service-candidate-");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 200)"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const serviceProcess = { pid: child.pid!, birthSignature: (await processBirthSignature(child.pid!)) ?? "gone" };
    await exited;
    const live = { id: "relay:callback", instanceId: "relay-new", hostname: "auth.localhost", targetHost: "127.0.0.1" as const, targetPort: 4102, tls: "off" as const, updatedAt: "now" };
    const controller = new CaddyProxyController(stateDir);
    try {
      // The same route ID, then the same hostname, as the live owner's route.
      for (const { id, hostname } of [{ ...live, hostname: "old.localhost" }, { ...live, id: "relay:old" }]) {
        const dead = { ...live, id, hostname, instanceId: "relay-old", targetPort: 4101, serviceProcess };
        const { serviceProcess: _alive, ...unswept } = dead;
        await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [live] }));
        await expect(controller.assertRouteOwnershipAvailable([unswept], "relay-old")).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
        await expect(controller.assertRouteOwnershipAvailable([dead], "relay-old")).resolves.toBeUndefined();
        // Rendered without the dead proposal, activation gets past its routes to the Caddy owner checks.
        await expect(withCaddyAdminPort(() => controller.assertActivationReady([dead], "relay-old"))).rejects.toThrow(/Caddy admin listener/);
        await expect(controller.upsert([dead])).resolves.toEqual([]);
        await expect(controller.restoreInstanceRoutes("relay-old", { committed: [dead], certificates: {} })).resolves.toBeUndefined();
        expect(await controller.routes()).toEqual([live]);
      }
    } finally { await cleanup(); }
  }, 150_000);

  it("refuses a route update that route state reads would reject, before Caddy or any state changes", async () => {
    const { stateDir, cleanup, caddyCalls } = await stubbedCaddyState("devfn-proxy-write-check-");
    const statePath = path.join(stateDir, "proxy-routes.json");
    const route = (id: string, targetPort: number) => ({ id, instanceId: id, hostname: `${id}.localhost`, targetHost: "127.0.0.1" as const, targetPort, tls: "off" as const });
    try {
      const controller = new CaddyProxyController(stateDir);
      await controller.upsert([route("sibling", 4101)]);
      const committed = await readFile(statePath, "utf8");
      const calls = (await caddyCalls()).length;
      // A malformed signature in a format DevFn reads would be taken as a reused PID.
      for (const serviceProcess of [{ pid: 0, birthSignature: "x" }, { pid: process.pid, birthSignature: "" },
        ...["linux:garbage", "darwin-utc:garbage", "win32:garbage"].map((birthSignature) => ({ pid: process.pid, birthSignature }))]) {
        await expect(controller.upsert([{ ...route("service", 4102), serviceProcess }])).rejects.toMatchObject({ code: "DEVFN_PROXY_CONFIG_INVALID" });
      }
      expect(await caddyCalls()).toHaveLength(calls);
      expect(await readFile(statePath, "utf8")).toBe(committed);
      await expect(access(path.join(stateDir, "proxy-routes.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
      // Every other owner's routes stay readable and removable.
      expect((await controller.routes()).map((item) => item.id)).toEqual(["sibling"]);
      await controller.removeInstance("sibling");
      expect(await controller.routes()).toEqual([]);
    } finally { await cleanup(); }
  });

  // Each known format next to texts its producer never renders: the
  // identity check compares text, so one of those reads as a reused PID.
  const birthSignatures = {
    linux: { canonical: ["linux:0", "linux:123456", "linux:18446744073709551615"], other: ["linux:012345", "linux:18446744073709551616", "linux:+1"] },
    "darwin-utc": {
      // ps renders a time_t start, so nothing before the epoch.
      canonical: ["darwin-utc:Fri Oct  9 12:30:02 2026", "darwin-utc:Tue Oct 13 20:24:45 2026", "darwin-utc:Thu Jan  1 00:00:00 1970", "darwin-utc:Fri Dec 31 23:59:59 9999"],
      other: ["darwin-utc:Wed Oct 99 99:99:99 2026", "darwin-utc:Fri Oct 9 12:30:02 2026", "darwin-utc:Tue Oct  13 20:24:45 2026", "darwin-utc:Wed Oct 13 20:24:45 2026", "darwin-utc:Mon Feb 30 20:24:45 2026",
        "darwin-utc:Sat Jan  1 00:00:00 0000", "darwin-utc:Wed Dec 31 23:59:59 1969", "darwin-utc:Mon Jan  1 00:00:00 0001"],
    },
    win32: {
      // A .NET DateTime falls in years 0001 through 9999.
      canonical: ["win32:2026-10-13T18:27:33.1234567Z", "win32:2026-10-13T18:27:33.0000000Z", "win32:0001-01-01T00:00:00.0000000Z", "win32:9999-12-31T23:59:59.9999999Z"],
      other: ["win32:2026-10-13T18:27:33Z", "win32:2026-10-13T18:27:33.123Z", "win32:2026-10-13T18:27:33.1234567+00:00", "win32:2026-02-30T18:27:33.1234567Z", "win32:2026-10-13T24:27:33.1234567Z",
        "win32:0000-01-01T00:00:00.0000000Z", "win32:0000-12-31T23:59:59.9999999Z"],
    },
  };

  describe.each(Object.entries(birthSignatures))("a %s birth signature", (_format, { canonical, other }) => {
    const serviceRoute = (birthSignature: string) => ({ id: "service", instanceId: "service", hostname: "service.localhost", targetHost: "127.0.0.1" as const, targetPort: 4102, tls: "off" as const, serviceProcess: { pid: process.pid, birthSignature } });
    const persisted = (birthSignature: string) => ({ version: 1, routes: [{ ...serviceRoute(birthSignature), updatedAt: "now" }] });

    it("is read only in the exact form its producer renders", () => {
      for (const birthSignature of canonical) expect(parsePersistedProxyRoutes(persisted(birthSignature))).toHaveLength(1);
      for (const birthSignature of other) expect(() => parsePersistedProxyRoutes(persisted(birthSignature)), birthSignature).toThrow("Invalid route service process.");
      // A signature in no format DevFn reads is never compared, so it stays readable.
      for (const birthSignature of ["unreadable", "gone", "darwin:Tue Oct 13 20:24:45 2026"]) expect(parsePersistedProxyRoutes(persisted(birthSignature))).toHaveLength(1);
    });

    it("in any other form is refused by updates, restores and both preflights before Caddy or any state changes", async () => {
      const { stateDir, cleanup, caddyCalls } = await stubbedCaddyState("devfn-proxy-signature-");
      const statePath = path.join(stateDir, "proxy-routes.json");
      try {
        const controller = new CaddyProxyController(stateDir);
        await controller.upsert([{ id: "sibling", instanceId: "sibling", hostname: "sibling.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" }]);
        const committed = await readFile(statePath, "utf8");
        // The activation preflight first probes the executable; nothing else may reach Caddy.
        const changes = async () => (await caddyCalls()).filter((call) => call !== "version");
        const calls = (await changes()).length;
        for (const birthSignature of other) {
          const route = serviceRoute(birthSignature);
          const invalid = { code: "DEVFN_PROXY_CONFIG_INVALID" };
          await expect(controller.upsert([route]), birthSignature).rejects.toMatchObject(invalid);
          await expect(controller.restoreInstanceRoutes("service", { committed: [{ ...route, updatedAt: "now" }], certificates: {} }), birthSignature).rejects.toMatchObject(invalid);
          await expect(controller.assertRouteOwnershipAvailable([route], "service"), birthSignature).rejects.toMatchObject(invalid);
          await expect(withCaddyAdminPort(() => controller.assertActivationReady([route], "service")), birthSignature).rejects.toMatchObject(invalid);
        }
        expect(await changes()).toHaveLength(calls);
        expect(await readFile(statePath, "utf8")).toBe(committed);
        await expect(access(path.join(stateDir, "proxy-routes.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
      } finally { await cleanup(); }
    }, 150_000);
  });

  // Node's process APIs take a 32-bit PID and signal a group as its negation,
  // so only these PIDs name a process whose group DevFn can judge.
  const servicePids = { valid: [1, 2 ** 31 - 1], invalid: [0, -1, 1.5, 2 ** 31, 2 ** 31 + 1, 2 ** 40, Number.MAX_SAFE_INTEGER] };
  const pidRoute = (pid: number, id = "service", instanceId = id, hostname = `${id}.localhost`) =>
    ({ id, instanceId, hostname, targetHost: "127.0.0.1" as const, targetPort: 4102, tls: "off" as const, updatedAt: "now", serviceProcess: { pid, birthSignature: "linux:1" } });

  it("reads a service PID only in the range DevFn's process APIs can query", () => {
    for (const pid of servicePids.valid) expect(parsePersistedProxyRoutes({ version: 1, routes: [pidRoute(pid)] })).toHaveLength(1);
    for (const pid of servicePids.invalid) expect(() => parsePersistedProxyRoutes({ version: 1, routes: [pidRoute(pid)] }), String(pid)).toThrow("Invalid route service process.");
  });

  it("refuses a service PID out of that range in updates, restores, both preflights and route state, instead of keeping a phantom owner", async () => {
    const { stateDir, cleanup, caddyCalls } = await stubbedCaddyState("devfn-proxy-service-pid-");
    const statePath = path.join(stateDir, "proxy-routes.json");
    const invalid = { code: "DEVFN_PROXY_CONFIG_INVALID" };
    try {
      const controller = new CaddyProxyController(stateDir);
      await controller.upsert([{ id: "sibling", instanceId: "sibling", hostname: "sibling.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" }]);
      const committed = await readFile(statePath, "utf8");
      // The activation preflight first probes the executable; nothing else may reach Caddy.
      const changes = async () => (await caddyCalls()).filter((call) => call !== "version");
      const calls = (await changes()).length;
      for (const pid of servicePids.invalid) {
        const { updatedAt: _now, ...route } = pidRoute(pid);
        await expect(controller.upsert([route]), String(pid)).rejects.toMatchObject(invalid);
        await expect(controller.restoreInstanceRoutes("service", { committed: [pidRoute(pid)], certificates: {} }), String(pid)).rejects.toMatchObject(invalid);
        await expect(controller.assertRouteOwnershipAvailable([route], "service"), String(pid)).rejects.toMatchObject(invalid);
        await expect(withCaddyAdminPort(() => controller.assertActivationReady([route], "service")), String(pid)).rejects.toMatchObject(invalid);
      }
      expect(await changes()).toHaveLength(calls);
      expect(await readFile(statePath, "utf8")).toBe(committed);
      await expect(access(path.join(stateDir, "proxy-routes.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
      // Recorded state naming such a PID is refused, not kept as an unjudgeable owner of its ID and hostname.
      const replacement = { id: "relay:callback", instanceId: "relay-new", hostname: "auth.localhost", targetHost: "127.0.0.1" as const, targetPort: 4103, tls: "off" as const };
      for (const pid of [2 ** 31 + 1, 2 ** 40, Number.MAX_SAFE_INTEGER]) {
        const state = JSON.stringify({ version: 1, routes: [pidRoute(pid, "relay:callback", "relay-old", "auth.localhost")] });
        await writeFile(statePath, state);
        await expect(controller.assertRouteOwnershipAvailable([replacement], "relay-new"), String(pid)).rejects.toMatchObject(invalid);
        await expect(controller.upsert([replacement]), String(pid)).rejects.toMatchObject(invalid);
        expect(await readFile(statePath, "utf8")).toBe(state);
      }
      expect(await changes()).toHaveLength(calls);
    } finally { await cleanup(); }
  }, 150_000);

  it("refuses route state recording this live process in a form its producer never renders, instead of dropping its route as a reused PID", async () => {
    const { stateDir, cleanup, caddyCalls } = await stubbedCaddyState("devfn-proxy-signature-live-");
    const statePath = path.join(stateDir, "proxy-routes.json");
    const signature = (await processBirthSignature(process.pid))!;
    // The same start time, rendered with a leading zero, other day padding or no fraction.
    const reworded = signature.startsWith("linux:") ? `linux:0${signature.slice(6)}`
      : signature.startsWith("darwin-utc:") ? signature.replace(/^(\S+ \S+) +(\d+)/, (_all, prefix: string, day: string) => `${prefix}${day.length === 1 ? " " : "  "}${day}`)
        : signature.replace(/\.\d+Z$/, "Z");
    expect(reworded).not.toBe(signature);
    const route = (id: string, targetPort: number, birthSignature?: string) =>
      ({ id, instanceId: id, hostname: `${id}.localhost`, targetHost: "127.0.0.1" as const, targetPort, tls: "off" as const, updatedAt: "now", ...(birthSignature ? { serviceProcess: { pid: process.pid, birthSignature } } : {}) });
    try {
      const controller = new CaddyProxyController(stateDir);
      await writeFile(statePath, JSON.stringify({ version: 1, routes: [route("live", 4101, signature), route("plain", 4103)] }));
      await controller.removeInstance("plain");
      expect((await controller.routes()).map((item) => item.id)).toEqual(["live"]);
      const state = JSON.stringify({ version: 1, routes: [route("live", 4101, reworded), route("plain", 4103)] });
      await writeFile(statePath, state);
      const calls = (await caddyCalls()).length;
      await expect(controller.removeInstance("plain")).rejects.toMatchObject({ code: "DEVFN_PROXY_CONFIG_INVALID" });
      expect(await readFile(statePath, "utf8")).toBe(state);
      expect(await caddyCalls()).toHaveLength(calls);
    } finally { await cleanup(); }
  });

  it.skipIf(process.platform === "win32")("keeps a service route while a process of its group outlives the leader", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-service-group-");
    // The leader starts a member of its own process group, prints its PID and exits.
    const leader = spawn(process.execPath, ["-e", `const member = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });
process.stdout.write(String(member.pid), () => setTimeout(() => process.exit(0), 300));`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    leader.stdout.on("data", (chunk) => { output += String(chunk); });
    // Only close, not exit, proves the leader's stdout was read.
    const closed = new Promise((resolve) => leader.once("close", resolve));
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const plain = (id: string, targetPort: number) => ({ id, instanceId: id, hostname: `${id}.localhost`, targetHost: "127.0.0.1", targetPort, tls: "off" as const, updatedAt: "now" });
    // Every step after the spawn is protected, so a failure still kills the group and cleans up.
    try {
      const birthSignature = (await processBirthSignature(leader.pid!))!;
      await closed;
      const member = Number(output);
      expect(member).toBeGreaterThan(0);
      const service = { id: "relay:callback", instanceId: "relay", hostname: "auth.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" as const, updatedAt: "now",
        serviceProcess: { pid: leader.pid!, birthSignature } };
      expect(alive(member)).toBe(true);
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [service, plain("a", 4102), plain("b", 4103)] }));
      const controller = new CaddyProxyController(stateDir);
      await controller.removeInstance("a");
      expect(await controller.routes()).toEqual([service, plain("b", 4103)]);
      // Once the whole group is gone, the next transition drops the route.
      process.kill(-leader.pid!, "SIGKILL");
      for (let attempt = 0; attempt < 100 && alive(member); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      await controller.removeInstance("b");
      expect(await controller.routes()).toEqual([]);
    } finally {
      try { process.kill(-leader.pid!, "SIGKILL"); } catch { /* stopped */ }
      await cleanup();
    }
  });

  it("never applies Caddy for a dead service route when the caller's routes do not change", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-routeless-"));
    const toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-tools-"));
    const originalPath = process.env.PATH;
    const marker = path.join(toolsDir, "caddy-invoked");
    // No Caddy owner is recorded and this Caddy fails every command, as on a host without DevFn's Caddy.
    await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o700 });
    process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
    const child = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 200)"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const deadSignature = await processBirthSignature(child.pid!);
    await exited;
    const dead = { id: "relay:callback", instanceId: "relay", hostname: "auth.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" as const, updatedAt: "now",
      serviceProcess: { pid: child.pid!, birthSignature: deadSignature ?? "gone" } };
    const certificates = path.join(stateDir, "certificates");
    const snapshots = ["a", "b"].map((digit) => path.join(certificates, `${digit.repeat(64)}.crt.pem`));
    try {
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [dead] }));
      const controller = new CaddyProxyController(stateDir);
      // A route-less lifecycle's teardown and empty selection, which still prune snapshots no route uses.
      await mkdir(certificates, { mode: 0o700 });
      await writeFile(snapshots[0], "");
      await controller.removeInstance("routeless");
      await writeFile(snapshots[1], "");
      await expect(controller.upsert([], "routeless")).resolves.toEqual([]);
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(certificates)).toEqual([]);
      expect(await controller.routes()).toEqual([dead]);
    } finally {
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
      await rm(stateDir, { recursive: true, force: true });
      await rm(toolsDir, { recursive: true, force: true });
    }
  });

  it("drops a dead service route when a rollback or a recovered activation journal changes routes", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-service-recovery-");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 200)"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const deadSignature = await processBirthSignature(child.pid!);
    await exited;
    const statePath = path.join(stateDir, "proxy-routes.json");
    const pendingPath = path.join(stateDir, "proxy-routes.pending.json");
    const dead = { id: "relay:callback", instanceId: "relay", hostname: "auth.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" as const, updatedAt: "now",
      serviceProcess: { pid: child.pid!, birthSignature: deadSignature ?? "gone" } };
    const live = { id: "live:callback", instanceId: "live", hostname: "live.localhost", targetHost: "127.0.0.1", targetPort: 4102, tls: "off" as const, updatedAt: "now",
      serviceProcess: { pid: process.pid, birthSignature: (await processBirthSignature(process.pid))! } };
    const app = { id: "a", instanceId: "a", hostname: "a.localhost", targetHost: "127.0.0.1", targetPort: 4103, tls: "off" as const, updatedAt: "now" };
    const failed = { id: "new", instanceId: "new", hostname: "new.invalid.test", targetHost: "127.0.0.1", targetPort: 4104, tls: "internal" as const,
      registeredDomain: "invalid.test", projectId: "fixture", repositoryIdentity: stateDir, updatedAt: "now" };
    try {
      const controller = new CaddyProxyController(stateDir, unresolvable);
      // An activation rollback restores the instance's captured routes.
      await writeFile(statePath, JSON.stringify({ version: 1, routes: [dead, live, app] }));
      const snapshot = await controller.captureInstanceRoutes("a");
      await controller.restoreInstanceRoutes("a", snapshot);
      expect(await controller.routes()).toEqual([live, app]);
      // A crashed activation's journal is recovered without the dead route, and committed so.
      await writeFile(statePath, JSON.stringify({ version: 1, routes: [live] }));
      await writeFile(pendingPath, JSON.stringify({ version: 1, routes: [dead, live, app] }));
      expect(await controller.routes()).toEqual([live, app]);
      expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({ version: 1, routes: [live, app] });
      await expect(access(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
      // A journal that can no longer activate rolls back to the committed routes, still without the dead one.
      await writeFile(statePath, JSON.stringify({ version: 1, routes: [dead, live, app] }));
      await writeFile(pendingPath, JSON.stringify({ version: 1, routes: [dead, live, app, failed] }));
      expect(await controller.routes()).toEqual([live, app]);
      expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({ version: 1, routes: [live, app] });
      await expect(access(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await cleanup(); }
  });

  it("replays and commits a valid route activation journal", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-"));
    const pendingPath = path.join(stateDir, "proxy-routes.pending.json");
    const toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-tools-"));
    const caddyLog = path.join(stateDir, "caddy.log");
    const route = { id: "a", instanceId: "i", hostname: "app-i.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "now" } as const;
    const birthSignature = await processBirthSignature(process.pid);
    if (!birthSignature) throw new Error("Test process has no birth signature.");
    await writeFile(pendingPath, `${JSON.stringify({ version: 1, routes: [route] })}\n`);
    await writeFile(path.join(stateDir, "proxy-owner.json"), `${JSON.stringify({ pid: process.pid, birthSignature, ports: requestedProxySettings() })}\n`);
    await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$DEVFN_TEST_CADDY_LOG\"\nexit 0\n", { mode: 0o700 });
    const originalPath = process.env.PATH;
    const originalLog = process.env.DEVFN_TEST_CADDY_LOG;
    try {
      process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
      process.env.DEVFN_TEST_CADDY_LOG = caddyLog;
      await expect(new CaddyProxyController(stateDir).routes()).resolves.toEqual([route]);
      expect(await readFile(caddyLog, "utf8")).toContain("reload --config");
      expect(JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8"))).toEqual({ version: 1, routes: [route] });
      await expect(access(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
      if (originalLog === undefined) delete process.env.DEVFN_TEST_CADDY_LOG; else process.env.DEVFN_TEST_CADDY_LOG = originalLog;
      await rm(stateDir, { recursive: true, force: true });
      await rm(toolsDir, { recursive: true, force: true });
    }
  });

  it("preserves a route activation journal when recovery reload fails", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-"));
    const pendingPath = path.join(stateDir, "proxy-routes.pending.json");
    const statePath = path.join(stateDir, "proxy-routes.json");
    const toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-tools-"));
    const caddyLog = path.join(stateDir, "caddy.log");
    const previousRoute = { id: "old", instanceId: "i", hostname: "old-i.localhost", targetHost: "127.0.0.1", targetPort: 4099, tls: "off", updatedAt: "before" } as const;
    const route = { id: "a", instanceId: "i", hostname: "app-i.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "now" } as const;
    const birthSignature = await processBirthSignature(process.pid);
    if (!birthSignature) throw new Error("Test process has no birth signature.");
    await writeFile(statePath, `${JSON.stringify({ version: 1, routes: [previousRoute] })}\n`);
    await writeFile(pendingPath, `${JSON.stringify({ version: 1, routes: [route] })}\n`);
    await writeFile(path.join(stateDir, "proxy-owner.json"), `${JSON.stringify({ pid: process.pid, birthSignature, ports: requestedProxySettings() })}\n`);
    await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$DEVFN_TEST_CADDY_LOG\"\nif [ \"$1\" = reload ]; then exit 1; fi\nexit 0\n", { mode: 0o700 });
    const originalPath = process.env.PATH;
    const originalLog = process.env.DEVFN_TEST_CADDY_LOG;
    try {
      process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
      process.env.DEVFN_TEST_CADDY_LOG = caddyLog;
      await expect(new CaddyProxyController(stateDir).routes()).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
      expect(await readFile(caddyLog, "utf8")).toContain("reload --config");
      expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({ version: 1, routes: [previousRoute] });
      expect(JSON.parse(await readFile(pendingPath, "utf8"))).toEqual({ version: 1, routes: [route] });
    } finally {
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
      if (originalLog === undefined) delete process.env.DEVFN_TEST_CADDY_LOG; else process.env.DEVFN_TEST_CADDY_LOG = originalLog;
      await rm(stateDir, { recursive: true, force: true });
      await rm(toolsDir, { recursive: true, force: true });
    }
  });

  it("keeps an activation whose reload outcome is uncertain as possibly live until a reload of the committed routes confirms Caddy", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-uncertain-");
    const toolsDir = (process.env.PATH ?? "").split(path.delimiter)[0];
    const live = path.join(toolsDir, "live.Caddyfile");
    const reloads = path.join(toolsDir, "reloads");
    const statePath = path.join(stateDir, "proxy-routes.json");
    const pendingPath = path.join(stateDir, "proxy-routes.pending.json");
    // Every reload loads its configuration; the command then fails, as on a timeout, until DEVFN_TEST_RELOAD_FAILURES reloads have failed.
    await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh\nif [ "$1" = reload ]; then\n  cp "$3" '${live}'\n  n=$(( $(cat '${reloads}' 2>/dev/null || echo 0) + 1 )); echo "$n" > '${reloads}'\n  [ "$n" -gt "$DEVFN_TEST_RELOAD_FAILURES" ] || exit 1\nfi\nexit 0\n`, { mode: 0o700 });
    const sibling = { id: "s", instanceId: "sibling", hostname: "sibling.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "before" } as const;
    const committed = `${JSON.stringify({ version: 1, routes: [sibling] })}\n`;
    await writeFile(statePath, committed);
    const added = { id: "a", instanceId: "i", hostname: "added.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" } as const;
    const controller = new CaddyProxyController(stateDir);
    const originalFailures = process.env.DEVFN_TEST_RELOAD_FAILURES;
    try {
      // The candidate reached Caddy before its reload failed; a reload of the committed routes confirms it is gone.
      process.env.DEVFN_TEST_RELOAD_FAILURES = "1";
      await expect(controller.upsert([added])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
      expect(await readFile(live, "utf8")).toContain("sibling.localhost");
      expect(await readFile(live, "utf8")).not.toContain("added.localhost");
      await expect(access(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await controller.hasInstanceRoutes("i")).toBe(false);
      // While no reload can be confirmed, the journal keeps the route possibly live, and no transition treats it as gone.
      await rm(reloads);
      process.env.DEVFN_TEST_RELOAD_FAILURES = "99";
      await expect(controller.upsert([added])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED", message: expect.stringContaining("possibly live") });
      expect(await controller.instanceRouteState("i")).toMatchObject({ committed: [], pending: [expect.objectContaining({ hostname: "added.localhost" })] });
      await expect(controller.removeInstance("i")).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
      expect(await controller.hasInstanceRoutes("i")).toBe(true);
      expect(await readFile(statePath, "utf8")).toBe(committed);
      // Once Caddy reloads, the uncertain activation is rolled back rather than replayed; sibling state is byte-identical.
      process.env.DEVFN_TEST_RELOAD_FAILURES = "0";
      await controller.removeInstance("i");
      expect(await readFile(live, "utf8")).toContain("sibling.localhost");
      expect(await readFile(live, "utf8")).not.toContain("added.localhost");
      expect(await readFile(statePath, "utf8")).toBe(committed);
      await expect(access(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await controller.routes()).toEqual([sibling]);
    } finally {
      if (originalFailures === undefined) delete process.env.DEVFN_TEST_RELOAD_FAILURES; else process.env.DEVFN_TEST_RELOAD_FAILURES = originalFailures;
      await cleanup();
    }
  });

  it("never replays a reload that failed with its rollback, even when no uncertainty marker can be written after it", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-uncertain-unmarked-");
    const toolsDir = (process.env.PATH ?? "").split(path.delimiter)[0];
    const live = path.join(toolsDir, "live.Caddyfile");
    const statePath = path.join(stateDir, "proxy-routes.json");
    const uncertainPath = path.join(stateDir, "proxy-routes.pending.uncertain");
    // Every reload loads its configuration and fails while DEVFN_TEST_RELOAD_FAILED is set. Afterwards no
    // marker can be created (a dangling link stands in for EIO); a marker that already exists is untouched.
    await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh\nif [ "$1" = reload ]; then\n  cp "$3" '${live}'\n  [ -z "$DEVFN_TEST_RELOAD_FAILED" ] && exit 0\n  [ -e '${uncertainPath}' ] || ln -sf '${path.join(toolsDir, "missing", "marker")}' '${uncertainPath}'\n  exit 1\nfi\nexit 0\n`, { mode: 0o700 });
    const sibling = { id: "s", instanceId: "sibling", hostname: "sibling.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "before" } as const;
    const committed = `${JSON.stringify({ version: 1, routes: [sibling] })}\n`;
    await writeFile(statePath, committed);
    const controller = new CaddyProxyController(stateDir);
    try {
      process.env.DEVFN_TEST_RELOAD_FAILED = "1";
      await expect(controller.upsert([{ id: "a", instanceId: "i", hostname: "added.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" }]))
        .rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED", message: expect.stringContaining("possibly live") });
      // Once Caddy recovers, the activation is rolled back rather than replayed.
      delete process.env.DEVFN_TEST_RELOAD_FAILED;
      expect(await controller.routes()).toEqual([sibling]);
      expect(await readFile(statePath, "utf8")).toBe(committed);
      expect(await readFile(live, "utf8")).not.toContain("added.localhost");
    } finally { delete process.env.DEVFN_TEST_RELOAD_FAILED; await cleanup(); }
  });

  it("fails closed on an uncertainty marker that cannot be written or read", async () => {
    const { stateDir, cleanup, caddyCalls } = await stubbedCaddyState("devfn-proxy-uncertain-unreadable-");
    const toolsDir = (process.env.PATH ?? "").split(path.delimiter)[0];
    const [statePath, pendingPath, uncertainPath] = ["proxy-routes.json", "proxy-routes.pending.json", "proxy-routes.pending.uncertain"].map((name) => path.join(stateDir, name));
    // A looping link makes the marker unwritable and unreadable (ELOOP) until a validation that finds a journal clears it.
    await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh\necho "$1" >> '${path.join(toolsDir, "calls.log")}'\n[ "$1" = validate ] && [ -e '${pendingPath}' ] && rm -f '${uncertainPath}'\nexit 0\n`, { mode: 0o700 });
    const sibling = { id: "s", instanceId: "sibling", hostname: "sibling.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "before" } as const, added = { id: "a", instanceId: "i", hostname: "added.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off", updatedAt: "now" } as const;
    const committed = `${JSON.stringify({ version: 1, routes: [sibling] })}\n`;
    await Promise.all([symlink(uncertainPath, uncertainPath), writeFile(statePath, committed)]);
    try {
      await expect(new CaddyProxyController(stateDir).upsert([added])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED", message: expect.stringContaining("Unable to mark") });
      expect(await caddyCalls()).not.toContain("reload");
      expect((await readdir(stateDir)).filter((name) => ["proxy-routes.pending.json", "Caddyfile.candidate"].includes(name))).toEqual([]);
      await writeFile(pendingPath, `${JSON.stringify({ version: 1, routes: [sibling, added] })}\n`);
      expect(await new CaddyProxyController(stateDir).routes()).toEqual([sibling]);
      expect(await readFile(statePath, "utf8")).toBe(committed);
    } finally { await cleanup(); }
  });

  it("rolls an uncertain activation back without service routes verified gone, and commits only what Caddy confirmed", async () => {
    const { stateDir, cleanup } = await stubbedCaddyState("devfn-proxy-uncertain-dead-");
    const toolsDir = (process.env.PATH ?? "").split(path.delimiter)[0];
    const live = path.join(toolsDir, "live.Caddyfile");
    const reloads = path.join(toolsDir, "reloads");
    const statePath = path.join(stateDir, "proxy-routes.json");
    const pendingPath = path.join(stateDir, "proxy-routes.pending.json");
    const uncertainPath = path.join(stateDir, "proxy-routes.pending.uncertain");
    await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh\nif [ "$1" = reload ]; then\n  cp "$3" '${live}'\n  n=$(( $(cat '${reloads}' 2>/dev/null || echo 0) + 1 )); echo "$n" > '${reloads}'\n  [ "$n" -gt "$DEVFN_TEST_RELOAD_FAILURES" ] || exit 1\nfi\nexit 0\n`, { mode: 0o700 });
    const child = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 200)"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const deadSignature = await processBirthSignature(child.pid!);
    await exited;
    const dead = { id: "relay:callback", instanceId: "relay", hostname: "auth.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off" as const, updatedAt: "now",
      serviceProcess: { pid: child.pid!, birthSignature: deadSignature ?? "gone" } };
    const sibling = { id: "s", instanceId: "sibling", hostname: "sibling.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "before" } as const;
    const committed = `${JSON.stringify({ version: 1, routes: [dead, sibling] })}\n`;
    const added = { id: "a", instanceId: "i", hostname: "added.localhost", targetHost: "127.0.0.1", targetPort: 4102, tls: "off" } as const;
    const controller = new CaddyProxyController(stateDir);
    const originalFailures = process.env.DEVFN_TEST_RELOAD_FAILURES;
    try {
      // The upsert drops the dead route and its reload fails; the immediate rollback must not bring that route back.
      await writeFile(statePath, committed);
      process.env.DEVFN_TEST_RELOAD_FAILURES = "1";
      await expect(controller.upsert([added])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
      expect(await readFile(live, "utf8")).toContain("sibling.localhost");
      expect(await readFile(live, "utf8")).not.toContain("auth.localhost");
      expect(await readFile(live, "utf8")).not.toContain("added.localhost");
      expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({ version: 1, routes: [sibling] });
      await expect(access(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(uncertainPath)).rejects.toMatchObject({ code: "ENOENT" });
      // While no reload is confirmed, the committed state is unchanged and the journal stays possibly live.
      await writeFile(statePath, committed);
      await rm(reloads);
      process.env.DEVFN_TEST_RELOAD_FAILURES = "99";
      await expect(controller.upsert([added])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED", message: expect.stringContaining("possibly live") });
      expect(await readFile(statePath, "utf8")).toBe(committed);
      expect(await controller.instanceRouteState("i")).toMatchObject({ pending: [expect.objectContaining({ hostname: "added.localhost" })] });
      await access(uncertainPath);
      // The marked journal's recovery also rolls back without the dead route, then commits what Caddy confirmed.
      process.env.DEVFN_TEST_RELOAD_FAILURES = "0";
      expect(await controller.routes()).toEqual([sibling]);
      expect(await readFile(live, "utf8")).toContain("sibling.localhost");
      expect(await readFile(live, "utf8")).not.toContain("auth.localhost");
      expect(await readFile(live, "utf8")).not.toContain("added.localhost");
      expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({ version: 1, routes: [sibling] });
      await expect(access(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(uncertainPath)).rejects.toMatchObject({ code: "ENOENT" });
      // A crashed activation's journal recovered without the dead route is not rewritten before Caddy confirms it.
      const crashed = `${JSON.stringify({ version: 1, routes: [dead, sibling, { ...added, updatedAt: "now" }] })}\n`;
      await writeFile(statePath, committed);
      await writeFile(pendingPath, crashed);
      process.env.DEVFN_TEST_RELOAD_FAILURES = "99";
      await expect(controller.routes()).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
      expect(await readFile(pendingPath, "utf8")).toBe(crashed);
      expect(await readFile(statePath, "utf8")).toBe(committed);
      process.env.DEVFN_TEST_RELOAD_FAILURES = "0";
      expect(await controller.routes()).toEqual([sibling]);
      expect(await readFile(live, "utf8")).not.toContain("auth.localhost");
    } finally {
      if (originalFailures === undefined) delete process.env.DEVFN_TEST_RELOAD_FAILURES; else process.env.DEVFN_TEST_RELOAD_FAILURES = originalFailures;
      await cleanup();
    }
  });

  it("checks a route preflight against the routes a marked journal rolls back to, and fails it while that rollback fails", async () => {
    const { stateDir, cleanup, caddyCalls } = await stubbedCaddyState("devfn-proxy-uncertain-preflight-");
    const toolsDir = (process.env.PATH ?? "").split(path.delimiter)[0];
    // Caddy logs every command and fails every reload while DEVFN_TEST_RELOAD_FAILED is set.
    await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh\necho "$1" >> '${path.join(toolsDir, "calls.log")}'\n[ "$1" != reload ] || [ -z "$DEVFN_TEST_RELOAD_FAILED" ]\n`, { mode: 0o700 });
    const [statePath, pendingPath, uncertainPath] = ["proxy-routes.json", "proxy-routes.pending.json", "proxy-routes.pending.uncertain"].map((name) => path.join(stateDir, name));
    const sibling = { id: "s", instanceId: "sibling", hostname: "sibling.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "before" } as const;
    const rejected = { id: "a", instanceId: "i", hostname: "added.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off", updatedAt: "now" } as const;
    const committed = `${JSON.stringify({ version: 1, routes: [sibling] })}\n`;
    const journal = `${JSON.stringify({ version: 1, routes: [sibling, rejected] })}\n`;
    // Another owner's route that conflicts only with the rejected activation, by ID and by hostname.
    const next = [{ ...rejected, instanceId: "j", targetPort: 4102 }, { ...rejected, id: "b", instanceId: "j", targetPort: 4102 }];
    const controller = new CaddyProxyController(stateDir);
    try {
      for (const route of next) {
        await Promise.all([writeFile(statePath, committed), writeFile(pendingPath, journal), writeFile(uncertainPath, "")]);
        process.env.DEVFN_TEST_RELOAD_FAILED = "1";
        await expect(controller.assertRouteOwnershipAvailable([route], "j")).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
        expect(await readFile(pendingPath, "utf8")).toBe(journal);
        await access(uncertainPath);
        delete process.env.DEVFN_TEST_RELOAD_FAILED;
        await expect(controller.assertRouteOwnershipAvailable([route], "j")).resolves.toBeUndefined();
        expect(await caddyCalls()).toContain("reload");
        expect(await readFile(statePath, "utf8")).toBe(committed);
        expect((await readdir(stateDir)).filter((name) => name.startsWith("proxy-routes.pending"))).toEqual([]);
      }
      // A dangling link at the marker path still marks the journal, which is rolled back rather than replayed.
      await Promise.all([writeFile(statePath, committed), writeFile(pendingPath, journal), symlink(path.join(toolsDir, "absent-marker"), uncertainPath)]);
      expect(await controller.routes()).toEqual([sibling]);
      expect(await readFile(statePath, "utf8")).toBe(committed);
    } finally { delete process.env.DEVFN_TEST_RELOAD_FAILED; await cleanup(); }
  });

  it("tears down a route-less owner without Caddy while another owner's uncertain journal cannot be rolled back", async () => {
    const { stateDir, cleanup, caddyCalls } = await stubbedCaddyState("devfn-proxy-uncertain-routeless-");
    const toolsDir = (process.env.PATH ?? "").split(path.delimiter)[0];
    // Caddy logs every command and fails every reload.
    await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh\necho "$1" >> '${path.join(toolsDir, "calls.log")}'\n[ "$1" != reload ]\n`, { mode: 0o700 });
    const statePath = path.join(stateDir, "proxy-routes.json");
    const pendingPath = path.join(stateDir, "proxy-routes.pending.json");
    const uncertainPath = path.join(stateDir, "proxy-routes.pending.uncertain");
    const sibling = { id: "s", instanceId: "sibling", hostname: "sibling.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off", updatedAt: "before" } as const;
    const added = { id: "a", instanceId: "i", hostname: "added.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off", updatedAt: "now" } as const;
    const committed = `${JSON.stringify({ version: 1, routes: [sibling] })}\n`;
    const journal = `${JSON.stringify({ version: 1, routes: [sibling, added] })}\n`;
    try {
      await writeFile(statePath, committed);
      await writeFile(pendingPath, journal);
      await writeFile(uncertainPath, "");
      const controller = new CaddyProxyController(stateDir);
      // A route-less lifecycle's teardown and empty selection change no routes.
      await controller.removeInstance("routeless");
      await expect(controller.upsert([], "routeless")).resolves.toEqual([]);
      expect(await caddyCalls()).toEqual([]);
      expect(await readFile(statePath, "utf8")).toBe(committed);
      expect(await readFile(pendingPath, "utf8")).toBe(journal);
      await access(uncertainPath);
      // An owner the journal names still waits for its rollback.
      await expect(controller.removeInstance("i")).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
      expect(await readFile(pendingPath, "utf8")).toBe(journal);
      await access(uncertainPath);
    } finally { await cleanup(); }
  });

  it("serializes route reads with an in-flight proxy activation", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-"));
    const toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-tools-"));
    const reloadMarker = path.join(stateDir, "reload-started");
    const birthSignature = await processBirthSignature(process.pid);
    if (!birthSignature) throw new Error("Test process has no birth signature.");
    await writeFile(path.join(stateDir, "proxy-owner.json"), `${JSON.stringify({ pid: process.pid, birthSignature, ports: requestedProxySettings() })}\n`);
    await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\nif [ \"$1\" = reload ]; then : > \"$DEVFN_TEST_RELOAD_MARKER\"; sleep 0.2; fi\nexit 0\n", { mode: 0o700 });
    const originalPath = process.env.PATH;
    const originalMarker = process.env.DEVFN_TEST_RELOAD_MARKER;
    let update: Promise<unknown> | undefined;
    try {
      process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
      process.env.DEVFN_TEST_RELOAD_MARKER = reloadMarker;
      const controller = new CaddyProxyController(stateDir);
      const route = { id: "a", instanceId: "i", hostname: "app-i.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off" as const };
      update = controller.upsert([route]);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await access(reloadMarker).then(() => true).catch(() => false)) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await expect(access(reloadMarker)).resolves.toBeUndefined();
      const [, routes] = await Promise.all([update, controller.routes()]);
      expect(routes).toEqual([expect.objectContaining(route)]);
    } finally {
      await update?.catch(() => undefined);
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
      if (originalMarker === undefined) delete process.env.DEVFN_TEST_RELOAD_MARKER; else process.env.DEVFN_TEST_RELOAD_MARKER = originalMarker;
      await rm(stateDir, { recursive: true, force: true });
      await rm(toolsDir, { recursive: true, force: true });
    }
  });

  it("distinguishes dead proxy owners from live PID reuse", async () => {
    await expect(proxyOwnerStatus({ pid: 2_147_483_647, birthSignature: "missing" })).resolves.toBe("dead");
    await expect(proxyOwnerStatus({ pid: process.pid, birthSignature: `${(await processBirthSignature(process.pid))!.split(":")[0]}:different-process` })).resolves.toBe("identity-mismatch");
    await expect(proxyOwnerStatus({ pid: process.pid })).resolves.toBe("unverified");
  });

  it("marks a spawned Caddy's activation uncertain before it starts, so a failed start is never replayed", async () => await withCaddyAdminPort(async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-spawn-marked-"));
    const toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-tools-"));
    const originalPath = process.env.PATH;
    const seen = path.join(toolsDir, "seen");
    try {
      // Caddy lists the state it starts with, then exits as a failed start. A
      // Caddy that cannot be stopped is kept with exactly this state.
      await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh\n[ "$1" != run ] || ls '${stateDir}' > '${seen}'\nexit 0\n`, { mode: 0o700 });
      process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
      await expect(new CaddyProxyController(stateDir).upsert([{
        id: "spawn", instanceId: "spawn", hostname: "spawn.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off",
      }])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
      expect((await readFile(seen, "utf8")).split("\n")).toEqual(expect.arrayContaining(["proxy-routes.pending.json", "proxy-routes.pending.uncertain"]));
      // A start whose Caddy exited discards the journal and its marker, so a later unmarked journal is still replayed.
      const left = await readdir(stateDir);
      expect(left).not.toContain("proxy-routes.pending.json");
      expect(left).not.toContain("proxy-routes.pending.uncertain");
      const route = { id: "later", instanceId: "later", hostname: "later.localhost", targetHost: "127.0.0.1", targetPort: 4101, tls: "off", updatedAt: "now" } as const;
      await writeFile(path.join(stateDir, "proxy-routes.pending.json"), `${JSON.stringify({ version: 1, routes: [route] })}\n`);
      await writeFile(path.join(stateDir, "proxy-owner.json"), `${JSON.stringify({ pid: process.pid, birthSignature: await processBirthSignature(process.pid), ports: requestedProxySettings() })}\n`);
      await expect(new CaddyProxyController(stateDir).routes()).resolves.toEqual([route]);
    } finally {
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
      await rm(stateDir, { recursive: true, force: true }); await rm(toolsDir, { recursive: true, force: true });
    }
  }), 150_000);

  it("clears a reused-PID owner on retry without signaling the unrelated process", async () => await withCaddyAdminPort(async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-reused-owner-"));
    const toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-tools-"));
    const originalPath = process.env.PATH;
    const ownerPath = path.join(stateDir, "proxy-owner.json");
    try {
      await writeFile(ownerPath, JSON.stringify({ pid: process.pid, birthSignature: `${(await processBirthSignature(process.pid))!.split(":")[0]}:reused-pid`, ports: requestedProxySettings() }));
      await writeFile(path.join(toolsDir, "caddy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
      await expect(new CaddyProxyController(stateDir).upsert([{
        id: "retry", instanceId: "retry", hostname: "retry.localhost", targetHost: "127.0.0.1", targetPort: 4100, tls: "off",
      }])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
      await expect(access(ownerPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await processBirthSignature(process.pid)).toBeTruthy();
    } finally {
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
      await rm(stateDir, { recursive: true, force: true }); await rm(toolsDir, { recursive: true, force: true });
    }
  }), 150_000);
});
