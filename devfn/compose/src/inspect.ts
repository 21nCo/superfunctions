import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { Agent, get, type IncomingMessage } from "node:http";
import { connect, isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Duplex } from "node:stream";

import type { ManagedComposeService } from "./index.js";

const FULL_CONTAINER_ID = /^[0-9a-f]{64}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const CONTEXT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/;
const ENGINE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;
const PORT = /^[1-9]\d{0,4}$/;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_PORTS = 64;
const READ_TIMEOUT_MS = 8_000;
/** The system's limit for a socket address, with its closing NUL. Node reports a longer one as an uncaught error. */
const MAX_SOCKET_PATH_BYTES = process.platform === "darwin" ? 104 : 108;
/** What Docker's built-in context names; it has no stored metadata. */
const DEFAULT_ENDPOINT = "unix:///var/run/docker.sock";

export type InspectionErrorCode =
  | "DEVFN_INSPECT_ENGINE_NOT_SELECTED"
  | "DEVFN_INSPECT_ENGINE_UNSUPPORTED"
  | "DEVFN_INSPECT_ENGINE_UNAVAILABLE"
  | "DEVFN_INSPECT_ENGINE_CHANGED"
  | "DEVFN_INSPECT_ENGINE_NOT_APPROVED"
  | "DEVFN_INSPECT_OUTPUT_INVALID"
  | "DEVFN_INSPECT_HANDLE_INVALID";

/** Messages never contain engine output. */
export class InspectionError extends Error {
  public constructor(public readonly code: InspectionErrorCode, message: string) {
    super(message); this.name = "InspectionError";
  }
}

/** An explicit local engine. Inherited DOCKER_HOST and DOCKER_CONTEXT values are never consulted. */
export type LocalEngineSelection =
  /** unix:///absolute/path. Named pipes are refused, so no engine can be selected on Windows. */
  | { endpoint: string; context?: undefined }
  /** A Docker context with such an endpoint, stored in the default configuration directory, ~/.docker. */
  | { context: string; endpoint?: undefined };

export interface ResolvedEngine {
  endpoint: string;
  /** Identifies this engine and the socket file it serves; the user approves it before any container is read. A recreated socket needs a new approval. */
  fingerprint: string;
}

/** What a caller may inspect: the containers one receipt records, on one approved engine. */
export interface ContainerInspectionTarget {
  engine: LocalEngineSelection;
  approvedFingerprint: string;
  instanceId: string;
  service: Pick<ManagedComposeService, "name" | "containerIds" | "preExisting" | "createdContainerIds">;
}

/** Plain data naming one container generation. It carries no authority to change the container. */
export interface ContainerInspectionHandle {
  version: 1;
  engineFingerprint: string;
  /** Full container ID; short IDs and names are refused. */
  containerId: string;
  createdAt: string;
  /** devfnOwned is false for a recorded container that existed before the runtime. */
  ownership: { instanceId: string; lifecycle: string; devfnOwned: boolean };
}

export type ContainerState = "running" | "ready" | "degraded" | "exited" | "stale" | "unknown";

export interface PublishedPort { containerPort: number; protocol: "tcp" | "udp" | "sctp"; hostIp: string; hostPort: number }

/** One sample. As in `docker stats`, 100 is one full CPU and memory use leaves out inactive page cache. */
export interface ContainerStatistics {
  cpuPercent: number;
  memoryUsageBytes: number;
  memoryLimitBytes: number;
  networkReceivedBytes: number;
  networkSentBytes: number;
  blockReadBytes: number;
  blockWrittenBytes: number;
  /** Absent when the engine does not count processes. */
  pids?: number;
}

export interface UnverifiedContainer { state: "stale" | "unknown"; reason: string }

export interface VerifiedContainer {
  state: Exclude<ContainerState, "stale">;
  reason?: string;
  handle: ContainerInspectionHandle;
  health: "healthy" | "unhealthy" | "starting" | "none";
  restartCount?: number;
  exitCode?: number;
  oomKilled?: boolean;
  startedAt?: string;
  finishedAt?: string;
  ports: PublishedPort[];
  /** Set when the container publishes more ports than are listed. */
  portsTruncated?: true;
  statistics?: ContainerStatistics;
  statisticsDiagnostic?: string;
}

