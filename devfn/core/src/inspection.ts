import path from "node:path";

import { ContainerInspector, InspectionError, type ContainerInspection, type ContainerState, type LocalEngineSelection } from "@devfn/compose";
import type { DevFnConfig } from "@devfn/config";
import type { PortAllocation } from "@devfn/ports";
import { checkReadinessNow, createProcessEnvironment, ProcessSupervisor, type ManagedProcess } from "@devfn/processes";

import { resolveInstanceIdentity } from "./identity.js";
import { lifecycleEnvironment } from "./orchestrator.js";
import { readReceipt } from "./runtime.js";

export type InspectionState = ContainerState;

export interface InspectedPort { name: string; protocol: "tcp" | "udp"; host: string; port: number }

export interface ProcessInspection {
  kind: "process";
  name: string;
  state: InspectionState;
  reason?: string;
  pid: number;
  /** Executable name and redacted arguments only. */
  command: string[];
  /** Working directory relative to the project root. */
  cwd: string;
  startedAt: string;
  readyAt?: string;
  ports: InspectedPort[];
}

export interface ServiceInspection {
  kind: "service";
  name: string;
  state: InspectionState;
  reason?: string;
  composeService: string;
  containers: Array<ContainerInspection & { index: number }>;
  truncated?: boolean;
}

export interface RuntimeInspection {
  ok: boolean;
  instanceId: string;
  receiptState: string;
  processes: ProcessInspection[];
  services: ServiceInspection[];
}

export interface InspectRuntimeOptions {
  config: DevFnConfig;
  root: string;
  /** Explicit local Docker engine. Without it container state is reported as unknown. */
  engine?: LocalEngineSelection;
  /** Fingerprint the user approved for `engine`; see ContainerInspector.resolveEngine. */
  approvedEngineFingerprint?: string;
  statistics?: boolean;
  inspector?: ContainerInspector;
}

const MAX_CONTAINERS_PER_SERVICE = 16;
const MAX_ARGS = 32;
const MAX_ARG_LENGTH = 160;
const SENSITIVE_NAME = /(token|secret|passw|passwd|pwd|credential|api[-_]?key|private[-_]?key|auth|cookie|session|bearer|signature|dsn)/i;

function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    if (!url.host) return value;
    return `${url.protocol}//${url.host}${url.pathname === "/" ? "" : url.pathname}${url.search ? "?[REDACTED]" : ""}`;
  } catch { return value; }
}

/** Reduce argv to values that cannot carry credentials: never the full command line. */
export function sanitizeCommand(command: readonly string[]): string[] {
  const result: string[] = [];
  let redactNext = false;
  for (const [index, raw] of command.slice(0, MAX_ARGS).entries()) {
    let arg = index === 0 ? path.basename(raw) : raw;
    if (index > 0) {
      if (redactNext) { arg = "[REDACTED]"; redactNext = false; }
      else if (/^-{1,2}[^=\s]+=/.test(arg)) {
        const [flag, ...rest] = arg.split("=");
        arg = SENSITIVE_NAME.test(flag) || /:\/\/[^/\s]*@/.test(rest.join("=")) ? `${flag}=[REDACTED]` : `${flag}=${redactUrl(rest.join("="))}`;
      } else if (/^-{1,2}[^=\s]+$/.test(arg)) redactNext = SENSITIVE_NAME.test(arg);
      else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) arg = redactUrl(arg);
      else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) arg = `${arg.split("=")[0]}=[REDACTED]`;
    }
    result.push(arg.length > MAX_ARG_LENGTH ? `${arg.slice(0, MAX_ARG_LENGTH)}…` : arg);
  }
  if (command.length > MAX_ARGS) result.push(`[+${command.length - MAX_ARGS} more]`);
  return result;
}

const SEVERITY: InspectionState[] = ["stale", "unknown", "degraded", "exited", "running", "ready"];
function aggregate(states: readonly InspectionState[]): InspectionState {
  if (states.length === 0) return "unknown";
  return SEVERITY.find((candidate) => states.includes(candidate)) ?? "unknown";
}

