import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@devfn/proxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devfn/proxy")>();
  return {
    ...actual,
    // Registered fixture domains resolve to loopback.
    verifyLocalDns: async () => undefined,
    // The command stub stands in for a Caddy that holds its listeners and serves what it is given.
    CaddyProxyController: class extends actual.CaddyProxyController {
      constructor(stateDir: string) { super(stateDir, (async () => [{ address: "127.0.0.1", family: 4 }]) as never, undefined, async () => true, async () => true); }
      // Physical owner and listener preflight is covered by the proxy suites.
      override async assertActivationReady(): Promise<void> {}
    },
  };
});

import { validateDevFnConfig, type DevFnConfig } from "@devfn/config";
import { requestedProxySettings } from "@devfn/ports";
import { processBirthSignature, processGroupStatus } from "@devfn/processes";
import { publishTunnelRoutes, readTunnelBindings, readTunnelState, recoverTunnel, registerTunnelBinding, tunnelPaths, withdrawTunnelRoutes, type TunnelBinding } from "@devfn/proxy/tunnel";
import { DevFnOrchestrator, planPublicUrls, readReceipt, registerDomain, resolveInstanceIdentity, writeReceipt, type TunnelOverrides } from "../src/index.js";
import { FakeTunnelProvider, ngrokFixtureBinding, writeConnectorScript } from "../../proxy/test/fixtures/tunnel.js";

const CADDY_STUB = "#!/bin/sh\ncase \"$1\" in version|validate|reload) exit 0;; esac\nexit 1\n";
// The fixture server records the environment it started with.
const SERVER = "import { writeFileSync } from 'node:fs'; import { createServer } from 'node:http'; writeFileSync('started-env.json', JSON.stringify(process.env)); createServer((_request, response) => response.end('ready')).listen(Number(process.env.DEVFN_PORT_WEB), '127.0.0.1');\n";

/** A fake provider that, like ngrok ephemeral endpoints, assigns each hostname a URL once its connector is ready. */
class AssigningProvider extends FakeTunnelProvider {
  public assigned = 0;
  public assignedUrls(_binding: TunnelBinding, _port: number, hostnames: readonly string[]): Promise<Record<string, string>> {
    this.assigned += 1;
    return Promise.resolve(Object.fromEntries(hostnames.map((hostname, index) => [hostname, `https://assigned-${this.assigned}-${index}.ngrok-free.app`])));
  }
}

let root: string;
let stateDir: string;
let provider: AssigningProvider;
let overrides: TunnelOverrides;
let originalPath: string | undefined;

const manifest = (tunnel: Record<string, unknown>, env: Record<string, string> = {}, hostnames: Record<string, Record<string, string>> = { web: { target: "web", path: "/app" } }): DevFnConfig => validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { web: {} },
  processes: { web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["web"], env, health: { type: "http", port: "web", timeoutMs: 20_000 } } },
  profiles: { default: { processes: ["web"], proxy: true }, share: { processes: ["web"], proxy: true, tunnel } },
  hostnames });

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "devfn-ngrok-lifecycle-")));
  stateDir = path.join(root, "state");
  provider = new AssigningProvider(await writeConnectorScript(root));
  overrides = { provider, readyTimeoutMs: 5_000, originCa: async () => "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n", probeOrigin: async () => undefined };
  originalPath = process.env.PATH;
  await mkdir(stateDir, { recursive: true });
  const identity = await resolveInstanceIdentity("fixture", root);
  await registerTunnelBinding(stateDir, ngrokFixtureBinding(identity.repositoryIdentity, "reserved", "share"));
  await registerTunnelBinding(stateDir, ngrokFixtureBinding(identity.repositoryIdentity, "ephemeral", "eph"));
});

afterEach(async () => {
  for (const name of ["share", "eph"]) {
    const state = await readTunnelState(stateDir, name).catch(() => undefined);
    for (const record of [state?.connector, ...(state?.retired ?? [])]) if (record) { try { process.kill(-record.pid, "SIGKILL"); } catch { /* gone */ } }
  }
  if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  await rm(root, { recursive: true, force: true });
});