export type ContainerInspection = VerifiedContainer | UnverifiedContainer;
export type ContainerBinding = { handle: ContainerInspectionHandle } | UnverifiedContainer;

/**
 * The read-only boundary that grants and container capture build on. A shared
 * or external engine integration implements it with its own identity checks.
 * It must not adopt containers no receipt records, run commands inside them,
 * expose the engine API or change a container's lifecycle.
 */
export interface ContainerInspectionAdapter {
  resolveEngine(selection: LocalEngineSelection): Promise<ResolvedEngine>;
  bind(target: ContainerInspectionTarget, containerId: string): Promise<ContainerBinding>;
  inspect(target: ContainerInspectionTarget, handle: ContainerInspectionHandle, options?: { statistics?: boolean }): Promise<ContainerInspection>;
}

function localEndpoint(value: string): boolean {
  if (value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) return false;
  // Which process serves a named pipe cannot be verified, and Windows opens any local path as one.
  return process.platform !== "win32" && /^unix:\/\/\/[^/]/.test(value) && !value.split("/").includes("..");
}

type Json = Record<string, unknown>;

const unavailable = () => new InspectionError("DEVFN_INSPECT_ENGINE_UNAVAILABLE", "The selected Docker engine or context could not be read in time.");
const changed = () => new InspectionError("DEVFN_INSPECT_ENGINE_CHANGED", "The selected Docker engine is not the approved one.");
const noIdLookup = () => new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "The selected engine cannot look up a container by its ID alone.");
const oversized = () => new InspectionError("DEVFN_INSPECT_OUTPUT_INVALID", "Docker output exceeded the inspection limit.");
const malformed = () => new InspectionError("DEVFN_INSPECT_OUTPUT_INVALID", "Docker returned malformed inspection output.");

/** The value as an object; anything else reads as one without fields. */
const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

interface EngineSocket {
  /** The socket file itself, with every symbolic link resolved. */
  path: string;
  /** Differs for every socket file, also for a new one at the same path or one moved away and back. */
  identity: string;
}

async function locate(endpoint: string): Promise<EngineSocket> {
  let path: string;
  let file: { dev: bigint; ino: bigint; ctimeNs: bigint; isSocket(): boolean };
  try {
    path = await realpath(endpoint.slice("unix://".length));
    file = await lstat(path, { bigint: true });
  } catch { throw unavailable(); }
  if (!file.isSocket()) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "The selected engine endpoint is not a unix socket.");
  if (Buffer.byteLength(path) >= MAX_SOCKET_PATH_BYTES) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "The resolved path of the engine socket is too long to connect to.");
  return { path, identity: `${file.dev}\0${file.ino}\0${file.ctimeNs}\0${path}` };
}

/**
 * One connection to the engine API, for GET requests only. It never reconnects:
 * the endpoint can start to serve another engine, so an identity read from this
 * connection holds only for later reads from the same connection.
 */
class EngineConnection {
  private readonly agent: Agent;

  public constructor(private readonly socket: EngineSocket) {
    let opened = false;
    this.agent = new (class extends Agent {
      public override createConnection(_options: unknown, done?: (error: Error | null, stream: Duplex) => void): Duplex | undefined {
        // Reported through the callback: the agent also calls this from a socket event, where a throw would be uncaught.
        if (opened) { done?.(unavailable(), undefined as unknown as Duplex); return undefined; }
        opened = true;
        return connect(socket.path);
      }
    })({ keepAlive: true, maxSockets: 1 });
  }

