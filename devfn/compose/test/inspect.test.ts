import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { inspect as inspectValue } from "node:util";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { ContainerInspector, type ContainerInspectionHandle, type ContainerInspectionTarget } from "../src/index.js";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

const files = vi.hoisted(() => ({
  afterLstat: undefined as (() => Promise<unknown>) | undefined, beforeOpen: undefined as (() => void) | undefined, afterOpen: undefined as (() => void) | undefined, openInstead: undefined as string | undefined, owner: undefined as { folder: string; uid: bigint } | undefined, opened: [] as Array<{ fd: number }>, redirect: new Map<string, string>(),
  /** A call that never returns, and what it reports once it is reached. */
  hang: undefined as { call: "realpath" | "lstat" | "open"; reached: () => void } | undefined,
  stop: async (call: string) => { if (files.hang?.call === call) { files.hang.reached(); await new Promise(() => undefined); } },
}));
/** The real file system, with a step after the socket is examined or before a file is opened, calls that hang, and paths that stand for another one. */
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    realpath: async (file: string) => { await files.stop("realpath"); return await real.realpath(files.redirect.get(file) ?? file); },
    open: async (...parameters: Parameters<typeof real.open>) => { await files.stop("open"); files.beforeOpen?.(); const opened = await real.open(files.openInstead ?? parameters[0], ...parameters.slice(1) as []); files.opened.push(opened); files.afterOpen?.(); return opened; },
    lstat: async (file: string, options: { bigint: true }) => {
      await files.stop("lstat");
      const found = await real.lstat(file, options);
      if (files.owner?.folder === file) (found as unknown as { uid: bigint }).uid = files.owner.uid;
      if (!found.isSocket()) return found;
      const step = files.afterLstat;
      files.afterLstat = undefined;
      await step?.();
      return found;
    },
  };
});

const sockets = vi.hoisted(() => ({ onConnect: undefined as (() => void) | undefined }));
/** The real network, with a step at the moment a connection is made, before anything else sees it. */
vi.mock("node:net", async (original) => {
  const real = await original<typeof import("node:net")>();
  return { ...real, connect: (file: string) => { const stream = real.connect(file); if (sockets.onConnect) stream.once("connect", sockets.onConnect); return stream; } };
});

const ID = "a".repeat(64);
const OTHER = "b".repeat(64);
const CREATED = "2026-01-01T00:00:00.5Z";
const SENTINEL = "do-not-return";
// The trailing NUL keeps Docker from matching a container that is only named like the ID.
const BY_ID = `/containers/${ID}%00`;

type Reply = Record<string, unknown> | "missing" | { status: number } | { text: string };
interface FakeEngine { engineId?: unknown; container?: Reply; listed?: unknown; named?: Reply; stats?: Reply; createReply?: Reply; posted?: Array<{ Labels?: object }>; hangUpAfter?: string; requests?: string[] }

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

/** An engine API on a unix socket. `after` runs before the answer to that path is sent. `container` has the recorded ID; `named` is another container that has that ID as its name. */
async function serve(socket: string, engine: () => FakeEngine, after: Record<string, () => Promise<unknown>> = {}): Promise<Server> {
  const server = createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url!, "http://docker");
    const { engineId = "engine-1", listed = [], named = "missing", stats = STATS, hangUpAfter, requests, ...fake } = engine();
    requests?.push(`${request.method} ${pathname}`);
    const replies: Record<string, unknown> = { "/info": { ID: engineId, HttpProxy: SENTINEL }, "/containers/json": listed, [`${BY_ID}/json`]: fake.container ?? container(), [`${BY_ID}/stats`]: stats, [`/containers/${ID}/json`]: named, [`/containers/${ID}/stats`]: named, "/containers/create": fake.createReply };
    if (pathname === "/containers/json") expect(JSON.parse(searchParams.get("filters")!)).toEqual({ id: [ID] });
    if (pathname === "/containers/create") fake.posted?.push(JSON.parse(await text(request)) as { Labels?: object });
    await after[pathname]?.();
    const reply = (replies[pathname] ?? "missing") as Reply;
    const status = reply === "missing" ? 404 : "status" in (reply as object) ? (reply as { status: number }).status : 200;
    response.writeHead(status).end(status === 200 ? (reply as { text?: string }).text ?? JSON.stringify(reply) : JSON.stringify({ message: SENTINEL }), () => { if (pathname === hangUpAfter) request.socket.destroy(); });
  });
  await new Promise<void>((resolve, reject) => { server.on("error", reject).listen(socket, resolve); });
  return server;
}