/** A Caddy that accepts what it is given, owned by this process, and the fixture server. */
async function stubLifecycleHost(): Promise<void> {
  const toolsDir = path.join(root, "tools");
  await mkdir(toolsDir);
  await writeFile(path.join(root, "server.mjs"), SERVER);
  await writeFile(path.join(toolsDir, "caddy"), CADDY_STUB, { mode: 0o700 });
  process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
  await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature: await processBirthSignature(process.pid), ports: requestedProxySettings() }));
}

it("gives consumers a reserved ngrok endpoint's deterministic public URL before start, and records the same URL", async () => {
  const config = manifest({ binding: "share", routes: ["web"] }, { CALLBACK_URL: "{{env.DEVFN_PUBLIC_URL_WEB}}/callback" });
  const planned = await planPublicUrls({ config, root, profile: "share", stateDir });
  expect(planned).toMatchObject({ binding: "share", timing: "pre-start" });
  expect(planned.urls.web).toMatch(/^https:\/\/web-devfn-ngrok-lifecycle-[a-z0-9-]+-[a-f0-9]{20}\.ngrok\.example\.test\/app$/);
  expect(planned).not.toHaveProperty("assignedAfterStart");

  await stubLifecycleHost();
  const orchestrator = new DevFnOrchestrator(overrides);
  const started = await orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true });
  const env = JSON.parse(await readFile(path.join(root, "started-env.json"), "utf8")) as Record<string, string>;
  expect(env.DEVFN_PUBLIC_URL_WEB).toBe(planned.urls.web);
  expect(env.CALLBACK_URL).toBe(`${planned.urls.web}/callback`);
  expect(started).toMatchObject({ state: "ready", publicUrls: planned.urls, tunnel: { binding: "share", urlTiming: "pre-start", hostnames: [new URL(planned.urls.web).hostname] } });
  await orchestrator.down({ config, root, stateDir });
}, 60_000);

it("starts nothing when an ephemeral endpoint is not selected explicitly or its URL is needed before start", async () => {
  // Without --allow-public nothing is read, whatever the binding.
  const unselected = manifest({ binding: "eph", routes: ["web"] });
  await expect(new DevFnOrchestrator(overrides).up({ config: unselected, root, profile: "share", stateDir }))
    .rejects.toMatchObject({ code: "DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED" });
  await expect(new DevFnOrchestrator(overrides).up({ config: unselected, root, profile: "share", stateDir, allowPublic: true }))
    .rejects.toThrow("assigns public URLs only after its connector starts (ephemeral endpoints); select it explicitly with profiles.share.tunnel.ephemeral: true");
  await expect(new DevFnOrchestrator(overrides).up({ config: manifest({ binding: "share", routes: ["web"], ephemeral: true }), root, profile: "share", stateDir, allowPublic: true }))
    .rejects.toThrow("binding share has deterministic URLs");
  const consumer = manifest({ binding: "eph", routes: ["web"], ephemeral: true }, { CALLBACK_URL: "{{env.DEVFN_PUBLIC_URL_WEB}}/callback" });
  await expect(new DevFnOrchestrator(overrides).up({ config: consumer, root, profile: "share", stateDir, allowPublic: true }))
    .rejects.toThrow("processes.web.env: DEVFN_PUBLIC_URL_WEB is the public URL of ephemeral tunnel route web, which the provider assigns only after startup");
  const argv = manifest({ binding: "eph", routes: ["web"], ephemeral: true });
  argv.processes!.web.command = [process.execPath, "server.mjs", "--public={{env.DEVFN_PUBLIC_URL_WEB}}"];
  await expect(new DevFnOrchestrator(overrides).up({ config: argv, root, profile: "share", stateDir, allowPublic: true })).rejects.toThrow("processes.web.command: DEVFN_PUBLIC_URL_WEB");
  // No lease, process, connector or provider call happened.
  expect(provider.calls).toEqual([]);
  await expect(access(path.join(stateDir, "registry.json"))).rejects.toThrow();
  await expect(access(path.join(stateDir, "tunnel-owners"))).rejects.toThrow();
  await expect(access(path.join(root, "started-env.json"))).rejects.toThrow();
});