  /** The parsed response, or undefined when the engine has no such resource. `rejected` is the error for a request the engine calls invalid. */
  public async read(path: string, rejected = unavailable): Promise<unknown> {
    let body: string | undefined;
    try {
      const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get({ agent: this.agent, path, signal, headers: { host: "docker" } }, resolve).on("error", reject);
      });
      if (response.statusCode === 400) throw rejected();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response as AsyncIterable<Buffer>) {
        if ((size += chunk.length) > MAX_OUTPUT_BYTES) throw oversized();
        chunks.push(chunk);
      }
      if (response.statusCode === 404) return undefined;
      if (response.statusCode === 200) body = Buffer.concat(chunks).toString("utf8");
    } catch (error) { throw error instanceof InspectionError ? error : unavailable(); }
    if (body === undefined) throw unavailable();
    try { return JSON.parse(body); } catch { throw malformed(); }
  }

  /** The fingerprint of the engine that answers here, once the endpoint is seen to still name the same socket file. */
  public async fingerprint(endpoint: string): Promise<string> {
    const id = object(await this.read("/info")).ID;
    // The engine reports its own ID, so another listener can claim it; the socket file shows which one was reached.
    const now = await locate(endpoint).catch(() => undefined);
    if (now?.identity !== this.socket.identity) throw changed();
    if (typeof id !== "string" || !ENGINE_ID.test(id)) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "The selected engine does not report a usable identity.");
    return createHash("sha256").update(`devfn-engine-v1\0${id}\0${endpoint}\0${this.socket.identity}`).digest("hex");
  }

  public close(): void { this.agent.destroy(); }
}

/** The endpoint a context names, from Docker's own metadata file. No executable is run and no DOCKER_* variable is read. */
async function contextEndpoint(context: string, home: string): Promise<unknown> {
  if (context === "default") return DEFAULT_ENDPOINT;
  if (!isAbsolute(home)) throw unavailable();
  let text: string;
  try {
    // Without O_NONBLOCK, opening a FIFO would wait for a writer.
    const file = await open(join(home, ".docker", "contexts", "meta", createHash("sha256").update(context).digest("hex"), "meta.json"), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw unavailable();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of file.createReadStream({ autoClose: false, end: MAX_OUTPUT_BYTES }) as AsyncIterable<Buffer>) { size += chunk.length; chunks.push(chunk); }
      if (size > MAX_OUTPUT_BYTES) throw oversized();
      text = Buffer.concat(chunks).toString("utf8");
    } finally { await file.close(); }
  } catch (error) { throw error instanceof InspectionError ? error : unavailable(); }
  let endpoint: unknown;
  try { endpoint = object(object(object(JSON.parse(text)).Endpoints).docker).Host; } catch { throw malformed(); }
  if (typeof endpoint !== "string") throw malformed();
  return endpoint;
}

/**
 * Docker looks up an operand as a full ID, then as a name, then as an ID prefix, and
 * a name may look like a full ID. Its ID index ends every ID with a NUL, which no name
 * can contain, so with the NUL only the container that has this ID can match. An
 * engine without that index finds nothing.
 */
const containerPath = (containerId: string): string => `/containers/${containerId}%00`;

/** The documented fields of a container. Everything else the engine sends is dropped here. */
function selectFields(value: unknown): Json {
  const raw = object(value);
  const state = object(raw.State);
  const labels = object(object(raw.Config).Labels);
  return {
    id: raw.Id, created: raw.Created, restartCount: raw.RestartCount, managed: labels["devfn.managed"], instance: labels["devfn.instance"], lifecycle: labels["devfn.lifecycle"],
    status: state.Status, exitCode: state.ExitCode, oomKilled: state.OOMKilled, startedAt: state.StartedAt, finishedAt: state.FinishedAt, health: object(state.Health).Status,
    ports: object(raw.NetworkSettings).Ports,
  };
}

function amount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw malformed();
  return value;
}