const directory = temporaryDirectories(afterAll)("i-");
const windows = process.platform === "win32";
const ENDPOINT = `unix://${path.join(directory, "e.sock")}`;
/** Another spelling of the endpoint that reaches the same engine. */
const ALIAS = `unix://${directory}/./e.sock`;
const HOME = path.join(directory, "home");
let current: FakeEngine = {};
// No engine can be inspected on Windows, so the tests that need one are skipped there.
const shared = windows ? undefined : await serve(path.join(directory, "e.sock"), () => current);
afterAll(() => { shared?.close(); });

/** An inspector whose calls the shared engine answers as described, until the next one is made. */
function inspector(engine: FakeEngine = {}): ContainerInspector {
  current = engine;
  return new ContainerInspector(HOME);
}

/** Where Docker stores a context: the directory is the SHA-256 of its name. */
function contextFile(name: string): string {
  const store = path.join(HOME, ".docker", "contexts", "meta", createHash("sha256").update(name).digest("hex"));
  rmSync(store, { recursive: true, force: true });
  mkdirSync(store, { recursive: true });
  return path.join(store, "meta.json");
}
const metadata = (Host: unknown) => JSON.stringify({ Name: SENTINEL, Metadata: { Description: SENTINEL }, Endpoints: { docker: { Host, SkipTLSVerify: false } } });
/** The same file, left as it is. */
const contextFileOf = (name: string) => path.join(HOME, ".docker", "contexts", "meta", createHash("sha256").update(name).digest("hex"), "meta.json");
const storeContext = (name: string, host: unknown) => { writeFileSync(contextFile(name), metadata(host)); };

const fingerprint = windows ? "0".repeat(64) : (await inspector().resolveEngine({ endpoint: ENDPOINT })).fingerprint;

function target(overrides: Partial<ContainerInspectionTarget> = {}, service: Partial<ContainerInspectionTarget["service"]> = {}): ContainerInspectionTarget {
  return { engine: { endpoint: ENDPOINT }, approvedFingerprint: fingerprint, instanceId: "inst", service: { name: "db", containerIds: [ID], preExisting: false, ...service }, ...overrides };
}

async function issue(engine: FakeEngine = {}, scope = target()): Promise<ContainerInspectionHandle> {
  const bound = await inspector(engine).bind(scope, ID);
  if (!("handle" in bound)) throw new Error(`bind failed: ${bound.reason}`);
  return bound.handle;
}

const handle = windows ? undefined as never : await issue();
const inspect = async (engine: FakeEngine, options?: { statistics?: boolean }) => await inspector(engine).inspect(target(), handle, options);

