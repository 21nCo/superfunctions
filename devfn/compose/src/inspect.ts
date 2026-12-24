import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { promisify } from "node:util";

import type { ManagedComposeService } from "./index.js";

const FULL_CONTAINER_ID = /^[0-9a-f]{64}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const CONTEXT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/;
const ENGINE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;
const STATISTIC = /^[0-9][0-9A-Za-z.%/ ]{0,63}$/;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_PORTS = 64;
const COMMAND_TIMEOUT_MS = 8_000;
// DOCKER_* is deliberately absent: only the caller's selection names an engine.
const ENVIRONMENT_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "XDG_RUNTIME_DIR", "SystemRoot", "ComSpec", "PATHEXT"] as const;

// The engine CLI selects these fields, so environment values, arguments, mounts,
// other labels and health-check output never reach this process. The names are the
// CLI's own (.ID, not .Id): its raw-JSON fallback fails for an absent health check.
const CONTAINER_FORMAT = `{"id":{{json .ID}},"created":{{json .Created}},"restartCount":{{json .RestartCount}},"managed":{{json (index .Config.Labels "devfn.managed")}},"instance":{{json (index .Config.Labels "devfn.instance")}},"lifecycle":{{json (index .Config.Labels "devfn.lifecycle")}},"status":{{json .State.Status}},"exitCode":{{json .State.ExitCode}},"oomKilled":{{json .State.OOMKilled}},"startedAt":{{json .State.StartedAt}},"finishedAt":{{json .State.FinishedAt}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}null{{end}},"ports":{{json .NetworkSettings.Ports}}}`;
const STATISTICS_FORMAT = `{"id":{{json .ID}},"cpuPercent":{{json .CPUPerc}},"memoryUsage":{{json .MemUsage}},"memoryPercent":{{json .MemPerc}},"networkIo":{{json .NetIO}},"blockIo":{{json .BlockIO}},"pids":{{json .PIDs}}}`;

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
  /** unix:///absolute/path or npipe:////./pipe/name. */
  | { endpoint: string; context?: undefined }
  /** A named Docker context whose endpoint is one of those. */
  | { context: string; endpoint?: undefined };

export interface ResolvedEngine {
  endpoint: string;
  /** Identifies this engine at this endpoint; the user approves it before any container is read. */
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

export interface ContainerStatistics { cpuPercent: string; memoryUsage: string; memoryPercent: string; networkIo: string; blockIo: string; pids: string }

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

export type InspectionCommandRunner = (file: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; killSignal: "SIGKILL" }) => Promise<{ stdout: string }>;

export function dockerContainerMissing(error: unknown): boolean {
  const candidate = error as { message?: unknown; stderr?: unknown };
  const stderr = typeof candidate.stderr === "string" ? candidate.stderr : "";
  const message = typeof candidate.message === "string" ? candidate.message : "";
  const detail = `${stderr}\n${message}`;
  return /no such (?:object|container)/i.test(detail);
}

function localEndpoint(value: string): boolean {
  if (value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) return false;
  return (/^unix:\/\/\/[^/]/.test(value) && !value.split("/").includes("..")) || /^npipe:\/\/\/\/\.\/pipe\/[A-Za-z0-9_.-]+$/.test(value);
}

/** Only the kind of failure is reported: the command's own error text stays out of the message. */
function commandFailure(error: unknown): InspectionError {
  const { code, stderr } = (error ?? {}) as { code?: unknown; stderr?: unknown };
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return new InspectionError("DEVFN_INSPECT_OUTPUT_INVALID", "Docker output exceeded the inspection limit.");
  if (typeof stderr === "string" && /template(?: parsing error|:)/i.test(stderr)) return new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "The selected engine does not report the fields inspection needs.");
  return new InspectionError("DEVFN_INSPECT_ENGINE_UNAVAILABLE", "The selected Docker engine or context could not be read in time.");
}