/** Undefined for a sample without the Linux counters. */
function selectStatistics(raw: Json): ContainerStatistics | undefined {
  const [cpu, previous, memory] = [object(raw.cpu_stats), object(raw.precpu_stats), object(raw.memory_stats)];
  if (cpu.system_cpu_usage === undefined || memory.usage === undefined) return undefined;
  const used = amount(object(cpu.cpu_usage).total_usage) - amount(object(previous.cpu_usage).total_usage);
  const elapsed = amount(cpu.system_cpu_usage) - amount(previous.system_cpu_usage);
  const cpuPercent = used > 0 && elapsed > 0 ? Math.round(used / elapsed * amount(cpu.online_cpus) * 10_000) / 100 : 0;
  // cgroup v1 and v2 name the inactive page cache differently.
  const cache = object(memory.stats);
  const usage = amount(memory.usage);
  const inactive = amount(cache.total_inactive_file ?? cache.inactive_file ?? 0);
  const networks = Object.values(object(raw.networks)).map(object);
  const transfers = object(raw.blkio_stats).io_service_bytes_recursive;
  const blocks = (Array.isArray(transfers) ? transfers : []).map(object);
  const total = (entries: Json[], key: string) => entries.reduce((sum, entry) => sum + amount(entry[key]), 0);
  const moved = (operation: string) => total(blocks.filter(({ op }) => String(op).toLowerCase() === operation), "value");
  const pids = count(object(raw.pids_stats).current);
  return {
    cpuPercent, memoryUsageBytes: inactive < usage ? usage - inactive : usage, memoryLimitBytes: amount(memory.limit),
    networkReceivedBytes: total(networks, "rx_bytes"), networkSentBytes: total(networks, "tx_bytes"), blockReadBytes: moved("read"), blockWrittenBytes: moved("write"),
    ...(pids === undefined ? {} : { pids }),
  };
}

const count = (value: unknown): number | undefined => Number.isSafeInteger(value) ? value as number : undefined;
// Docker reports a zero time for an event that has not happened.
const timestamp = (value: unknown): string | undefined => typeof value === "string" && TIMESTAMP.test(value) && !value.startsWith("0001-") ? value : undefined;

function publishedPorts(value: unknown): PublishedPort[] {
  const ports: PublishedPort[] = [];
  const port = (text: unknown): number | undefined => typeof text === "string" && PORT.test(text) && Number(text) <= 65_535 ? Number(text) : undefined;
  for (const [key, bindings] of Object.entries(object(value))) {
    const match = /^(\d+)\/(tcp|udp|sctp)$/.exec(key);
    const containerPort = port(match?.[1]);
    if (!match || containerPort === undefined || !Array.isArray(bindings)) continue;
    for (const binding of bindings as Array<{ HostIp?: unknown; HostPort?: unknown } | null>) {
      const hostPort = port(binding?.HostPort);
      // Docker sends an empty address for a port published on every interface.
      const hostIp = binding?.HostIp === "" ? "0.0.0.0" : binding?.HostIp;
      if (hostPort === undefined || typeof hostIp !== "string" || !isIP(hostIp)) continue;
      ports.push({ containerPort, protocol: match[2] as PublishedPort["protocol"], hostIp, hostPort });
    }
  }
  return ports;
}

function containerState(status: unknown, health: VerifiedContainer["health"]): Pick<VerifiedContainer, "state" | "reason"> {
  switch (status) {
    case "running":
      if (health === "healthy") return { state: "ready" };
      return health === "unhealthy" ? { state: "degraded", reason: "Container health check is failing." } : { state: "running" };
    case "paused": return { state: "degraded", reason: "Container is paused." };
    case "restarting": return { state: "degraded", reason: "Container is restarting." };
    case "exited": case "dead": return { state: "exited" };
    case "created": return { state: "exited", reason: "Container was created but has not started." };
    default: return { state: "unknown", reason: "Docker reported an unrecognized container state." };
  }
}

function describe(raw: Json, handle: ContainerInspectionHandle): VerifiedContainer {
  const health = raw.health === "healthy" || raw.health === "unhealthy" || raw.health === "starting" ? raw.health : "none";
  const ports = publishedPorts(raw.ports);
  const ended = raw.status === "exited" || raw.status === "dead";
  const optional = {
    restartCount: count(raw.restartCount), oomKilled: typeof raw.oomKilled === "boolean" ? raw.oomKilled : undefined, startedAt: timestamp(raw.startedAt),
    ...(ended ? { exitCode: count(raw.exitCode), finishedAt: timestamp(raw.finishedAt) } : {}),
  };
  return {
    ...containerState(raw.status, health), handle, health, ports: ports.slice(0, MAX_PORTS), ...(ports.length > MAX_PORTS ? { portsTruncated: true as const } : {}),
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  };
}