describe.skipIf(windows)("ContainerInspector", () => {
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
    ["malformed", { text: "not json" }], ["for another container", { ...STATS, id: OTHER }], ["incomplete", { ...STATS, memory_stats: { usage: 5_000 } }], ["not numbers", { ...STATS, networks: { eth0: { rx_bytes: SENTINEL, tx_bytes: 0 } } }],
    ["oversized", { ...STATS, padding: "1".repeat(1024 * 1024) }], ["refused", { status: 500 }], ["for a container that is gone", "missing"],
    ["empty because the container stopped", { id: ID, name: `/${SENTINEL}`, read: "0001-01-01T00:00:00Z", cpu_stats: { cpu_usage: { total_usage: 0 } }, memory_stats: {} }],
  ])("keeps the state and adds a diagnostic when statistics are %s", async (_name, stats) => {
    const result = await inspect({ stats }, { statistics: true });
    expect(result).toMatchObject({ state: "ready", statisticsDiagnostic: "Statistics were unavailable, malformed or exceeded their limits." });
    expect(result).not.toHaveProperty("statistics");
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
  });

  it.each<[string, Reply]>([
    ["system CPU time", { ...STATS, cpu_stats: { cpu_usage: { total_usage: 300 }, online_cpus: 4 } }], ["memory use", { ...STATS, memory_stats: { privateworkingset: 5_000 } }],
  ])("says that statistics are not supported for an engine that does not count %s", async (_name, stats) => {
    const result = await inspect({ stats }, { statistics: true });
    expect(result).toMatchObject({ state: "ready", statisticsDiagnostic: expect.stringContaining("not supported for this engine") });
    expect(result).not.toHaveProperty("statistics");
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

  /** Two engines that report the same ID; `swap` puts the second one at the socket path of the first. */
  async function rivals(after: (swap: () => Promise<void>) => Record<string, () => Promise<unknown>> = () => ({})) {
    const socket = path.join(directory, "s.sock");
    const [approved, other]: string[][] = [[], []];
    let replacement: Server | undefined;
    const swap = async () => {
      if (replacement) return;
      rmSync(socket);
      replacement = await serve(socket, () => ({ requests: other }));
    };
    const original = await serve(socket, () => ({ ...current, requests: approved }), after(swap));
    return { engine: { endpoint: `unix://${socket}` }, socket, approved, other, swap, close: () => { files.afterLstat = undefined; original.close(); replacement?.close(); } };
  }

  it("refuses another listener at the approved path that reports the same engine ID", async () => {
    const { engine, other, swap, close } = await rivals();
    try {
      const { fingerprint: approvedFingerprint } = await inspector().resolveEngine(engine);
      const scope = target({ engine, approvedFingerprint });
      const issued = await issue({}, scope);
      await swap();
      await expect(inspector().bind(scope, ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
      await expect(inspector().inspect(scope, issued)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
      expect(other).toEqual(["GET /info", "GET /info"]);
    } finally { close(); }
  });

  it("refuses a listener that takes the path after the socket is examined and before the connection", async () => {
    const { engine, approved, other, swap, close } = await rivals();
    try {
      const { fingerprint: approvedFingerprint } = await inspector().resolveEngine(engine);
      files.afterLstat = swap;
      await expect(inspector().bind(target({ engine, approvedFingerprint }), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
      expect([approved, other]).toEqual([["GET /info"], ["GET /info"]]);
    } finally { close(); }
  });

  it.each([["/info", []], [`${BY_ID}/json`, ["GET /info"]]])("reports an engine that is replaced during %s and never reads a container from the new one", async (during, reached) => {
    let armed = false;
    const { engine, approved, other, close } = await rivals((swap) => ({ [during]: async () => { if (armed) await swap(); } }));
    try {
      const { fingerprint: approvedFingerprint } = await inspector().resolveEngine(engine);
      armed = true;
      await expect(inspector().bind(target({ engine, approvedFingerprint }), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
      expect(approved.at(-1)).toBe(`GET ${during}`);
      expect(other).toEqual(reached);
    } finally { close(); }
  });

  it("reports a replaced engine also when the container read fails, and otherwise the read's own error", async () => {
    let armed = false;
    const { engine, close } = await rivals((swap) => ({ [`${BY_ID}/json`]: async () => { if (armed) await swap(); } }));
    const failing: FakeEngine = { container: { status: 500 } };
    try {
      const scope = target({ engine, approvedFingerprint: (await inspector().resolveEngine(engine)).fingerprint });
      await expect(inspector(failing).bind(scope, ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNAVAILABLE" });
      armed = true;
      await expect(inspector(failing).bind(scope, ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    } finally { close(); }
  });

  it("refuses a socket that was moved away and back, and a link that now names another socket", async () => {
    const { engine, socket, close } = await rivals();
    const link = path.join(directory, "link.sock");
    symlinkSync(socket, link);
    try {
      const linked = { endpoint: `unix://${link}` };
      const throughLink = target({ engine: linked, approvedFingerprint: (await inspector().resolveEngine(linked)).fingerprint });
      expect(await inspector().bind(throughLink, ID)).toHaveProperty("handle");
      rmSync(link);
      symlinkSync(path.join(directory, "e.sock"), link);
      await expect(inspector().bind(throughLink, ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });

      const direct = target({ engine, approvedFingerprint: (await inspector().resolveEngine(engine)).fingerprint });
      renameSync(socket, `${socket}.away`);
      renameSync(`${socket}.away`, socket);
      await expect(inspector().bind(direct, ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    } finally { rmSync(link, { force: true }); close(); }
  });

  it.each<[string, { mode?: number; uid?: number }, boolean]>([
    ["everyone can write to", { mode: 0o777 }, false], ["its group can write to", { mode: 0o770 }, false], ["belongs to another user", { uid: 1 }, false],
    ["everyone can write to, with the sticky bit", { mode: 0o1777 }, true], ["only its owner can write to", { mode: 0o755 }, true], ["belongs to root", { uid: 0 }, true],
  ])("decides on a socket below a folder that %s", async (_name, { mode, uid }, accepted) => {
    const folder = path.join(directory, "g");
    mkdirSync(folder);
    const server = await serve(path.join(folder, "e.sock"), () => ({}));
    if (mode !== undefined) chmodSync(folder, mode);
    if (uid !== undefined) files.owner = { folder: realpathSync(folder), uid: BigInt(uid) };
    try {
      const result = inspector().resolveEngine({ endpoint: `unix://${folder}/e.sock` });
      if (accepted) expect(await result).toHaveProperty("fingerprint");
      else await expect(result).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED", message: expect.stringContaining("folder above") });
    } finally { files.owner = undefined; server.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  it("accepts a link in a folder that others can write to when the socket itself is in the user's own folder", async () => {
    const links = path.join(directory, "links");
    mkdirSync(links);
    chmodSync(links, 0o775);
    symlinkSync(path.join(directory, "e.sock"), path.join(links, "docker.sock"));
    try { expect(await inspector().resolveEngine({ endpoint: `unix://${links}/docker.sock` })).toHaveProperty("fingerprint"); } finally { rmSync(links, { recursive: true }); }
  });

  it("refuses a socket whose resolved path is too long to connect to", async () => {
    const deep = path.join(directory, "d".repeat(100));
    const link = path.join(directory, "l.sock");
    mkdirSync(deep);
    const server = await serve(path.join(directory, "m.sock"), () => ({}));
    try {
      renameSync(path.join(directory, "m.sock"), path.join(deep, "m.sock"));
      symlinkSync(path.join(deep, "m.sock"), link);
      await expect(inspector().resolveEngine({ endpoint: `unix://${link}` })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED", message: expect.stringContaining("too long") });
    } finally { server.close(); }
  });

  /** Two engines that report the same ID, in folders that can be swapped for each other. */
  async function rivalFolders() {
    const [folder, away, rival] = ["f", "f-away", "f-rival"].map((name) => path.join(directory, name)) as [string, string, string];
    const requests: string[] = [];
    const received = { connections: 0, bytes: 0 };
    const servers: Server[] = [];
    for (const [place, log] of [[folder, requests], [rival, []]] as const) {
      mkdirSync(place);
      servers.push(await serve(path.join(place, "e.sock"), () => ({ requests: log })));
    }
    const streams: Socket[] = [];
    servers[1]!.on("connection", (stream) => { received.connections += 1; streams.push(stream); });
    let swapped = false;
    return {
      engine: { endpoint: `unix://${folder}/e.sock` }, folder, requests, received,
      /** What the rival received, once each of its connections has ended. */
      settled: async () => { await vi.waitFor(() => { expect(streams.every((stream) => stream.destroyed)).toBe(true); }); received.bytes = streams.reduce((sum, stream) => sum + stream.bytesRead, 0); return received; },
      swapIn: () => { renameSync(folder, away); renameSync(rival, folder); swapped = true; },
      swapBack: () => { if (!swapped) return; renameSync(folder, rival); renameSync(away, folder); swapped = false; },
      close() { files.afterLstat = undefined; sockets.onConnect = undefined; this.swapBack(); for (const server of servers) server.close(); for (const place of [folder, rival]) rmSync(place, { recursive: true, force: true }); },
    };
  }

  it("sends nothing to a listener in a folder that is swapped in for the connection and then put back", async () => {
    const rivals = await rivalFolders();
    try {
      const { fingerprint: approvedFingerprint } = await inspector().resolveEngine(rivals.engine);
      files.afterLstat = async () => { rivals.swapIn(); };
      sockets.onConnect = rivals.swapBack;
      rivals.requests.length = 0;
      expect(await inspector().bind(target({ engine: rivals.engine, approvedFingerprint }), ID)).toHaveProperty("handle");
      expect(await rivals.settled()).toEqual({ connections: 1, bytes: 0 });
      expect(rivals.requests).toEqual(["GET /info", `GET ${BY_ID}/json`, "GET /info"]);
    } finally { rivals.close(); }
  });

  it("reports a path that is swapped for every connection when the time is up, and sends nothing to that listener", async () => {
    const rivals = await rivalFolders();
    try {
      const { fingerprint: approvedFingerprint } = await inspector().resolveEngine(rivals.engine);
      rivals.requests.length = 0;
      files.afterLstat = async () => { rivals.swapIn(); };
      sockets.onConnect = () => { rivals.swapBack(); files.afterLstat = async () => { rivals.swapIn(); }; };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = inspector().bind(target({ engine: rivals.engine, approvedFingerprint }), ID).catch((reason: unknown) => reason);
      await vi.waitUntil(() => rivals.received.connections >= 5, { timeout: 4_000 });
      vi.advanceTimersByTime(15_000);
      expect(await result).toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNAVAILABLE", message: expect.stringContaining("kept changing") });
      files.afterLstat = undefined;
      const { connections, bytes } = await rivals.settled();
      expect(connections).toBeGreaterThanOrEqual(5);
      expect(bytes).toBe(0);
      expect(rivals.requests).toEqual([]);
    } finally { vi.useRealTimers(); rivals.close(); }
  });

  it("accepts an engine in a folder where other files come and go", async () => {
    const rivals = await rivalFolders();
    try {
      const { fingerprint: approvedFingerprint } = await inspector().resolveEngine(rivals.engine);
      let connections = 0;
      sockets.onConnect = () => { if ((connections += 1) <= 3) writeFileSync(path.join(rivals.folder, `other-${connections}`), ""); };
      expect(await inspector().bind(target({ engine: rivals.engine, approvedFingerprint }), ID)).toHaveProperty("handle");
      // At least three that met a change, the one that is used and the one for the closing check.
      expect(connections).toBeGreaterThanOrEqual(5);
    } finally { rivals.close(); }
  });

  it.each(["/info", `${BY_ID}/json`])("does not reconnect when the connection ends after %s", async (hangUpAfter) => {
    const requests: string[] = [];
    await expect(inspect({ requests, hangUpAfter, container: "missing" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNAVAILABLE" });
    expect(requests.at(-1)).toBe(`GET ${hangUpAfter}`);
  });

  it("resolves a context on every run and refuses one that now names another engine", async () => {
    const byContext = target({ engine: { context: "desktop" } });
    storeContext("desktop", ENDPOINT);
    expect(await inspector().inspect(byContext, handle, { statistics: true })).toMatchObject({ state: "ready" });
    storeContext("desktop", ALIAS);
    await expect(inspector().inspect(byContext, handle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_CHANGED" });
    storeContext("desktop", "ssh://ci@build.example.test");
    await expect(inspector().inspect(byContext, handle)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
  });

  it("takes the default context as Docker's own socket, whatever is stored under that name", async () => {
    storeContext("default", "tcp://203.0.113.5:2376");
    files.redirect.set("/var/run/docker.sock", path.join(directory, "e.sock"));
    try { expect(await inspector().resolveEngine({ context: "default" })).toMatchObject({ endpoint: "unix:///var/run/docker.sock" }); } finally { files.redirect.clear(); }
  });

  it("accepts only one explicit local engine", async () => {
    const resolve = async (selection: unknown) => await inspector().resolveEngine(selection as { endpoint: string });
    for (const selection of [undefined, {}, { context: "a", endpoint: ENDPOINT }]) await expect(resolve(selection)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_NOT_SELECTED" });
    for (const endpoint of ["", "tcp://203.0.113.5:2376", "ssh://ci@build.example.test", "unix://relative.sock", "unix:///run/../x.sock", "unix:///run/a\n.sock", `unix://${directory}`]) {
      await expect(resolve({ endpoint })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    }
    await expect(resolve({ context: "--help" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    // A local endpoint that nothing serves is accepted and then found unavailable.
    await expect(resolve({ endpoint: `unix://${directory}/no engine.sock` })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNAVAILABLE" });
  });

  it("sends only read requests, and resolves a context without running docker or using its variables", async () => {
    const bin = path.join(directory, "bin");
    const ran = path.join(directory, "docker-ran");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "docker"), `#!/bin/sh\n: > '${ran}'\n`, { mode: 0o755 });
    const planted = { PATH: `${bin}:${process.env.PATH}`, DOCKER_HOST: "tcp://203.0.113.5:2376", DOCKER_CONTEXT: "remote", DOCKER_CONFIG: "/tmp/other", DOCKER_TLS_VERIFY: "1" };
    for (const [name, value] of Object.entries(planted)) vi.stubEnv(name, value);
    try {
      // The planted command is the one a lookup by name finds.
      execFileSync("docker");
      expect(existsSync(ran)).toBe(true);
      rmSync(ran);
      const requests: string[] = [];
      storeContext("desktop", ENDPOINT);
      await inspector({ requests }).inspect(target({ engine: { context: "desktop" } }), handle, { statistics: true });
      expect(requests).toEqual(["GET /info", `GET ${BY_ID}/json`, `GET ${BY_ID}/stats`, "GET /info"]);
      expect(existsSync(ran)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each<[string, (file: string) => void]>([
    ["ENGINE_UNAVAILABLE", () => undefined], ["ENGINE_UNAVAILABLE", (file) => { mkdirSync(file); }], ["ENGINE_UNAVAILABLE", (file) => { execFileSync("mkfifo", [file]); }],
    ["OUTPUT_INVALID", (file) => { writeFileSync(file, SENTINEL); }], ["OUTPUT_INVALID", (file) => { writeFileSync(file, "[]"); }], ["OUTPUT_INVALID", (file) => { writeFileSync(file, metadata(7)); }],
    ["OUTPUT_INVALID", (file) => { writeFileSync(file, metadata(ENDPOINT).padEnd(1024 * 1024 + 1)); }],
  ])("reports DEVFN_INSPECT_%s for unusable context metadata, without its text (%#)", async (code, store) => {
    store(contextFile("broken"));
    const requests: string[] = [];
    const error = await inspector({ requests }).resolveEngine({ context: "broken" }).catch((reason: unknown) => reason) as Error;
    expect(error).toMatchObject({ code: `DEVFN_INSPECT_${code}` });
    expect(inspectValue(error)).not.toContain(SENTINEL);
    expect(requests).toEqual([]);
  });

  it("reads a context only from inside Docker's context folder, also through links", async () => {
    const outside = path.join(directory, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "meta.json"), metadata(ENDPOINT));
    const linkedFile = contextFile("linked");
    const refused = async () => { await expect(inspector().resolveEngine({ context: "linked" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED", message: expect.stringContaining("context folder") }); };
    symlinkSync(path.join(outside, "meta.json"), linkedFile);
    await refused();
    rmSync(path.dirname(linkedFile), { recursive: true });
    symlinkSync(outside, path.dirname(linkedFile));
    await refused();
    rmSync(path.dirname(linkedFile));
    // A link that stays inside is followed, and so is a .docker folder that is itself a link.
    storeContext("desktop", ENDPOINT);
    symlinkSync(path.dirname(contextFileOf("desktop")), path.dirname(linkedFile));
    expect(await inspector().resolveEngine({ context: "linked" })).toMatchObject({ endpoint: ENDPOINT });
    rmSync(path.dirname(linkedFile));
    const home = path.join(directory, "linked-home");
    mkdirSync(home);
    symlinkSync(path.join(HOME, ".docker"), path.join(home, ".docker"));
    expect(await new ContainerInspector(home).resolveEngine({ context: "desktop" })).toMatchObject({ endpoint: ENDPOINT });
  });

  it("does not use a context file from a folder that is swapped in while it is opened and then put back", async () => {
    storeContext("desktop", ENDPOINT);
    const folder = path.dirname(contextFileOf("desktop"));
    const [away, rival] = [path.join(directory, "c-away"), path.join(directory, "c-rival")];
    mkdirSync(rival);
    writeFileSync(path.join(rival, "meta.json"), metadata(ALIAS));
    let opened = 0;
    files.beforeOpen = () => { if ((opened += 1) === 1) { renameSync(folder, away); renameSync(rival, folder); } };
    files.afterOpen = () => { if (opened === 1) { renameSync(folder, rival); renameSync(away, folder); } };
    try { expect(await inspector().resolveEngine({ context: "desktop" })).toMatchObject({ endpoint: ENDPOINT }); } finally { files.beforeOpen = files.afterOpen = undefined; }
    expect(opened).toBeGreaterThanOrEqual(2);
  });

  it("reads a context only from the very file that was found in the context folder", async () => {
    storeContext("desktop", ENDPOINT);
    // Every path looks the same before and after; only the open file itself is another one.
    files.openInstead = path.join(directory, "another.json");
    writeFileSync(files.openInstead, metadata(ALIAS));
    try { await expect(inspector().resolveEngine({ context: "desktop" })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNAVAILABLE" }); } finally { files.openInstead = undefined; }
  });

  describe("time limit", () => {
    const expired = { code: "DEVFN_INSPECT_TIMEOUT", message: expect.stringContaining("time limit") };
    afterEach(() => { files.hang = undefined; vi.useRealTimers(); });

    it.each([["realpath", ENDPOINT], ["lstat", ENDPOINT], ["open", undefined]] as const)("answers in time when %s hangs", async (call, endpoint) => {
      storeContext("desktop", ENDPOINT);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const reached = new Promise<void>((resolve) => { files.hang = { call, reached: resolve }; });
      const result = inspector().resolveEngine(endpoint ? { endpoint } : { context: "desktop" }).catch((reason: unknown) => reason);
      await reached;
      vi.advanceTimersByTime(15_000);
      expect(await result).toMatchObject(expired);
    });

    it("covers the engine requests, and returns a container whose statistics do not arrive", async () => {
      let [silent, arrived] = ["", () => undefined as void];
      const socket = path.join(directory, "t.sock");
      const wait = (own: string) => async () => { if (silent === own) { arrived(); await new Promise(() => undefined); } };
      const server = await serve(socket, () => ({}), { "/info": wait("/info"), [`${BY_ID}/stats`]: wait("stats") });
      const during = async <T>(own: string, milliseconds: number, call: () => Promise<T>) => {
        const reached = new Promise<void>((resolve) => { silent = own; arrived = resolve; });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const result = call().catch((reason: unknown) => reason);
        await reached;
        silent = "";
        vi.advanceTimersByTime(milliseconds);
        return await result;
      };
      try {
        const engine = { endpoint: `unix://${socket}` };
        const scope = target({ engine, approvedFingerprint: (await inspector().resolveEngine(engine)).fingerprint });
        const issued = await issue({}, scope);
        expect(await during("stats", 8_000, async () => await inspector().inspect(scope, issued, { statistics: true }))).toMatchObject({ state: "ready", statisticsDiagnostic: expect.stringContaining("unavailable") });
        expect(await during("/info", 15_000, async () => await inspector().bind(scope, ID))).toMatchObject(expired);
      } finally { server.closeAllConnections(); server.close(); }
    });

    it("keeps time for the closing check when statistics stall after a slow start", async () => {
      const clock = vi.spyOn(performance, "now");
      const socket = path.join(directory, "u.sock");
      let armed = false;
      let stalled = () => undefined as void;
      // The container arrives 9 seconds after the call began, and its statistics never do.
      const server = await serve(socket, () => ({}), {
        [`${BY_ID}/json`]: async () => { if (armed) { const now = performance.now(); clock.mockImplementation(() => now + 9_000); vi.advanceTimersByTime(9_000); } },
        [`${BY_ID}/stats`]: async () => { stalled(); await new Promise(() => undefined); },
      });
      try {
        const engine = { endpoint: `unix://${socket}` };
        const scope = target({ engine, approvedFingerprint: (await inspector().resolveEngine(engine)).fingerprint });
        const issued = await issue({}, scope);
        armed = true;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reached = new Promise<void>((resolve) => { stalled = resolve; });
        const result = inspector().inspect(scope, issued, { statistics: true }).catch((reason: unknown) => reason);
        await reached;
        vi.advanceTimersByTime(3_500);
        // The closing check takes real time; the call's limit is still 2.5 seconds away.
        await Promise.race([result, pause(1_000)]);
        vi.advanceTimersByTime(2_500);
        expect(await result).toMatchObject({ state: "ready", statisticsDiagnostic: expect.stringContaining("unavailable") });
      } finally { clock.mockRestore(); server.closeAllConnections(); server.close(); }
    });

    it("lets go of a connection and of a context file when a later look at the path hangs", async () => {
      storeContext("desktop", ENDPOINT);
      const streams: Socket[] = [];
      const track = (stream: Socket) => { streams.push(stream); };
      shared!.on("connection", track);
      const hangNext = () => new Promise<void>((resolve) => { files.hang = { call: "realpath", reached: resolve }; });
      /** Hangs the next look at a path once `arm` has run, then lets the time pass. */
      const expire = async (selection: Parameters<ContainerInspector["resolveEngine"]>[0], arm: (hang: () => void) => FakeEngine | void) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        let engine: FakeEngine | void;
        const reached = new Promise<void>((resolve) => { engine = arm(() => { void hangNext().then(resolve); }); });
        const result = inspector(engine! ?? {}).resolveEngine(selection).catch((reason: unknown) => reason);
        await reached;
        vi.advanceTimersByTime(15_000);
        expect(await result).toMatchObject(expired);
        files.hang = undefined; files.afterOpen = undefined; sockets.onConnect = undefined;
        vi.useRealTimers();
      };
      try {
        await expire({ endpoint: ENDPOINT }, (hang) => { sockets.onConnect = hang; });
        await vi.waitFor(() => { expect(streams.length).toBeGreaterThan(0); expect(streams.every((stream) => stream.destroyed)).toBe(true); });
        files.opened.length = 0;
        await expire({ context: "desktop" }, (hang) => { files.afterOpen = hang; });
        await vi.waitFor(() => { expect(files.opened.length).toBeGreaterThan(0); expect(files.opened.every(({ fd }) => fd === -1)).toBe(true); });
        // Also during the look that follows the engine's answer.
        streams.length = 0;
        await expire({ endpoint: ENDPOINT }, (hang) => ({ get engineId() { hang(); return "engine-1"; } }));
        await vi.waitFor(() => { expect(streams.length).toBeGreaterThan(0); expect(streams.every((stream) => stream.destroyed)).toBe(true); });
      } finally { shared!.off("connection", track); }
    });

    it("lets a signal end a process in which a file system call still hangs", async () => {
      const pipe = path.join(directory, "never-written");
      execFileSync("mkfifo", [pipe]);
      // In the child, looking up the socket waits for a writer of the pipe, and the time limit is shorter.
      const script = `
        import fs from "node:fs/promises"; import { syncBuiltinESMExports } from "node:module";
        const { open } = fs; fs.realpath = async () => await open(${JSON.stringify(pipe)}); syncBuiltinESMExports();
        const { setTimeout: real } = globalThis; globalThis.setTimeout = (run, milliseconds) => real(run, milliseconds / 50);
        const { ContainerInspector } = await import(${JSON.stringify(new URL("../src/inspect.ts", import.meta.url).href)});
        await new ContainerInspector().resolveEngine({ endpoint: "unix:///e.sock" }).catch((error) => { console.log(error.code); });`;
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] });
      const ended = new Promise((resolve) => { child.once("exit", (_code, signal) => { resolve(signal); }); });
      try {
        const answer = await new Promise((resolve) => { child.stdout.once("data", (data) => { resolve(String(data).trim()); }); child.once("exit", resolve); });
        expect(answer).toBe("DEVFN_INSPECT_TIMEOUT");
        child.kill("SIGTERM");
        expect(await ended).toBe("SIGTERM");
      } finally { child.kill("SIGKILL"); }
    }, 20_000);
  });

  it.each<[string, FakeEngine]>([
    ["ENGINE_UNAVAILABLE", { container: { status: 500 } }],
    ["OUTPUT_INVALID", { container: { text: SENTINEL } }], ["OUTPUT_INVALID", { container: { text: "1".repeat(1024 * 1024 + 1) } }], ["OUTPUT_INVALID", { container: { text: "[]" } }], ["OUTPUT_INVALID", { container: "missing", listed: {} }],
  ])("reports DEVFN_INSPECT_%s without the engine's own text (%#)", async (code, engine) => {
    const error = await inspector(engine).inspect(target(), handle).catch((reason: unknown) => reason) as Error;
    expect(error).toMatchObject({ code: `DEVFN_INSPECT_${code}` });
    expect(`${error.stack}${JSON.stringify(error)}`).not.toContain(SENTINEL);
  });

  it("refuses an engine without a usable identity and drops malformed values", async () => {
    for (const engineId of ["", "<no value>", null, 7]) await expect(inspector({ engineId }).resolveEngine({ endpoint: ENDPOINT })).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    const valid = { HostIp: "::1", HostPort: "443" };
    const bindings = [{ HostIp: SENTINEL, HostPort: "80" }, { HostIp: `fe80::1%${SENTINEL}`, HostPort: "80" }, ...["70000", "0", "", "1e3", true, 443].map((HostPort) => ({ HostIp: "::1", HostPort })), ...[false, 0, null, undefined].map((HostIp) => ({ HostIp, HostPort: "80" })), null, valid, { HostIp: "", HostPort: "8443" }];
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

describe("engines that cannot be verified", () => {
  const refuses = async (endpoint: string) => {
    const requests: string[] = [];
    storeContext("desktop", endpoint);
    for (const engine of [{ endpoint }, { context: "desktop" }]) {
      await expect(inspector({ requests }).resolveEngine(engine)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
      await expect(inspector({ requests }).bind(target({ engine }), ID)).rejects.toMatchObject({ code: "DEVFN_INSPECT_ENGINE_UNSUPPORTED" });
    }
    expect(requests).toEqual([]);
  };

  it.each(["npipe:////./pipe/docker_engine", "npipe:////host/pipe/docker", `npipe://${directory}/engine.sock`])("refuses the named pipe %s before connecting, given directly or through a context", refuses);

  it.each([ENDPOINT, "unix:///\\host.example.test/pipe/docker", "npipe:////./pipe/docker_engine"])("refuses %s on Windows before connecting", async (endpoint) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try { await refuses(endpoint); } finally { Object.defineProperty(process, "platform", platform); }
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
  const socket = realpathSync(endpoint.slice("unix://".length));
  let opened = false;
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = (_options, done) => {
    if (opened) { done?.(new Error("The fixture's engine connection ended."), undefined as never); return undefined; }
    opened = true;
    return connect(socket);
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
  // The approval covers the socket file, so the same file now is also the one this connection opened.
  const { dev, ino, ctimeNs } = lstatSync(socket, { bigint: true });
  if (createHash("sha256").update(["devfn-engine-v1", engineId, endpoint, dev, ino, ctimeNs, socket].map(String).join("\0")).digest("hex") !== approved) { agent.destroy(); throw new Error("The fixture reached another engine."); }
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

describe.skipIf(windows)("fixtureEngine", () => {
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
