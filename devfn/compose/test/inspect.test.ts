import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { text } from "node:stream/consumers";
import { inspect as inspectValue } from "node:util";

import { afterAll, describe, expect, it, vi } from "vitest";

import { ContainerInspector, type ContainerInspectionHandle, type ContainerInspectionTarget, type InspectionCommandRunner } from "../src/index.js";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

const ID = "a".repeat(64);
const OTHER = "b".repeat(64);
const CREATED = "2026-01-01T00:00:00.5Z";
const SENTINEL = "do-not-return";
// The trailing NUL keeps Docker from matching a container that is only named like the ID.
const BY_ID = `/containers/${ID}%00`;

type Reply = Record<string, unknown> | "missing" | { status: number } | { text: string };
interface FakeEngine { engineId?: unknown; container?: Reply; listed?: unknown; named?: Reply; stats?: Reply; createReply?: Reply; posted?: Array<{ Labels?: object }>; contextHost?: string | Error; hangUpAfter?: string; requests?: string[]; commands?: Array<{ args: string[]; options: unknown }> }

/** One container as the engine API describes it, with fields that must never be returned. */
function container({ state, labels, ports, ...overrides }: { state?: object; labels?: object; ports?: object; [key: string]: unknown } = {}): Record<string, unknown> {
  return {
    Id: ID, Created: CREATED, RestartCount: 2, Path: SENTINEL, Args: [SENTINEL], Mounts: [{ Source: SENTINEL }],
    Config: { Env: [`TOKEN=${SENTINEL}`], Labels: { "devfn.managed": "true", "devfn.instance": "inst", "devfn.lifecycle": "db", example: SENTINEL, ...labels } },
    State: { Status: "running", ExitCode: 0, OOMKilled: false, StartedAt: "2026-01-01T00:00:01Z", FinishedAt: "0001-01-01T00:00:00Z", Health: { Status: "healthy", Log: [{ Output: SENTINEL }] }, ...state },
    NetworkSettings: { Ports: ports ?? { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "55432" }], "9/udp": null } }, ...overrides,
  };
}

const STATS = {
  id: ID, name: `/${SENTINEL}`, cpu_stats: { cpu_usage: { total_usage: 300 }, system_cpu_usage: 2_000, online_cpus: 4 }, precpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 1_000 },
  memory_stats: { usage: 5_000, limit: 9_000, stats: { inactive_file: 1_000 } }, networks: { eth0: { rx_bytes: 10, tx_bytes: 1 }, eth1: { rx_bytes: 20, tx_bytes: 2 } },
  blkio_stats: { io_service_bytes_recursive: [{ op: "read", value: 7 }, { op: "Read", value: 1 }, { op: "write", value: 3 }] }, pids_stats: { current: 4 },
};

/** An engine API on a unix socket or named pipe. `container` has the recorded ID; `named` is another container that has that ID as its name. */
async function serve(socket: string, engine: () => FakeEngine, afterInfo?: () => Promise<unknown>): Promise<Server> {
  const server = createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url!, "http://docker");
    const { engineId = "engine-1", listed = [], named = "missing", stats = STATS, hangUpAfter, requests, ...fake } = engine();
    requests?.push(`${request.method} ${pathname}`);
    const replies: Record<string, unknown> = { "/info": { ID: engineId, HttpProxy: SENTINEL }, "/containers/json": listed, [`${BY_ID}/json`]: fake.container ?? container(), [`${BY_ID}/stats`]: stats, [`/containers/${ID}/json`]: named, [`/containers/${ID}/stats`]: named, "/containers/create": fake.createReply };
    if (pathname === "/containers/json") expect(JSON.parse(searchParams.get("filters")!)).toEqual({ id: [ID] });
    if (pathname === "/containers/create") fake.posted?.push(JSON.parse(await text(request)) as { Labels?: object });
    if (pathname === "/info") await afterInfo?.();
    const reply = (replies[pathname] ?? "missing") as Reply;
    const status = reply === "missing" ? 404 : "status" in (reply as object) ? (reply as { status: number }).status : 200;
    response.writeHead(status).end(status === 200 ? (reply as { text?: string }).text ?? JSON.stringify(reply) : JSON.stringify({ message: SENTINEL }), () => { if (pathname === hangUpAfter) request.socket.destroy(); });
  });
  await new Promise<void>((resolve, reject) => { server.on("error", reject).listen(socket, resolve); });
  return server;
}