it("publishes an ephemeral endpoint's URL only to runtime outputs once its connector reports it", async () => {
  const config = manifest({ binding: "eph", routes: ["web"], ephemeral: true });
  expect(await planPublicUrls({ config, root, profile: "share", stateDir })).toEqual({ binding: "eph", timing: "post-start", urls: {}, assignedAfterStart: ["web"] });
  await stubLifecycleHost();
  const orchestrator = new DevFnOrchestrator(overrides);
  const started = await orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true });
  const hostname = started.tunnel!.hostnames[0];
  expect(hostname).toMatch(/\.eph\.ngrok\.devfn\.internal$/);
  expect(started).toMatchObject({ state: "ready", publicUrls: { web: "https://assigned-1-0.ngrok-free.app/app" }, tunnel: { binding: "eph", urlTiming: "post-start" } });
  const env = JSON.parse(await readFile(path.join(root, "started-env.json"), "utf8")) as Record<string, string>;
  expect(Object.keys(env).filter((key) => key.startsWith("DEVFN_PUBLIC_URL_"))).toEqual([]);
  expect((await readTunnelState(stateDir, "eph")).connector!.urls).toEqual({ [hostname]: "https://assigned-1-0.ngrok-free.app" });
  expect(await orchestrator.status({ config, root })).toMatchObject({ state: "ready", publicUrls: { web: "https://assigned-1-0.ngrok-free.app/app" } });
  expect(await orchestrator.status({ config, root })).not.toHaveProperty("publicUrlsChanged");
  await orchestrator.down({ config, root, stateDir });
}, 60_000);

it("keeps one worktree ready with its current ephemeral URLs across another owner's publish, withdrawal and connector recovery", async () => {
  const config = manifest({ binding: "eph", routes: ["web"], ephemeral: true });
  await stubLifecycleHost();
  const orchestrator = new DevFnOrchestrator(overrides);
  const started = await orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true });
  const [hostname] = started.tunnel!.hostnames;
  const binding = (await readTunnelBindings(stateDir)).find((item) => item.name === "eph")!;
  // Another worktree's lifecycle on the same binding, which may still run.
  const other = `web-other-0123456789abcdef0123.${binding.domain}`;
  const service = { ...overrides, stateDir, binding, ownerMayRun: async (ownerId: string) => await Promise.resolve(ownerId === started.instanceId || ownerId === "other-worktree") };
  const current = async () => `${(await readTunnelState(stateDir, "eph")).connector!.urls![hostname]}/app`;
  const expectReady = async (extra: { publicUrlsChanged?: boolean } = {}) => {
    const web = await current();
    await expect.poll(() => orchestrator.status({ config, root }), { timeout: 5_000 })
      .toMatchObject({ state: "ready", publicUrls: { web }, ...extra });
  };
  // Each restart of the shared connector reassigns this worktree's URL, without ending its exposure or its readiness.
  await publishTunnelRoutes(service, "other-worktree", [other]);
  expect(await current()).not.toBe(started.publicUrls!.web);
  await expectReady({ publicUrlsChanged: true });
  await withdrawTunnelRoutes(service, "other-worktree");
  await expectReady();
  await publishTunnelRoutes(service, "other-worktree", [other]);
  process.kill(-(await readTunnelState(stateDir, "eph")).connector!.pid, "SIGKILL");
  await vi.waitFor(async () => expect(await orchestrator.status({ config, root })).toMatchObject({ state: "degraded" }), { timeout: 5_000 });
  await recoverTunnel(service);
  await expectReady();
  // up keeps the ready lifecycle and the other worktree's connector, and records the current URLs.
  const connector = (await readTunnelState(stateDir, "eph")).connector!;
  await expect(orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true })).resolves.toMatchObject({ alreadyRunning: true });
  await expect(orchestrator.up({ config, root, profile: "share", stateDir })).rejects.toMatchObject({ code: "DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED" });
  expect((await readTunnelState(stateDir, "eph")).connector).toEqual(connector);
  expect(await readReceipt(config, root, started.instanceId)).toMatchObject({ invocationId: started.invocationId, publicUrls: { web: await current() } });
  expect(await orchestrator.status({ config, root })).not.toHaveProperty("publicUrlsChanged");
  await withdrawTunnelRoutes(service, "other-worktree");
  await orchestrator.down({ config, root, stateDir });
}, 90_000);