/** The ownership the receipt records, by the rule ComposeController.stop applies. */
function recordedOwnership({ instanceId, service }: ContainerInspectionTarget, containerId: string): ContainerInspectionHandle["ownership"] {
  return { instanceId, lifecycle: service.name, devfnOwned: !service.preExisting || (service.createdContainerIds ?? []).includes(containerId) };
}

function ownershipMatches(raw: Json, { instanceId, lifecycle, devfnOwned }: ContainerInspectionHandle["ownership"]): boolean {
  if (raw.managed === "true") return raw.instance === instanceId && raw.lifecycle === lifecycle;
  return !devfnOwned;
}

const NOT_RECORDED: UnverifiedContainer = { state: "stale", reason: "The runtime receipt does not record this container." };
const MISSING: UnverifiedContainer = { state: "stale", reason: "Container does not exist on the approved engine." };
const OWNERSHIP_MISMATCH: UnverifiedContainer = { state: "stale", reason: "Container ownership labels do not match the recorded runtime." };

/** Read-only inspection of the containers a DevFn receipt records. */
export class ContainerInspector implements ContainerInspectionAdapter {
  /** `home` holds the .docker directory in which contexts are found. */
  public constructor(private readonly home: string = homedir()) {}

  public async resolveEngine(selection: LocalEngineSelection): Promise<ResolvedEngine> {
    const endpoint = await this.selectEndpoint(selection);
    return { endpoint, fingerprint: await this.identify(endpoint) };
  }

  /** The fingerprint of whatever engine a new connection to the endpoint reaches. */
  private async identify(endpoint: string): Promise<string> {
    const engine = new EngineConnection(await locate(endpoint));
    try { return await engine.fingerprint(endpoint); } finally { engine.close(); }
  }