const directory = temporaryDirectories(afterAll)("dfi-");
const windows = process.platform === "win32";
const UNIX_ENDPOINT = `unix://${path.join(directory, "engine.sock")}`;
const PIPE = `devfn_test_${randomUUID()}`;
const ENDPOINT = windows ? `npipe:////./pipe/${PIPE}` : UNIX_ENDPOINT;
/** Another spelling of the endpoint that reaches the same engine; Windows ignores case in pipe names. */
const ALIAS = windows ? `npipe:////./pipe/${PIPE.toUpperCase()}` : `unix://${directory}/./engine.sock`;
let current: FakeEngine = {};
const shared = await serve(windows ? `\\\\.\\pipe\\${PIPE}` : path.join(directory, "engine.sock"), () => current);
afterAll(() => { shared.close(); });

/** An inspector whose calls the shared engine answers as described, until the next one is made. */
function inspector(engine: FakeEngine = {}, source: NodeJS.ProcessEnv = { PATH: "/bin" }): ContainerInspector {
  current = engine;
  return new ContainerInspector(async (_file, args, options) => {
    engine.commands?.push({ args, options });
    if (engine.contextHost instanceof Error) throw engine.contextHost;
    return { stdout: `${engine.contextHost ?? ENDPOINT}\n` };
  }, source);
}

const { fingerprint } = await inspector().resolveEngine({ endpoint: ENDPOINT });

function target(overrides: Partial<ContainerInspectionTarget> = {}, service: Partial<ContainerInspectionTarget["service"]> = {}): ContainerInspectionTarget {
  return { engine: { endpoint: ENDPOINT }, approvedFingerprint: fingerprint, instanceId: "inst", service: { name: "db", containerIds: [ID], preExisting: false, ...service }, ...overrides };
}

async function issue(engine: FakeEngine = {}, scope = target()): Promise<ContainerInspectionHandle> {
  const bound = await inspector(engine).bind(scope, ID);
  if (!("handle" in bound)) throw new Error(`bind failed: ${bound.reason}`);
  return bound.handle;
}

const handle = await issue();
const inspect = async (engine: FakeEngine, options?: { statistics?: boolean }) => await inspector(engine).inspect(target(), handle, options);

