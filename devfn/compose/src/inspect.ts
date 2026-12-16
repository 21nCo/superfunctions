import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const FULL_CONTAINER_ID = /^[0-9a-f]{64}$/;
const CONTEXT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const INSPECT_TIMEOUT_MS = 8000;
const STATS_TIMEOUT_MS = 6000;
const ENVIRONMENT_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "XDG_RUNTIME_DIR", "SystemRoot", "ComSpec", "PATHEXT"] as const;

export type InspectionErrorCode =
  | "DEVFN_INSPECT_ENGINE_NOT_SELECTED"
  | "DEVFN_INSPECT_ENGINE_UNSUPPORTED"
  | "DEVFN_INSPECT_ENGINE_UNAVAILABLE"
  | "DEVFN_INSPECT_ENGINE_CHANGED"
  | "DEVFN_INSPECT_ENGINE_NOT_APPROVED"
  | "DEVFN_INSPECT_HANDLE_INVALID";

export class InspectionError extends Error {
  public constructor(public readonly code: InspectionErrorCode, message: string, public readonly details?: Record<string, unknown>) {
    super(message); this.name = "InspectionError";
  }
}

/** Explicit local engine choice. Inherited DOCKER_HOST/DOCKER_CONTEXT values are never consulted. */
export interface LocalEngineSelection {
  /** Name of a Docker context whose endpoint must be a local unix socket or named pipe. */
  context?: string;
  /** Absolute path of a local unix socket. */
  socketPath?: string;
}

export interface ResolvedEngine {
  endpoint: string;
  fingerprint: string;
}

export interface ContainerInspectionHandle {
  version: 1;
  engineFingerprint: string;
  /** Full 64-character container ID; short IDs and names are rejected. */
  containerId: string;
  /** Container creation timestamp, which distinguishes a replacement from the original. */
  createdAt: string;
  ownership: { instanceId: string; lifecycle: string };
}

export type ContainerState = "running" | "ready" | "degraded" | "exited" | "stale" | "unknown";

export interface PublishedPort { containerPort: number; protocol: "tcp" | "udp"; hostIp: string; hostPort: number }

export interface ContainerStatistics { cpuPercent: string; memoryUsage: string; memoryPercent: string; networkIo: string; blockIo: string; pids: string }

export interface ContainerInspection {
  state: ContainerState;
  reason?: string;
  handle?: ContainerInspectionHandle;
  engineStatus?: string;
  health?: "healthy" | "unhealthy" | "starting" | "none";
  restartCount?: number;
  exitCode?: number;
  oomKilled?: boolean;
  startedAt?: string;
  finishedAt?: string;
  ports?: PublishedPort[];
  statistics?: ContainerStatistics;
  statisticsDiagnostic?: string;
}

export type CommandRunner = (file: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) => Promise<{ stdout: string; stderr: string }>;

function sandboxedEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ENVIRONMENT_KEYS) if (source[key] !== undefined) environment[key] = source[key];
  return environment;
}

function localEndpoint(host: string): boolean {
  return /^unix:\/\/\/[^\s]+$/.test(host) || /^npipe:\/\/\/\/\.\/pipe\/[A-Za-z0-9_.-]+$/.test(host);
}

function clamp(value: unknown, limit = 64): string {
  return typeof value === "string" ? value.replace(/[^\x20-\x7e]/g, "?").slice(0, limit) : "";
}

function finiteInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

export function engineFingerprint(engineId: string, endpoint: string): string {
  return createHash("sha256").update(`devfn-engine-v1\0${engineId}\0${endpoint}`).digest("hex");
}

/** Read-only inspection of containers whose ownership DevFn already recorded. */
export class ContainerInspector {
  public constructor(private readonly run: CommandRunner = execFileAsync as unknown as CommandRunner, private readonly source: NodeJS.ProcessEnv = process.env) {}

  private async docker(endpoint: string | undefined, args: string[], timeout: number): Promise<string> {
    const { stdout } = await this.run("docker", [...(endpoint ? ["-H", endpoint] : []), ...args], { env: sandboxedEnvironment(this.source), timeout, maxBuffer: MAX_OUTPUT_BYTES });
    return stdout;
  }

