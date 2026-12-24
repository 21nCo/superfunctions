import type { DevFnConfig } from "@devfn/config";
import type { ManagedComposeService } from "@devfn/compose";
import type { PortAllocation } from "@devfn/ports";
import type { ManagedProcess, OrphanedProcessGroup } from "@devfn/processes";
import type { ProxyRoute } from "@devfn/proxy";

import type { ResourcePlan } from "./resources.js";
import type { TaskReceipt } from "./tasks.js";

export type LifecycleState = "planning" | "starting" | "ready" | "stopping" | "degraded" | "failed" | "stopped";

export interface ProjectIdentity {
  projectId: string;
  repositoryRoot: string;
  repositoryIdentity: string;
  worktreePath: string;
  revision?: string;
  branch?: string;
}

export interface InstanceIdentity extends ProjectIdentity {
  instanceId: string;
  /** Named runtime of the checkout; absent for the default runtime. */
  runtime?: string;
}
export interface RoutingIdentity extends InstanceIdentity {
  isPrimaryWorktree: boolean;
  /**
   * `<readable name of at most 42 characters>-<20 lowercase hex path digest>`.
   * domainAliases keeps the final 21 characters (the hyphen and digest)
   * intact and shortens only the readable name to fit one DNS label.
   */
  readableWorktreeLabel: string;
  /** Random identity of the DevFn state directory (readRuntimeId), present when the manifest declares resources. */
  runtimeId?: string;
  /** Canonical runtime directory of this instance, under which `artifacts: "runtime"` processes receive theirs. */
  runtimeDir?: string;
}

export interface LifecyclePlan {
  profile: string;
  /** Topological start order; a task node completes before any node after it starts. */
  nodes: Array<{ name: string; kind: "process" | "service"; dependencies: string[]; task?: true }>;
  portNames: string[];
  proxy: boolean;
}

export interface CleanupResult { stoppedProcesses: string[]; stoppedServices: string[]; removedProxy: boolean; releasedPorts: boolean; errors: string[]; withdrawnPublicHostnames?: string[]; publicOutstanding?: string[]; orphans?: Array<{ name: string; orphan: OrphanedProcessGroup }> }

/** Per process: the digest of its startup without inherited allowlisted values and a salted digest per allowlisted name. */
export interface StartupEnvironmentDigests {
  salt: string;
  nodes: Record<string, { base: string; variables: Record<string, string> }>;
}

export interface LifecycleReceipt {
  version: 1;
  projectId: string;
  instanceId: string;
  /** Runtime name; absent in receipts of earlier releases, which all belong to the default runtime. */
  runtime?: string;
  invocationId: string;
  profile: string;
  state: LifecycleState;
  root: string;
  runtimeDir: string;
  stateDir?: string;
  startedAt: string;
  updatedAt: string;
  allocations: PortAllocation[];
  processes: ManagedProcess[];
  services: ManagedComposeService[];
  startedNodes?: Array<{ name: string; kind: "process" | "service" }>;
  routes: ProxyRoute[];
  urls: Record<string, string>;
  environmentOutputs: string[];
  /** Digests of effective startup inputs; no environment values are persisted. */
  startupFingerprints?: Record<string, string>;
  /**
   * For processes with an envAllowlist: the digest of their startup without inherited allowlisted values, and one
   * salted digest per allowlisted name. Lets status name a changed variable without persisting any value; absent in
   * receipts of earlier releases.
   */
  startupEnvironment?: StartupEnvironmentDigests;
  /** Selected non-secret port declarations at startup; absent in legacy receipts. */
  portSpecFingerprints?: Record<string, string>;
  /** Selected lifecycle settings that are not present in the per-node and port fingerprints. */
  lifecycleFingerprint?: string;
  /** The selected prerequisites and the identity of the executables found for them at startup. */
  prerequisiteFingerprint?: string;
  /**
   * Public hostnames this lifecycle published through a machine tunnel
   * binding, when their URLs were known (urlTiming, absent in receipts of
   * earlier releases: pre-start), and withdrawals from other bindings still
   * journaled for retry.
   */
  tunnel?: { binding: string; hostnames: string[]; urlTiming?: "pre-start" | "post-start"; outstanding?: string[] };
  /** Public URLs by route name, present only after an explicitly public start: deterministic ones, or those the provider assigned once its connector ran. */
  publicUrls?: Record<string, string>;
  /** Exact `.localhost` names this start was given on the command line, by route; absent without them. */
  localNames?: Record<string, string>;
  /** Redacted resource selection, namespaces and value provenance; absent without resources. */
  resources?: ResourcePlan;
  /** Finite tasks of this invocation in start order, with their attempts; absent without tasks. */
  tasks?: TaskReceipt[];
  cleanup?: CleanupResult;
  error?: { code: string; message: string };
}