describe("ContainerInspector", () => {
  it("returns the documented fields and drops any other field the engine sends", async () => {
    const result = await inspect({}, { statistics: true });
    expect(result).toEqual({
      state: "ready", handle, health: "healthy", restartCount: 2, oomKilled: false, startedAt: "2026-01-01T00:00:01Z",
      ports: [{ containerPort: 5432, protocol: "tcp", hostIp: "127.0.0.1", hostPort: 55432 }],
      statistics: { cpuPercent: 40, memoryUsageBytes: 4_000, memoryLimitBytes: 9_000, networkReceivedBytes: 30, networkSentBytes: 3, blockReadBytes: 8, blockWrittenBytes: 3, pids: 4 },
    });
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it.each([
    ["running", null, "running"], ["running", "starting", "running"], ["running", "healthy", "ready"], ["running", "unhealthy", "degraded"],
    ["paused", "healthy", "degraded"], ["restarting", null, "degraded"], ["exited", null, "exited"], ["dead", null, "exited"], ["created", null, "exited"],
    ["removing", null, "unknown"], [SENTINEL, null, "unknown"], [null, null, "unknown"],
  ])("maps status %s with health %s to %s", async (status, health, state) => {
    const result = await inspect({ container: container({ state: { Status: status, Health: health ? { Status: health } : undefined } }) });
    expect(result.state).toBe(state);
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it("reports the exit only of a container that ended", async () => {
    const ended = { ExitCode: 3, FinishedAt: "2026-01-02T00:00:00Z" };
    expect(await inspect({ container: container({ state: { Status: "exited", ...ended } }) })).toMatchObject({ exitCode: 3, finishedAt: ended.FinishedAt });
    expect(await inspect({ container: container({ state: ended }) })).not.toHaveProperty("exitCode");
  });

  it("reads statistics of a running container only", async () => {
    for (const status of ["paused", "restarting", "exited"]) {
      const requests: string[] = [];
      const result = await inspect({ container: container({ state: { Status: status } }), requests }, { statistics: true });
      expect(result).not.toHaveProperty("statistics");
      expect(result).toHaveProperty("statisticsDiagnostic");
      expect(requests.some((request) => request.endsWith("/stats"))).toBe(false);
    }
  });

  it("reads statistics without a process count, network or block device", async () => {
    const { networks: _networks, pids_stats: _pids, ...rest } = STATS;
    const { statistics } = await inspect({ stats: { ...rest, blkio_stats: { io_service_bytes_recursive: null } } }, { statistics: true }) as { statistics: object };
    expect(statistics).toMatchObject({ networkReceivedBytes: 0, networkSentBytes: 0, blockReadBytes: 0, blockWrittenBytes: 0 });
    expect(statistics).not.toHaveProperty("pids");
  });

  it.each<[string, Reply]>([
    ["malformed", { text: "not json" }], ["for another container", { ...STATS, id: OTHER }], ["incomplete", { ...STATS, memory_stats: {} }], ["not numbers", { ...STATS, networks: { eth0: { rx_bytes: SENTINEL, tx_bytes: 0 } } }],
    ["oversized", { ...STATS, padding: "1".repeat(1024 * 1024) }], ["refused", { status: 500 }], ["for a container that is gone", "missing"],
  ])("keeps the state and adds a diagnostic when statistics are %s", async (_name, stats) => {
    const result = await inspect({ stats }, { statistics: true });
    expect(result).toMatchObject({ state: "ready", statisticsDiagnostic: expect.any(String) });
    expect(result).not.toHaveProperty("statistics");
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it("never reads a container that is only named like the recorded ID", async () => {
    const requests: string[] = [];
    const engine: FakeEngine = { requests, container: "missing", named: container({ Id: OTHER }) };
    expect(await inspect(engine)).toMatchObject({ state: "stale" });
    expect(await inspector(engine).bind(target(), ID)).toMatchObject({ state: "stale" });
    // The recorded container can also disappear between the inspection and the statistics.
    expect(await inspect({ ...engine, container: container(), stats: "missing" }, { statistics: true })).toMatchObject({ state: "ready", statisticsDiagnostic: expect.any(String) });
    expect(requests.filter((request) => request.includes(ID) && !request.startsWith(`GET ${BY_ID}/`))).toEqual([]);
  });

  it("does not call a container stale when the engine lists its ID but cannot look it up", async () => {
    await expect(inspect({ container: "missing", listed: [{ Id: ID }] })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
  });

  it("reports an engine that rejects a lookup by ID alone as unsupported, without another request", async () => {
    const requests: string[] = [];
    const engine: FakeEngine = { requests, container: { status: 400 }, named: container(), hangUpAfter: `${BY_ID}/json` };
    await expect(inspect(engine)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    await expect(inspector(engine).bind(target(), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    expect(requests).toEqual(["GET /info", `GET ${BY_ID}/json`, "GET /info", `GET ${BY_ID}/json`]);
  });

  it("reports a replaced, missing or no longer recorded container as stale", async () => {
    expect(await inspect({ container: container({ Created: "2026-02-02T00:00:00Z" }) })).toEqual({ state: "stale", reason: expect.stringContaining("replaced") });
    expect(await inspect({ container: "missing" })).toEqual({ state: "stale", reason: expect.any(String) });
    expect(await inspect({ container: container({ Id: OTHER }) })).toEqual({ state: "stale", reason: expect.any(String) });
    const requests: string[] = [];
    expect(await inspector({ requests }).inspect(target({}, { containerIds: [OTHER] }), handle)).toMatchObject({ state: "stale" });
    expect(await inspector({ requests }).bind(target(), OTHER)).toMatchObject({ state: "stale" });
    expect(requests).toEqual([]);
  });

  it("refuses an ambiguous container ID without calling Docker", async () => {
    const requests: string[] = [];
    for (const id of ["abc123", "db", `${ID}\n`]) expect(await inspector({ requests }).bind(target({}, { containerIds: [id] }), id)).toMatchObject({ state: "unknown" });
    expect(requests).toEqual([]);
  });

  it.each([
    ["another instance", { "devfn.instance": "other" }], ["another lifecycle", { "devfn.lifecycle": "api" }], ["no owner", { "devfn.managed": undefined }],
  ])("reports a container labelled with %s as stale", async (_name, labels) => {
    expect(await inspector({ container: container({ labels }) }).bind(target(), ID)).toMatchObject({ state: "stale" });
    expect(await inspect({ container: container({ labels }) })).toMatchObject({ state: "stale" });
  });

  it("inspects a recorded pre-existing container as not DevFn-owned", async () => {
    const unmanaged = { container: container({ Config: { Labels: null } }) };
    const recorded = target({}, { preExisting: true, createdContainerIds: [] });
    const existing = await issue(unmanaged, recorded);
    expect(existing.ownership).toEqual({ instanceId: "inst", lifecycle: "db", devfnOwned: false });
    expect(await inspector(unmanaged).inspect(recorded, existing)).toMatchObject({ state: "ready", handle: { ownership: { devfnOwned: false } } });
    // A container that DevFn added beside the pre-existing ones is its own.
    expect((await issue({}, target({}, { preExisting: true, createdContainerIds: [ID] }))).ownership.devfnOwned).toBe(true);
    // One labelled for another runtime is never read as pre-existing.
    expect(await inspector({ container: container({ labels: { "devfn.instance": "other" } }) }).bind(recorded, ID)).toMatchObject({ state: "stale" });
  });

  it("refuses a malformed handle or one that claims other ownership", async () => {
    const forged = [{ ...handle, version: 2 }, { ...handle, containerId: "abc" }, { ...handle, createdAt: "" }, { ...handle, ownership: { ...handle.ownership, devfnOwned: false } }, undefined];
    for (const value of forged) await expect(inspector().inspect(target(), value as ContainerInspectionHandle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_HANDLE_INVALID" });
  });

  it("requires an approved fingerprint before any container is read", async () => {
    const requests: string[] = [];
    const engine = inspector({ requests, engineId: "engine-2" });
    await expect(engine.bind(target({ approvedFingerprint: "" }), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_NOT_APPROVED" });
    await expect(engine.bind(target(), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    await expect(inspector({ requests }).inspect(target({ approvedFingerprint: "0".repeat(64) }), handle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    expect(requests.every((request) => request === "GET /info")).toBe(true);
  });

  // Windows has no socket file that another engine could replace while the first connection is open.
  it.skipIf(windows)("reports an engine that takes over the endpoint and never reads a container from it", async () => {
    const socket = path.join(directory, "swap.sock");
    const [approved, other]: string[][] = [[], []];
    let replacement: Server | undefined;
    let swap = false;
    const original = await serve(socket, () => ({ requests: approved }), async () => {
      if (!swap) return;
      rmSync(socket);
      replacement = await serve(socket, () => ({ requests: other, engineId: "engine-2" }));
    });
    try {
      const engine = { endpoint: `unix://${socket}` };
      const { fingerprint: approvedFingerprint } = await inspector().resolveEngine(engine);
      swap = true;
      await expect(inspector().bind(target({ engine, approvedFingerprint }), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
      expect(approved.at(-1)).toBe(`GET ${BY_ID}/json`);
      expect(other).toEqual(["GET /info"]);
    } finally { original.close(); replacement?.close(); }
  });

  it.each(["/info", `${BY_ID}/json`])("does not reconnect when the connection ends after %s", async (hangUpAfter) => {
    const requests: string[] = [];
    await expect(inspect({ requests, hangUpAfter, container: "missing" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNAVAILABLE" });
    expect(requests.at(-1)).toBe(`GET ${hangUpAfter}`);
  });

  it("resolves a context once per run and refuses one that now names another engine", async () => {
    const commands: FakeEngine["commands"] = [];
    const byContext = target({ engine: { context: "desktop" } });
    expect(await inspector({ commands }).inspect(byContext, handle, { statistics: true })).toMatchObject({ state: "ready" });
    expect(commands).toHaveLength(1);
    await expect(inspector({ contextHost: ALIAS }).inspect(byContext, handle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    await expect(inspector({ contextHost: "ssh://ci@build.example.test" }).inspect(byContext, handle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
  });

  it("accepts only one explicit local engine", async () => {
    const resolve = async (selection: unknown) => await inspector().resolveEngine(selection as { endpoint: string });
    for (const selection of [undefined, {}, { context: "a", endpoint: ENDPOINT }]) await expect(resolve(selection)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_NOT_SELECTED" });
    for (const endpoint of ["", "tcp://203.0.113.5:2376", "ssh://ci@build.example.test", "unix://relative.sock", "unix:///run/../x.sock", "unix:///run/a\n.sock", "npipe:////host/pipe/docker"]) {
      await expect(resolve({ endpoint })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    }
    await expect(resolve({ context: "--help" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    // A local endpoint that nothing serves is accepted and then found unavailable.
    for (const endpoint of [...(windows ? [] : [`unix://${directory}/no engine.sock`]), "npipe:////./pipe/devfn_test_no_engine"]) await expect(resolve({ endpoint })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNAVAILABLE" });
  });

  it("connects to no unix endpoint on Windows, where its path can name a remote pipe", async () => {
    const requests: string[] = [];
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      for (const endpoint of [UNIX_ENDPOINT, "unix:///\\host.example.test/pipe/docker", "unix:///\\host.example.test\\pipe\\docker"]) {
        await expect(inspector({ requests }).resolveEngine({ endpoint })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
        await expect(inspector({ requests, contextHost: endpoint }).resolveEngine({ context: "desktop" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
      }
      // A local pipe is still accepted, and then found unavailable.
      await expect(inspector().resolveEngine({ endpoint: "npipe:////./pipe/devfn_test_no_engine" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNAVAILABLE" });
    } finally { Object.defineProperty(process, "platform", platform); }
    expect(requests).toEqual([]);
  });

  it("sends only read requests, and resolves a context without inherited Docker variables", async () => {
    const requests: string[] = [];
    const commands: FakeEngine["commands"] = [];
    const remote = { DOCKER_HOST: "tcp://203.0.113.5:2376", DOCKER_CONTEXT: "remote", DOCKER_CONFIG: "/tmp/other", DOCKER_TLS_VERIFY: "1" };
    await inspector({ requests, commands }, { PATH: "/bin", ...remote }).inspect(target({ engine: { context: "desktop" } }), handle, { statistics: true });
    expect(requests).toEqual(["GET /info", `GET ${BY_ID}/json`, `GET ${BY_ID}/stats`, "GET /info"]);
    expect(commands).toEqual([{ args: ["context", "inspect", "desktop", "--format", "{{.Endpoints.docker.Host}}"], options: { env: { PATH: "/bin" }, timeout: 8_000, maxBuffer: 1024 * 1024, killSignal: "SIGKILL" } }]);
  });

  it.each<[string, FakeEngine]>([
    ["ENGINE_UNAVAILABLE", { container: { status: 500 } }], ["ENGINE_UNAVAILABLE", { contextHost: new Error(SENTINEL) }],
    ["OUTPUT_INVALID", { container: { text: SENTINEL } }], ["OUTPUT_INVALID", { container: { text: "1".repeat(1024 * 1024 + 1) } }], ["OUTPUT_INVALID", { container: { text: "[]" } }], ["OUTPUT_INVALID", { container: "missing", listed: {} }],
    ["OUTPUT_INVALID", { contextHost: Object.assign(new Error(SENTINEL), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }) }],
  ])("reports DEVFN_INSPECT_%s without the engine's own text (%#)", async (code, engine) => {
    const error = await inspector(engine).inspect(target({ engine: { context: "desktop" } }), handle).catch((reason: unknown) => reason) as Error;
    expect(error).toMatchObject({ code: `DEVFN_INSPECT_${code}` });
    expect(`${error.stack}${JSON.stringify(error)}`).not.toContain(SENTINEL);
  });

  it("refuses an engine without a usable identity and drops malformed values", async () => {
    for (const engineId of ["", "<no value>", null, 7]) await expect(inspector({ engineId }).resolveEngine({ endpoint: ENDPOINT })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    const valid = { HostIp: "::1", HostPort: "443" };
    const bindings = [{ HostIp: SENTINEL, HostPort: "80" }, ...["70000", "0", "", "1e3", true, 443].map((HostPort) => ({ HostIp: "::1", HostPort })), ...[false, 0, null, undefined].map((HostIp) => ({ HostIp, HostPort: "80" })), null, valid, { HostIp: "", HostPort: "8443" }];
    const ports = { "80/tcp": bindings, "0/tcp": [valid], "99999/tcp": [valid], [SENTINEL]: [valid] };
    const result = await inspect({ container: container({ RestartCount: "2", state: { StartedAt: SENTINEL, Health: { Status: SENTINEL } }, ports }) });
    expect(result).toEqual({ state: "running", handle, health: "none", oomKilled: false, ports: [{ containerPort: 80, protocol: "tcp", hostIp: "::1", hostPort: 443 }, { containerPort: 80, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 8443 }] });
  });

  it("says when it lists only some of the published ports", async () => {
    const ports = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`${index + 1}/tcp`, [{ HostIp: "127.0.0.1", HostPort: String(index + 1000) }]]));
    const result = await inspect({ container: container({ ports }) });
    expect(result).toMatchObject({ portsTruncated: true });
    expect("ports" in result && result.ports).toHaveLength(64);
  });
});

// Opt in by naming a local engine, for example DEVFN_REAL_ENGINE=unix:///var/run/docker.sock.
const realEngine = process.env.DEVFN_REAL_ENGINE;
const MARKER = "devfn.test.fixture";

/**
 * Changes containers over one connection that is identified first and never reopened,
 * so an engine that takes over the endpoint is never changed.
 */
async function fixtureEngine({ endpoint, fingerprint: approved }: { endpoint: string; fingerprint: string }) {
  let opened = false;
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = (_options, done) => {
    if (opened) { done?.(new Error("The fixture's engine connection ended."), undefined as never); return undefined; }
    opened = true;
    return connect(endpoint.replace(/^(?:unix|npipe):\/\//, ""));
  };
  // Errors name only the operation and the HTTP status: a response, or an error made from one, can contain sensitive engine output.
  const call = async (operation: string, method: string, url: string, body?: object): Promise<{ status: number; body: string }> => {
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        httpRequest({ agent, method, path: url, signal: AbortSignal.timeout(30_000), headers: { host: "docker", "content-type": "application/json" } }, resolve).on("error", reject).end(body && JSON.stringify(body));
      });
      return { status: response.statusCode!, body: await text(response) };
    } catch { throw new Error(`Could not ${operation}: the engine did not answer.`); }
  };
  const change = async (operation: string, method: string, url: string, body?: object): Promise<string> => {
    const reply = await call(operation, method, url, body);
    if (reply.status >= 300) throw new Error(`Could not ${operation}: HTTP ${reply.status}.`);
    return reply.body;
  };
  /** The reply's fields; one that is not a JSON object has none. */
  const fields = (body: string): Record<string, unknown> => {
    try { return Object(JSON.parse(body)) as Record<string, unknown>; } catch { return {}; }
  };
  const { ID: engineId } = fields((await call("identify the engine", "GET", "/info")).body);
  if (createHash("sha256").update(`devfn-engine-v1\0${String(engineId)}\0${endpoint}`).digest("hex") !== approved) { agent.destroy(); throw new Error("The fixture reached another engine."); }
  const created = new Set<string>();
  return {
    pullImage: async () => { if ((await call("find the test image", "GET", "/images/busybox:latest/json")).status === 404) await change("pull the test image", "POST", "/images/create?fromImage=busybox&tag=latest"); },
    create: async (name: string, options: { Labels?: object; [key: string]: unknown } = {}) => {
      // Only the container made by this request can have this label.
      const marker = randomUUID();
      const { Id } = fields(await change("create a test container", "POST", `/containers/create?name=${name}`, { Image: "busybox:latest", Cmd: ["sleep", "120"], ...options, Labels: { ...options.Labels, [MARKER]: marker } }));
      const byHand = `remove the test container ${name} by hand if it exists.`;
      // Later requests put the ID in their path, so anything else could name another container.
      if (typeof Id !== "string" || !/^[0-9a-f]{64}$/.test(Id)) throw new Error(`The engine returned no usable ID; ${byHand}`);
      // Until the container with this ID shows the label, it may be someone else's and is never changed.
      const made = await call("read the test container", "GET", `/containers/${Id}%00/json`).catch(() => undefined);
      const { Id: readId, Config } = fields(made?.status === 200 ? made.body : "");
      const { Labels } = Object(Config) as { Labels?: Record<string, unknown> | null };
      if (readId !== Id || Labels?.[MARKER] !== marker) throw new Error(`The engine returned an ID that is not verified as the test container's; ${byHand}`);
      created.add(Id);
      return Id;
    },
    start: async (id: string) => { await change("start the test container", "POST", `/containers/${id}%00/start`); },
    pause: async (id: string) => { await change("pause the test container", "POST", `/containers/${id}%00/pause`); },
    // The NUL limits the removal to the container with this ID, as in the inspector.
    remove: async (id: string) => { await change("remove the test container", "DELETE", `/containers/${id}%00?force=true`); created.delete(id); },
    /** Removes only what is still there; a removal that fails is reported without hiding the test's own error. */
    async close() {
      for (const id of created) await this.remove(id).catch((error: unknown) => { console.warn(`${(error as Error).message} Container ${id} may still exist.`); });
      agent.destroy();
    },
  };
}

describe("fixtureEngine", () => {
  it.each([`${OTHER}/json?`, `${OTHER}#`, OTHER.slice(1), `${OTHER}\n`, [OTHER], undefined])("changes nothing by a malformed ID from the engine (%#)", async (Id) => {
    const requests: string[] = [];
    current = { requests, createReply: { Id } };
    const fixture = await fixtureEngine({ endpoint: ENDPOINT, fingerprint });
    await expect(fixture.create("devfn-inspect-test-fake")).rejects.toThrow("no usable ID");
    await fixture.close();
    expect(requests).toEqual(["GET /info", "POST /containers/create"]);
  });

  it.each<[string, Reply]>([
    ["is not the one it created", container()], ["has another ID", container({ Id: OTHER })], ["cannot be read", { status: 500 }], ["does not exist", "missing"],
  ])("never changes or removes a container that %s", async (_name, reply) => {
    const requests: string[] = [];
    current = { requests, createReply: { Id: ID }, container: reply };
    const fixture = await fixtureEngine({ endpoint: ENDPOINT, fingerprint });
    await expect(fixture.create("devfn-inspect-test-fake")).rejects.toThrow("not verified");
    await fixture.close();
    expect(requests).toEqual(["GET /info", "POST /containers/create", `GET ${BY_ID}/json`]);
  });

  it("reports a failed step by its name and HTTP status, without the engine's own text", async () => {
    const requests: string[] = [];
    const posted: Array<{ Labels?: object }> = [];
    // The created container has the labels it was created with; every change to it is refused.
    current = { requests, posted, createReply: { Id: ID }, get container() { return container({ labels: posted[0]?.Labels }); } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const fixture = await fixtureEngine({ endpoint: ENDPOINT, fingerprint });
      expect(await fixture.create("devfn-inspect-test-fake")).toBe(ID);
      await expect(fixture.start(ID)).rejects.toThrow(/^Could not start the test container: HTTP 404\.$/);
      await fixture.close();
      expect(warn.mock.calls).toEqual([[`Could not remove the test container: HTTP 404. Container ${ID} may still exist.`]]);
      expect(requests.slice(-2)).toEqual([`POST ${BY_ID}/start`, `DELETE ${BY_ID}`]);
    } finally { warn.mockRestore(); }
  });

  it.each<[string, FakeEngine]>([
    ["reached another engine", { engineId: SENTINEL }], ["no usable ID", { createReply: { text: SENTINEL } }], ["HTTP 500", { createReply: { status: 500 } }], ["did not answer", { hangUpAfter: "/info" }],
  ])("says that it %s without the engine's own text", async (message, engine) => {
    current = engine;
    const error = await fixtureEngine({ endpoint: ENDPOINT, fingerprint })
      .then(async (fixture) => await fixture.create("devfn-inspect-test-fake").finally(async () => await fixture.close()))
      .catch((reason: unknown) => reason) as Error;
    expect(error.message).toContain(message);
    expect(inspectValue(error)).not.toContain(SENTINEL);
  });
});

describe.skipIf(!realEngine)("ContainerInspector on a real local engine", () => {
  it("inspects, detects a pause and reports a removed container as stale, also when its ID becomes a name", async () => {
    const real = new ContainerInspector();
    const engine = { endpoint: realEngine! };
    // Refuses an endpoint that is not local before anything is created on it.
    const resolved = await real.resolveEngine(engine);
    const fixture = await fixtureEngine(resolved);
    try {
      await fixture.pullImage();
      const labels = { "devfn.managed": "true", "devfn.instance": "inst", "devfn.lifecycle": "db" };
      const id = await fixture.create(`devfn-inspect-test-${randomUUID()}`, {
        Labels: labels, Env: [`TOKEN=${SENTINEL}`], ExposedPorts: { "80/tcp": {} }, HostConfig: { PortBindings: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] } },
      });
      await fixture.start(id);
      const scope = target({ engine, approvedFingerprint: resolved.fingerprint }, { containerIds: [id] });
      const bound = await real.bind(scope, id);
      if (!("handle" in bound)) throw new Error(bound.reason);
      const running = await real.inspect(scope, bound.handle, { statistics: true });
      expect(running).toMatchObject({ state: "running", health: "none", restartCount: 0, ports: [{ containerPort: 80, hostIp: "127.0.0.1" }], statistics: { pids: 1, memoryLimitBytes: expect.any(Number) } });
      expect(JSON.stringify(running)).not.toContain(SENTINEL);
      await fixture.pause(id);
      const paused = await real.inspect(scope, bound.handle, { statistics: true });
      expect(paused).toMatchObject({ state: "degraded" });
      expect(paused).not.toHaveProperty("statistics");
      await fixture.remove(id);
      expect(await real.inspect(scope, bound.handle)).toMatchObject({ state: "stale" });
      await fixture.create(id, { Labels: labels });
      expect(await real.inspect(scope, bound.handle, { statistics: true })).toEqual({ state: "stale", reason: "Container does not exist on the approved engine." });
    } finally { await fixture.close(); }
  }, 60_000);
});