it("keeps a worktree ready once recovery promotes a launch an interrupted transition left unread", async () => {
  const config = manifest({ binding: "eph", routes: ["web"], ephemeral: true });
  await stubLifecycleHost();
  const orchestrator = new DevFnOrchestrator(overrides);
  const started = await orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true });
  const [hostname] = started.tunnel!.hostnames;
  const binding = (await readTunnelBindings(stateDir)).find((item) => item.name === "eph")!;
  // The journal as a recovery interrupted after recording its launched connector, before reading its URLs and committing, leaves it.
  const state = await readTunnelState(stateDir, "eph");
  const { urls: _urls, readBack: _readBack, ...launched } = state.connector!;
  await writeFile(tunnelPaths(stateDir, "eph").state, JSON.stringify({ ...state, connector: undefined, retired: [launched] }), { mode: 0o600 });
  expect(await orchestrator.status({ config, root })).toMatchObject({ state: "degraded" });
  await recoverTunnel({ ...overrides, stateDir, binding, ownerMayRun: async (ownerId: string) => await Promise.resolve(ownerId === started.instanceId) });
  const connector = (await readTunnelState(stateDir, "eph")).connector!;
  expect(connector).toMatchObject({ pid: launched.pid, urls: { [hostname]: "https://assigned-2-0.ngrok-free.app" } });
  expect(await orchestrator.status({ config, root })).toMatchObject({ state: "ready", publicUrls: { web: "https://assigned-2-0.ngrok-free.app/app" } });
  await orchestrator.down({ config, root, stateDir });
}, 60_000);

it("reports ephemeral URLs route by route from the running connector, including routes that share one host label", async () => {
  // Routes share a host label through a registered local domain; the public hostname follows the label.
  const identity = await resolveInstanceIdentity("fixture", root);
  await registerDomain(stateDir, { domain: "dev.example.test", projectId: "fixture", repositoryIdentity: identity.repositoryIdentity, tls: "internal" },
    (async () => [{ address: "127.0.0.1", family: 4 }]) as never);
  const domain = "dev.example.test";
  const config = manifest({ binding: "eph", routes: ["web", "api", "admin"], ephemeral: true }, {},
    { web: { target: "web", domain, host: "web", path: "/app" }, api: { target: "web", domain, host: "web", path: "/api" }, admin: { target: "web", domain, host: "admin" } });
  await stubLifecycleHost();
  const orchestrator = new DevFnOrchestrator(overrides);
  const started = await orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true });
  const connector = (await readTunnelState(stateDir, "eph")).connector!;
  const host = (prefix: string) => started.tunnel!.hostnames.find((name) => name.startsWith(`${prefix}-`))!;
  expect(started.tunnel!.hostnames).toHaveLength(2);
  expect(started.publicUrls).toEqual({ web: `${connector.urls![host("web")]}/app`, api: `${connector.urls![host("web")]}/api`, admin: connector.urls![host("admin")] });
  expect(await orchestrator.status({ config, root })).toMatchObject({ state: "ready" });
  // A ready lifecycle is kept by a plain up, not replaced: the shared connector and every worktree's URLs stay.
  await expect(orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true })).resolves.toMatchObject({ alreadyRunning: true });
  expect((await readReceipt(config, root, started.instanceId))!.invocationId).toBe(started.invocationId);
  expect((await readTunnelState(stateDir, "eph")).connector).toMatchObject({ pid: connector.pid, urls: connector.urls });
  // Status reports each route's URL from its own hostname as served now, whatever the receipt holds.
  const receipt = (await readReceipt(config, root, started.instanceId))!;
  await writeReceipt({ ...receipt, publicUrls: { ...receipt.publicUrls, web: receipt.publicUrls!.admin, admin: receipt.publicUrls!.web } });
  expect(await orchestrator.status({ config, root })).toMatchObject({ state: "ready", publicUrls: started.publicUrls, publicUrlsChanged: true });
  await writeReceipt(receipt);
  const journal = tunnelPaths(stateDir, "eph").state;
  const state = JSON.parse(await readFile(journal, "utf8")) as { connector: { urls: Record<string, string> } };
  const edit = async (urls: Record<string, string>) => await writeFile(journal, JSON.stringify({ ...state, connector: { ...state.connector, urls } }), { mode: 0o600 });
  await edit({ ...connector.urls, [host("admin")]: "https://reassigned.ngrok-free.app" });
  expect(await orchestrator.status({ config, root })).toMatchObject({ state: "ready", publicUrls: { ...started.publicUrls, admin: "https://reassigned.ngrok-free.app" }, publicUrlsChanged: true });
  // A route hostname the connector serves without a URL of its own, or with another hostname's, is not ready.
  await edit({ [host("web")]: connector.urls![host("web")] });
  expect(await orchestrator.status({ config, root })).toMatchObject({ state: "degraded" });
  await edit({ [host("web")]: connector.urls![host("web")], [host("admin")]: connector.urls![host("web")] });
  expect(await orchestrator.status({ config, root })).toMatchObject({ state: "degraded" });
  await edit(connector.urls!);
  expect(await orchestrator.status({ config, root })).toMatchObject({ state: "ready", publicUrls: started.publicUrls });
  await orchestrator.down({ config, root, stateDir });
}, 60_000);