async function inspectProcess(config: DevFnConfig, root: string, receiptState: string, ports: Record<string, number>, allocations: readonly PortAllocation[], environment: Record<string, string>, managed: ManagedProcess, supervisor: ProcessSupervisor): Promise<ProcessInspection> {
  const spec = config.processes?.[managed.name];
  const base = {
    kind: "process" as const, name: managed.name, pid: managed.pid, command: sanitizeCommand(managed.command),
    cwd: path.relative(root, managed.cwd) || ".", startedAt: managed.startedAt, ...(managed.readyAt ? { readyAt: managed.readyAt } : {}),
    ports: (spec?.ports ?? []).flatMap((name) => allocations.filter((item) => item.service === name && item.state === "active").map((item) => ({ name, protocol: item.protocol, host: item.host, port: item.port }))),
  };
  if (!managed.birthSignature) return { ...base, state: "unknown", reason: "No recorded process birth identity; ownership is ambiguous." };
  const status = await supervisor.status(managed);
  if (status === "stopped") return { ...base, state: "exited", reason: "Process is no longer running." };
  if (status === "identity-mismatch") return { ...base, state: "stale", reason: "PID is now held by a different process." };
  if (receiptState !== "ready" && receiptState !== "degraded") return { ...base, state: "running", reason: `Runtime receipt state is ${receiptState}.` };
  if (!spec) return { ...base, state: "unknown", reason: "Manifest no longer declares this process." };
  if (!spec.health) return { ...base, state: "running", reason: "No readiness check is declared; a live PID is not application readiness." };
  const ready = await checkReadinessNow({
    health: spec.health, ports, logPath: managed.logPath, cwd: managed.cwd, environment: createProcessEnvironment(spec, environment),
    previouslyReady: Boolean(managed.readyAt), isAlive: async () => await supervisor.status(managed) === "running",
  }).catch(() => false);
  return ready ? { ...base, state: "ready" } : { ...base, state: "degraded", reason: "Readiness check is failing." };
}

/** Read-only inspection of the runtime recorded for this worktree. Never starts, stops or mutates resources. */
export async function inspectRuntime(options: InspectRuntimeOptions): Promise<RuntimeInspection> {
  const identity = await resolveInstanceIdentity(options.config.project.id, options.root);
  const receipt = await readReceipt(options.config, options.root, identity.instanceId);
  if (!receipt) return { ok: true, instanceId: identity.instanceId, receiptState: "stopped", processes: [], services: [] };
  const ports = Object.fromEntries(receipt.allocations.map((allocation) => [allocation.service, allocation.port]));
  const environment = lifecycleEnvironment(options.config, receipt.profile, receipt.instanceId, receipt.allocations);
  const supervisor = new ProcessSupervisor();
  const processes = await Promise.all(receipt.processes.map((managed) => inspectProcess(options.config, options.root, receipt.state, ports, receipt.allocations, environment, managed, supervisor)));
  const inspector = options.inspector ?? new ContainerInspector();
  const services = await Promise.all(receipt.services.map(async (managed): Promise<ServiceInspection> => {
    const base = { kind: "service" as const, name: managed.name, composeService: managed.composeService };
    const ids = managed.containerIds.slice(0, MAX_CONTAINERS_PER_SERVICE);
    const truncated = managed.containerIds.length > ids.length;
    if (managed.containerIds.length === 0) return { ...base, state: "exited", reason: "No containers are recorded.", containers: [] };
    const containers: Array<ContainerInspection & { index: number }> = [];
    for (const [index, containerId] of ids.entries()) {
      try {
        const handle = await inspector.bind({ engine: options.engine, approvedFingerprint: options.approvedEngineFingerprint, containerId, instanceId: receipt.instanceId, lifecycle: managed.name });
        containers.push({ index, ...("version" in handle ? await inspector.inspect({ engine: options.engine, approvedFingerprint: options.approvedEngineFingerprint, handle, statistics: options.statistics }) : handle) });
      } catch (error) {
        if (!(error instanceof InspectionError)) throw error;
        containers.push({ index, state: "unknown", reason: `${error.code}: ${error.message}` });
      }
    }
    return { ...base, state: aggregate(containers.map((item) => item.state)), containers, ...(truncated ? { truncated } : {}) };
  }));
  const all = [...processes, ...services];
  return { ok: all.every((item) => item.state === "ready" || item.state === "running"), instanceId: identity.instanceId, receiptState: receipt.state, processes, services };
}

/** Resolve an explicit local engine and return the fingerprint a user can approve for later inspections. */
export async function resolveInspectionEngine(engine: LocalEngineSelection | undefined): Promise<{ fingerprint: string }> {
  return { fingerprint: (await new ContainerInspector().resolveEngine(engine)).fingerprint };
}