export type DownResult = LifecycleReceipt | {
  state: "stopped";
  alreadyStopped: true;
  runtime: string;
  otherRuntimes?: string[];
} | {
  /** A lifecycle without a receipt whose public routes still await withdrawal; its claim stays for the next stop. */
  state: "degraded";
  runtime: string;
  cleanup: CleanupResult;
};

export type UpResult = LifecycleReceipt & { alreadyRunning?: true };

export interface UpOptions {
  config: DevFnConfig; root: string; profile?: string; stateDir?: string; allowPublic?: boolean; replace?: boolean;
  /** Named runtime of the checkout; omitted selects the default runtime. */
  runtime?: string;
  /** Tasks to run on this start although their record would skip or block them. */
  rerunTasks?: string[];
  /**
   * Exact `.localhost` names for local routes of this start (`devfn up --name`):
   * route name to name, where the key "" stands for the profile's only local
   * route. They override the manifest's hostnames for this start only.
   */
  localNames?: Record<string, string>;
  /**
   * Aborting stops a running task and the startup, which then rolls back what it started.
   * An abort whose reason is a DevFnError coded DEVFN_START_INTERRUPTED or DEVFN_START_TIMEOUT
   * ends the start with that error and records it in the failed receipt.
   */
  signal?: AbortSignal;
  /**
   * Wraps each task run, e.g. to route interrupts to signal only while a task
   * runs and leave every other phase of the start to the default handling.
   */
  whileTaskRuns?: <T>(run: () => Promise<T>) => Promise<T>;
}

export class DevFnError extends Error {
  public constructor(
    public readonly code:
      | "DEVFN_PROFILE_NOT_FOUND"
      | "DEVFN_DEPENDENCY_CYCLE"
      | "DEVFN_ALREADY_RUNNING"
      | "DEVFN_RUNTIME_DRIFT"
      | "DEVFN_RUNTIME_NOT_READY"
      | "DEVFN_NOT_RUNNING"
      | "DEVFN_LOG_SOURCE_NOT_FOUND"
      | "DEVFN_START_FAILED"
      | "DEVFN_RUNTIME_INVALID"
      | "DEVFN_PREREQUISITE_MISSING"
      | "DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED"
      | "DEVFN_MANIFEST_UNTRUSTED"
      | "DEVFN_URL_NOT_FOUND"
      | "DEVFN_RESOURCE_INVALID"
      | "DEVFN_TASK_FAILED"
      | "DEVFN_TASK_TIMEOUT"
      | "DEVFN_ROUTE_UNHEALTHY"
      | "DEVFN_TASK_RERUN_REQUIRED"
      | "DEVFN_TASK_INPUT_CHANGED"
      | "DEVFN_CANCELLED"
      | "DEVFN_LOCAL_NAME_HELD"
      | "DEVFN_START_INTERRUPTED"
      | "DEVFN_START_TIMEOUT",
    message: string,
    public readonly details?: Record<string, unknown>,
  ) { super(message); this.name = "DevFnError"; }
}