it("keeps a reserved endpoint's pre-start URL for consumers across replacement and crash recovery", async () => {
  const config = manifest({ binding: "share", routes: ["web"] }, { CALLBACK_URL: "{{env.DEVFN_PUBLIC_URL_WEB}}/callback" });
  const planned = (await planPublicUrls({ config, root, profile: "share", stateDir })).urls.web;
  await stubLifecycleHost();
  const orchestrator = new DevFnOrchestrator(overrides);
  const startedEnv = async () => JSON.parse(await readFile(path.join(root, "started-env.json"), "utf8")) as Record<string, string>;
  await orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true });
  await rm(path.join(root, "started-env.json"));
  // Replacement validates the new lifecycle with the same public template inputs before stopping the old one.
  const replaced = await orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true, replace: true });
  expect((await startedEnv()).CALLBACK_URL).toBe(`${planned}/callback`);
  expect(replaced.publicUrls).toEqual({ web: planned });
  // A crashed consumer is recovered by an explicit replacement through the same replacement validation.
  process.kill(-replaced.processes[0].pid, "SIGKILL");
  // Gone as DevFn judges a group: a zombie a non-reaping PID 1 keeps has exited, a live member has not.
  await vi.waitFor(async () => expect(await processGroupStatus(replaced.processes[0].pid)).toBe("exited"), { timeout: 5_000 });
  await rm(path.join(root, "started-env.json"));
  const recovered = await orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true, replace: true });
  expect(recovered.invocationId).not.toBe(replaced.invocationId);
  expect((await startedEnv()).CALLBACK_URL).toBe(`${planned}/callback`);
  expect(recovered).toMatchObject({ state: "ready", publicUrls: { web: planned } });
  await orchestrator.down({ config, root, stateDir });
}, 90_000);