function parseRecord(output: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(output); } catch { /* reported below, without the output */ }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InspectionError("DEVFN_INSPECT_OUTPUT_INVALID", "Docker returned malformed inspection output.");
  return value as Record<string, unknown>;
}

const count = (value: unknown): number | undefined => Number.isSafeInteger(value) ? value as number : undefined;
// Docker reports a zero time for an event that has not happened.
const timestamp = (value: unknown): string | undefined => typeof value === "string" && TIMESTAMP.test(value) && !value.startsWith("0001-") ? value : undefined;

function publishedPorts(value: unknown): PublishedPort[] {
  const ports: PublishedPort[] = [];
  for (const [key, bindings] of Object.entries(value ?? {})) {
    const match = /^(\d{1,5})\/(tcp|udp|sctp)$/.exec(key);
    if (!match || !Array.isArray(bindings)) continue;
    for (const binding of bindings as Array<{ HostIp?: unknown; HostPort?: unknown } | null>) {
      const hostPort = Number(binding?.HostPort);
      const hostIp = binding?.HostIp || "0.0.0.0";
      if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65_535 || typeof hostIp !== "string" || !isIP(hostIp)) continue;
      ports.push({ containerPort: Number(match[1]), protocol: match[2] as PublishedPort["protocol"], hostIp, hostPort });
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

function describe(raw: Record<string, unknown>, handle: ContainerInspectionHandle): VerifiedContainer {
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

function ownershipMatches(raw: Record<string, unknown>, { instanceId, lifecycle, devfnOwned }: ContainerInspectionHandle["ownership"]): boolean {
  if (raw.managed === "true") return raw.instance === instanceId && raw.lifecycle === lifecycle;
  return !devfnOwned;
}

const NOT_RECORDED: UnverifiedContainer = { state: "stale", reason: "The runtime receipt does not record this container." };
const MISSING: UnverifiedContainer = { state: "stale", reason: "Container does not exist on the approved engine." };
const OWNERSHIP_MISMATCH: UnverifiedContainer = { state: "stale", reason: "Container ownership labels do not match the recorded runtime." };

/** Read-only inspection of the containers a DevFn receipt records. */
export class ContainerInspector implements ContainerInspectionAdapter {
  public constructor(private readonly run: InspectionCommandRunner = promisify(execFile), private readonly source: NodeJS.ProcessEnv = process.env) {}

  public async resolveEngine(selection: LocalEngineSelection): Promise<ResolvedEngine> {
    if ((selection?.context === undefined) === (selection?.endpoint === undefined)) {
      throw new InspectionError("DEVFN_INSPECT_ENGINE_NOT_SELECTED", "Select one local Docker engine by endpoint or context name; inherited DOCKER_HOST and DOCKER_CONTEXT are not used.");
    }
    let endpoint = selection.endpoint;
    if (selection.context !== undefined) {
      if (!CONTEXT_NAME.test(selection.context)) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "The Docker context name contains unsupported characters.");
      endpoint = (await this.docker(["context", "inspect", selection.context, "--format", "{{.Endpoints.docker.Host}}"])).trim();
    }
    if (typeof endpoint !== "string" || !localEndpoint(endpoint)) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "Only a local unix socket or named pipe can be inspected; other engine endpoints are refused.");
    return { endpoint, fingerprint: await this.fingerprint(endpoint) };
  }

  /** Issue a handle for a recorded container as it exists now. */
  public async bind(target: ContainerInspectionTarget, containerId: string): Promise<ContainerBinding> {
    if (!FULL_CONTAINER_ID.test(containerId)) return { state: "unknown", reason: "The recorded container ID is not a full ID, so its identity is ambiguous." };
    if (!target.service.containerIds.includes(containerId)) return NOT_RECORDED;
    const ownership = recordedOwnership(target, containerId);
    return await this.onApprovedEngine(target, async (endpoint) => {
      const raw = await this.container(endpoint, containerId);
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
    return await this.onApprovedEngine(target, async (endpoint) => {
      const raw = await this.container(endpoint, containerId);
      if (!raw) return MISSING;
      if (raw.created !== createdAt) return { state: "stale", reason: "Container was replaced after the handle was issued." };
      if (!ownershipMatches(raw, ownership)) return OWNERSHIP_MISMATCH;
      const result = describe(raw, { version: 1, engineFingerprint: handle.engineFingerprint, containerId, createdAt, ownership });
      if (!options.statistics) return result;
      if (raw.status !== "running") return { ...result, statisticsDiagnostic: "Statistics are read only from a running container." };
      try { return { ...result, statistics: await this.statistics(endpoint, containerId) }; }
      catch { return { ...result, statisticsDiagnostic: "Statistics were unavailable, malformed or exceeded their limits." }; }
    });
  }

  /**
   * Resolve the engine once, read from that endpoint, then identify the engine
   * again before returning: another engine may have taken over the socket.
   */
  private async onApprovedEngine<T>(target: ContainerInspectionTarget, read: (endpoint: string) => Promise<T>): Promise<T> {
    if (!FINGERPRINT.test(target.approvedFingerprint ?? "")) throw new InspectionError("DEVFN_INSPECT_ENGINE_NOT_APPROVED", "Approve the engine fingerprint before inspecting a container.");
    const changed = () => new InspectionError("DEVFN_INSPECT_ENGINE_CHANGED", "The selected Docker engine is not the approved one.");
    const engine = await this.resolveEngine(target.engine);
    if (engine.fingerprint !== target.approvedFingerprint) throw changed();
    const result = await read(engine.endpoint);
    if (await this.fingerprint(engine.endpoint) !== target.approvedFingerprint) throw changed();
    return result;
  }

  private async fingerprint(endpoint: string): Promise<string> {
    const id = (await this.docker(["-H", endpoint, "info", "--format", "{{.ID}}"])).trim();
    if (!ENGINE_ID.test(id)) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "The selected engine does not report a usable identity.");
    return createHash("sha256").update(`devfn-engine-v1\0${id}\0${endpoint}`).digest("hex");
  }

  private async container(endpoint: string, containerId: string): Promise<Record<string, unknown> | undefined> {
    let output: string;
    try { output = await this.execute(["-H", endpoint, "inspect", "--type", "container", "--format", CONTAINER_FORMAT, containerId]); }
    catch (error) {
      if (dockerContainerMissing(error)) return undefined;
      throw commandFailure(error);
    }
    const raw = parseRecord(output);
    // Docker also resolves names, so another container can be named like the recorded ID.
    return raw.id === containerId ? raw : undefined;
  }

  private async statistics(endpoint: string, containerId: string): Promise<ContainerStatistics> {
    const raw = parseRecord(await this.docker(["-H", endpoint, "stats", "--no-stream", "--no-trunc", "--format", STATISTICS_FORMAT, containerId]));
    const read = (key: keyof ContainerStatistics): string => {
      const value = raw[key];
      if (raw.id !== containerId || typeof value !== "string" || !STATISTIC.test(value)) throw new InspectionError("DEVFN_INSPECT_OUTPUT_INVALID", "Docker returned malformed statistics.");
      return value;
    };
    return { cpuPercent: read("cpuPercent"), memoryUsage: read("memoryUsage"), memoryPercent: read("memoryPercent"), networkIo: read("networkIo"), blockIo: read("blockIo"), pids: read("pids") };
  }

  private async docker(args: string[]): Promise<string> {
    try { return await this.execute(args); }
    catch (error) { throw commandFailure(error); }
  }

  private async execute(args: string[]): Promise<string> {
    const env = Object.fromEntries(ENVIRONMENT_KEYS.flatMap((key) => this.source[key] === undefined ? [] : [[key, this.source[key]]]));
    return (await this.run("docker", args, { env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, killSignal: "SIGKILL" })).stdout;
  }
}