  private async selectEndpoint(selection: LocalEngineSelection): Promise<string> {
    if ((selection?.context === undefined) === (selection?.endpoint === undefined)) {
      throw new InspectionError("DEVFN_INSPECT_ENGINE_NOT_SELECTED", "Select one local Docker engine by endpoint or context name; inherited DOCKER_HOST and DOCKER_CONTEXT are not used.");
    }
    let endpoint: unknown = selection.endpoint;
    if (selection.context !== undefined) {
      if (!CONTEXT_NAME.test(selection.context)) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "The Docker context name contains unsupported characters.");
      endpoint = await contextEndpoint(selection.context, this.home);
    }
    if (typeof endpoint !== "string" || !localEndpoint(endpoint)) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "Only an engine on a local unix socket can be inspected; named pipes and other endpoints are refused.");
    return endpoint;
  }

  /** Issue a handle for a recorded container as it exists now. */
  public async bind(target: ContainerInspectionTarget, containerId: string): Promise<ContainerBinding> {
    if (!FULL_CONTAINER_ID.test(containerId)) return { state: "unknown", reason: "The recorded container ID is not a full ID, so its identity is ambiguous." };
    if (!target.service.containerIds.includes(containerId)) return NOT_RECORDED;
    const ownership = recordedOwnership(target, containerId);
    return await this.onApprovedEngine(target, async (engine) => {
      const raw = await this.container(engine, containerId);
      if (!raw) return MISSING;
      if (!ownershipMatches(raw, ownership)) return OWNERSHIP_MISMATCH;
      const createdAt = timestamp(raw.created);
      if (!createdAt) return { state: "unknown", reason: "Docker did not report when the container was created." };
      return { handle: { version: 1, engineFingerprint: target.approvedFingerprint, containerId, createdAt, ownership } };
    });
  }

  /** Read a container only while the engine, receipt, container generation and ownership still match its handle. */
  public async inspect(target: ContainerInspectionTarget, handle: ContainerInspectionHandle, options: { statistics?: boolean } = {}): Promise<ContainerInspection> {
    if (handle?.version !== 1 || !FULL_CONTAINER_ID.test(handle.containerId) || !timestamp(handle.createdAt)) throw new InspectionError("DEVFN_INSPECT_HANDLE_INVALID", "The inspection handle is malformed.");
    if (handle.engineFingerprint !== target.approvedFingerprint) throw new InspectionError("DEVFN_INSPECT_ENGINE_CHANGED", "The inspection handle was issued for a different engine than the approved one.");
    const { containerId, createdAt } = handle;
    if (!target.service.containerIds.includes(containerId)) return NOT_RECORDED;
    const ownership = recordedOwnership(target, containerId);
    if (handle.ownership?.instanceId !== ownership.instanceId || handle.ownership.lifecycle !== ownership.lifecycle || handle.ownership.devfnOwned !== ownership.devfnOwned) {
      throw new InspectionError("DEVFN_INSPECT_HANDLE_INVALID", "The inspection handle does not match the recorded container ownership.");
    }
    return await this.onApprovedEngine(target, async (engine) => {
      const raw = await this.container(engine, containerId);
      if (!raw) return MISSING;
      if (raw.created !== createdAt) return { state: "stale", reason: "Container was replaced after the handle was issued." };
      if (!ownershipMatches(raw, ownership)) return OWNERSHIP_MISMATCH;
      const result = describe(raw, { version: 1, engineFingerprint: handle.engineFingerprint, containerId, createdAt, ownership });
      if (!options.statistics) return result;
      if (raw.status !== "running") return { ...result, statisticsDiagnostic: "Statistics are read only from a running container." };
      try {
        const statistics = await this.statistics(engine, containerId);
        return { ...result, ...(statistics ? { statistics } : { statisticsDiagnostic: "Statistics are not supported for this engine: its sample has no Linux counters." }) };
      } catch { return { ...result, statisticsDiagnostic: "Statistics were unavailable, malformed or exceeded their limits." }; }
    });
  }

  /**
   * Identify the engine on one connection and read the container from that same
   * connection only. An endpoint that serves another engine by the end is reported.
   */
  private async onApprovedEngine<T>(target: ContainerInspectionTarget, read: (engine: EngineConnection) => Promise<T>): Promise<T> {
    if (!FINGERPRINT.test(target.approvedFingerprint ?? "")) throw new InspectionError("DEVFN_INSPECT_ENGINE_NOT_APPROVED", "Approve the engine fingerprint before inspecting a container.");
    const endpoint = await this.selectEndpoint(target.engine);
    const requireApproved = (fingerprint: string) => {
      if (fingerprint !== target.approvedFingerprint) throw changed();
    };
    const engine = new EngineConnection(await locate(endpoint));
    let result: T;
    try {
      requireApproved(await engine.fingerprint(endpoint));
      result = await read(engine);
    } finally { engine.close(); }
    requireApproved(await this.identify(endpoint));
    return result;
  }

  /** Undefined when the engine has no container with this ID. */
  private async container(engine: EngineConnection, containerId: string): Promise<Json | undefined> {
    const value = await engine.read(`${containerPath(containerId)}/json`, noIdLookup);
    if (value === undefined) {
      // The ID filter never matches names. An engine that lists the ID but cannot look it up must not make the container look removed.
      const listed = await engine.read(`/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ id: [containerId] }))}`);
      if (!Array.isArray(listed)) throw malformed();
      if (listed.some((entry) => object(entry).Id === containerId)) throw noIdLookup();
      return undefined;
    }
    const raw = selectFields(value);
    if (typeof raw.id !== "string") throw malformed();
    return raw.id === containerId ? raw : undefined;
  }

  private async statistics(engine: EngineConnection, containerId: string): Promise<ContainerStatistics | undefined> {
    const raw = object(await engine.read(`${containerPath(containerId)}/stats?stream=false`));
    if (raw.id !== containerId) throw malformed();
    return selectStatistics(raw);
  }
}