  /** Resolve an explicit local selection to a pinned endpoint and engine fingerprint. */
  public async resolveEngine(selection: LocalEngineSelection | undefined): Promise<ResolvedEngine> {
    if (!selection || (selection.context === undefined) === (selection.socketPath === undefined)) {
      throw new InspectionError("DEVFN_INSPECT_ENGINE_NOT_SELECTED", "Select exactly one local Docker engine with a context name or socket path; inherited DOCKER_HOST and DOCKER_CONTEXT are not used.");
    }
    let endpoint: string;
    if (selection.socketPath !== undefined) {
      if (!/^\/[^\s]+$/.test(selection.socketPath) || selection.socketPath.includes("..")) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "Engine socket path must be an absolute local path.");
      endpoint = `unix://${selection.socketPath}`;
    } else {
      if (!CONTEXT_NAME.test(selection.context!)) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "Docker context name contains unsupported characters.");
      try { endpoint = (await this.docker(undefined, ["context", "inspect", selection.context!, "--format", "{{.Endpoints.docker.Host}}"], INSPECT_TIMEOUT_MS)).trim(); }
      catch { throw new InspectionError("DEVFN_INSPECT_ENGINE_UNAVAILABLE", "Docker context could not be resolved."); }
    }
    if (!localEndpoint(endpoint)) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNSUPPORTED", "Only local unix-socket or named-pipe Docker engines can be inspected; remote engine endpoints are refused.");
    let id: string;
    try { id = (await this.docker(endpoint, ["info", "--format", "{{.ID}}"], INSPECT_TIMEOUT_MS)).trim(); }
    catch { throw new InspectionError("DEVFN_INSPECT_ENGINE_UNAVAILABLE", "Docker engine is not reachable at the selected local endpoint."); }
    if (!id) throw new InspectionError("DEVFN_INSPECT_ENGINE_UNAVAILABLE", "Docker engine did not report an identity.");
    return { endpoint, fingerprint: engineFingerprint(id, endpoint) };
  }

  private async approvedEngine(selection: LocalEngineSelection | undefined, approvedFingerprint: string | undefined): Promise<ResolvedEngine> {
    if (!selection) throw new InspectionError("DEVFN_INSPECT_ENGINE_NOT_SELECTED", "Select exactly one local Docker engine with a context name or socket path; inherited DOCKER_HOST and DOCKER_CONTEXT are not used.");
    if (!approvedFingerprint) throw new InspectionError("DEVFN_INSPECT_ENGINE_NOT_APPROVED", "An approved engine fingerprint is required before any container is accessed.");
    const engine = await this.resolveEngine(selection);
    if (engine.fingerprint !== approvedFingerprint) throw new InspectionError("DEVFN_INSPECT_ENGINE_CHANGED", "The selected Docker engine does not match the approved fingerprint.");
    return engine;
  }

  private async inspectRaw(endpoint: string, containerId: string): Promise<Record<string, any> | "missing"> {
    try {
      const stdout = await this.docker(endpoint, ["inspect", "--type", "container", containerId], INSPECT_TIMEOUT_MS);
      const parsed = JSON.parse(stdout) as unknown;
      return Array.isArray(parsed) && parsed.length === 1 && parsed[0] && typeof parsed[0] === "object" ? parsed[0] as Record<string, any> : "missing";
    } catch (error) {
      const detail = `${(error as { stderr?: unknown }).stderr ?? ""}${(error as Error).message ?? ""}`;
      if (/no such (?:object|container)/i.test(detail)) return "missing";
      throw new InspectionError("DEVFN_INSPECT_ENGINE_UNAVAILABLE", "Docker inspection failed or timed out.");
    }
  }

  /** Bind a recorded container to the approved engine and its current creation generation. */
  public async bind(input: { engine: LocalEngineSelection | undefined; approvedFingerprint: string | undefined; containerId: string; instanceId: string; lifecycle: string }): Promise<ContainerInspectionHandle | { state: "stale" | "unknown"; reason: string }> {
    if (!FULL_CONTAINER_ID.test(input.containerId)) return { state: "unknown", reason: "Recorded container ID is not a full container ID; ownership is ambiguous." };
    const engine = await this.approvedEngine(input.engine, input.approvedFingerprint);
    const raw = await this.inspectRaw(engine.endpoint, input.containerId);
    if (raw === "missing") return { state: "stale", reason: "Container no longer exists." };
    const labels = (raw.Config?.Labels ?? {}) as Record<string, unknown>;
    if (raw.Id !== input.containerId || labels["devfn.managed"] !== "true" || labels["devfn.instance"] !== input.instanceId || labels["devfn.lifecycle"] !== input.lifecycle) {
      return { state: "stale", reason: "Container ownership labels do not match the recorded runtime." };
    }
    const createdAt = clamp(raw.Created, 40);
    if (!createdAt) return { state: "unknown", reason: "Container did not report a creation time." };
    return { version: 1, engineFingerprint: engine.fingerprint, containerId: input.containerId, createdAt, ownership: { instanceId: input.instanceId, lifecycle: input.lifecycle } };
  }

  /** Inspect through a handle, re-verifying engine and container identity first. */
  public async inspect(input: { engine: LocalEngineSelection | undefined; approvedFingerprint: string | undefined; handle: ContainerInspectionHandle; statistics?: boolean }): Promise<ContainerInspection> {
    const { handle } = input;
    if (handle?.version !== 1 || !FULL_CONTAINER_ID.test(handle.containerId) || typeof handle.createdAt !== "string") throw new InspectionError("DEVFN_INSPECT_HANDLE_INVALID", "Inspection handle is malformed.");
    if (handle.engineFingerprint !== input.approvedFingerprint) throw new InspectionError("DEVFN_INSPECT_ENGINE_CHANGED", "Inspection handle was issued for a different engine than the approved one.");
    const engine = await this.approvedEngine(input.engine, input.approvedFingerprint);
    const raw = await this.inspectRaw(engine.endpoint, handle.containerId);
    if (raw === "missing") return { state: "stale", reason: "Container no longer exists." };
    const labels = (raw.Config?.Labels ?? {}) as Record<string, unknown>;
    if (raw.Id !== handle.containerId || raw.Created !== handle.createdAt) return { state: "stale", reason: "Container was replaced since the handle was issued." };
    if (labels["devfn.managed"] !== "true" || labels["devfn.instance"] !== handle.ownership.instanceId || labels["devfn.lifecycle"] !== handle.ownership.lifecycle) return { state: "stale", reason: "Container ownership labels changed." };
    const result = this.project(raw, handle);
    if (input.statistics && (result.state === "running" || result.state === "ready" || result.state === "degraded")) {
      try { result.statistics = await this.stats(engine.endpoint, handle.containerId); }
      catch { result.statisticsDiagnostic = "Statistics were unavailable or exceeded their time limit."; }
    }
    return result;
  }

  private project(raw: Record<string, any>, handle: ContainerInspectionHandle): ContainerInspection {
    const state = (raw.State ?? {}) as Record<string, any>;
    const status = clamp(state.Status, 16);
    const healthValue = state.Health?.Status;
    const health = healthValue === "healthy" || healthValue === "unhealthy" || healthValue === "starting" ? healthValue : "none";
    let mapped: ContainerState;
    if (state.Running === true && state.Restarting !== true) mapped = health === "healthy" ? "ready" : health === "unhealthy" ? "degraded" : "running";
    else if (state.Restarting === true) mapped = "degraded";
    else if (status === "exited" || status === "dead" || status === "created") mapped = "exited";
    else mapped = "unknown";
    const ports: PublishedPort[] = [];
    for (const [key, bindings] of Object.entries((raw.NetworkSettings?.Ports ?? {}) as Record<string, unknown>)) {
      const match = /^(\d{1,5})\/(tcp|udp)$/.exec(key);
      if (!match || !Array.isArray(bindings)) continue;
      for (const binding of bindings.slice(0, 8) as Array<Record<string, unknown>>) {
        const hostPort = Number(binding?.HostPort);
        if (Number.isInteger(hostPort) && hostPort > 0 && hostPort < 65536 && ports.length < 64) ports.push({ containerPort: Number(match[1]), protocol: match[2] as "tcp" | "udp", hostIp: clamp(binding.HostIp, 45), hostPort });
      }
    }
    const exitCode = finiteInt(state.ExitCode);
    const restartCount = finiteInt(raw.RestartCount);
    return {
      state: mapped, handle, engineStatus: status, health,
      ...(restartCount === undefined ? {} : { restartCount }),
      ...(mapped === "exited" && exitCode !== undefined ? { exitCode } : {}),
      ...(typeof state.OOMKilled === "boolean" ? { oomKilled: state.OOMKilled } : {}),
      ...(state.StartedAt ? { startedAt: clamp(state.StartedAt, 40) } : {}),
      ...(state.FinishedAt && mapped === "exited" ? { finishedAt: clamp(state.FinishedAt, 40) } : {}),
      ports,
    };
  }

  private async stats(endpoint: string, containerId: string): Promise<ContainerStatistics> {
    const stdout = await this.docker(endpoint, ["stats", "--no-stream", "--format", "{{json .}}", containerId], STATS_TIMEOUT_MS);
    const row = JSON.parse(stdout.split("\n")[0] ?? "") as Record<string, unknown>;
    return { cpuPercent: clamp(row.CPUPerc), memoryUsage: clamp(row.MemUsage), memoryPercent: clamp(row.MemPerc), networkIo: clamp(row.NetIO), blockIo: clamp(row.BlockIO), pids: clamp(row.PIDs, 16) };
  }
}