it("rejects an ephemeral URL reference on replacement while the running lifecycle keeps serving", async () => {
  const config = manifest({ binding: "eph", routes: ["web"], ephemeral: true });
  await stubLifecycleHost();
  const orchestrator = new DevFnOrchestrator(overrides);
  const started = await orchestrator.up({ config, root, profile: "share", stateDir, allowPublic: true });
  const consumer = manifest({ binding: "eph", routes: ["web"], ephemeral: true }, { CALLBACK_URL: "{{env.DEVFN_PUBLIC_URL_WEB}}/callback" });
  await expect(orchestrator.up({ config: consumer, root, profile: "share", stateDir, allowPublic: true, replace: true }))
    .rejects.toThrow("processes.web.env: DEVFN_PUBLIC_URL_WEB is the public URL of ephemeral tunnel route web");
  expect(process.kill(started.processes[0].pid, 0)).toBe(true);
  const connector = (await readTunnelState(stateDir, "eph")).connector!;
  expect(process.kill(connector.pid, 0)).toBe(true);
  expect(connector.urls).toEqual({ [started.tunnel!.hostnames[0]]: "https://assigned-1-0.ngrok-free.app" });
  await orchestrator.down({ config, root, stateDir });
}, 60_000);

it("rejects a Compose interpolation of an ephemeral URL from the real Compose source before any state", async () => {
  const config = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { web: {} },
    processes: { web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["web"], health: { type: "http", port: "web", timeoutMs: 20_000 } } },
    services: { consumer: { adapter: "compose", service: "consumer", dependsOn: ["web"] } },
    defaultProfile: "share", profiles: { share: { processes: ["web"], services: ["consumer"], proxy: true, tunnel: { binding: "eph", routes: ["web"], ephemeral: true } } },
    hostnames: { web: { target: "web", path: "/app" } } });
  await writeFile(path.join(root, "compose.yaml"), "services:\n  consumer:\n    image: busybox\n    environment:\n      CALLBACK: ${DEVFN_PUBLIC_URL_WEB}/callback\n");
  await expect(new DevFnOrchestrator(overrides).up({ config, root, profile: "share", stateDir, allowPublic: true }))
    .rejects.toThrow("services.consumer.compose: DEVFN_PUBLIC_URL_WEB is the public URL of ephemeral tunnel route web");
  expect(provider.calls).toEqual([]);
  await expect(access(path.join(stateDir, "registry.json"))).rejects.toThrow();
  await expect(access(path.join(stateDir, "tunnel-owners"))).rejects.toThrow();
});

it("rejects a Compose ephemeral URL reference before Docker when the manifest also references a sibling URL", async () => {
  const config = validateDevFnConfig({ version: 1, project: { id: "fixture" }, ports: { web: {}, api: {} },
    processes: { web: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["web"], env: { API: "{{env.DEVFN_URL_API}}" }, dependsOn: ["api"], health: { type: "http", port: "web", timeoutMs: 20_000 } },
      api: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["api"], health: { type: "http", port: "api", timeoutMs: 20_000 } } },
    services: { consumer: { adapter: "compose", service: "consumer", dependsOn: ["web"] } },
    defaultProfile: "share", profiles: { share: { processes: ["web", "api"], services: ["consumer"], proxy: true, tunnel: { binding: "eph", routes: ["web"], ephemeral: true } } },
    hostnames: { web: { target: "web", path: "/app" } } });
  await writeFile(path.join(root, "compose.yaml"), "services:\n  consumer:\n    image: busybox\n    environment:\n      CALLBACK: ${DEVFN_PUBLIC_URL_WEB}/callback\n");
  // A Docker that fails would otherwise replace the clear message with its own.
  const toolsDir = path.join(root, "tools");
  await mkdir(toolsDir);
  await writeFile(path.join(toolsDir, "docker"), "#!/bin/sh\necho 'fixture docker unavailable' >&2\nexit 1\n", { mode: 0o700 });
  process.env.PATH = `${toolsDir}${path.delimiter}${originalPath ?? ""}`;
  await expect(new DevFnOrchestrator(overrides).up({ config, root, profile: "share", stateDir, allowPublic: true }))
    .rejects.toThrow("services.consumer.compose: DEVFN_PUBLIC_URL_WEB is the public URL of ephemeral tunnel route web");
  expect(provider.calls).toEqual([]);
  await expect(access(path.join(stateDir, "registry.json"))).rejects.toThrow();
  await expect(access(path.join(stateDir, "tunnel-owners"))).rejects.toThrow();
});
