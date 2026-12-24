import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { ComposeController, composeProjectName, createComposeEnvironment, createComposeReadinessEnvironment, effectiveComposeServiceNetworks, fingerprintComposeSource, selectedComposeEndpointReferences, type ComposeServiceDnsNames, type ManagedComposeService } from "@devfn/compose";
import { CHECKOUT_STATE_ADAPTERS, defaultStateDir, exactLocalName, isCredentialKey, loadDevFnPolicy, validateDevFnConfig, type DevFnConfig, type HealthCheck } from "@devfn/config";
import { clientListenerPorts, FilePortRegistry, forwardTargetPortFor, installedForwardTarget, inspectContainerRunning, isPortAvailable, PortRegistryError, recentlyRefreshed, resolvePolicy, scanListenerState, withFileLock, withRoutingLock, type ListenerInfo, type ListenerScanResult, type PortAllocation, type RegistryInvocation, type RegistryState, localNamesFile, readLocalNameClaims, writeLocalNameClaims, type StoredLocalNameClaim } from "@devfn/ports";
import { checkReadinessNow, createProcessEnvironment, resolveAdapterCommand, ProcessSupervisor, processExists, type ManagedProcess } from "@devfn/processes";
import { CaddyProxyController, inspectRouteCertificate, proxySupervisionStatus, inspectRouteDns, proxyHttpsListenerState, PUBLIC_ORIGIN_PORT, proxyListenerPorts, proxyPreflight, readRegisteredDomains, resolveProxySettings, renderCaddyfile, verifyCertificate, verifyLocalDns, type ProxyRoute, type ProxyRouteSnapshot } from "@devfn/proxy";
import { OAUTH_RELAY_OWNER_ID, recoverOAuthRelayRoute, relayPaths, STATE_DIR_ENV } from "@devfn/proxy/oauth-relay";
import { compareNames, tunnelOwners } from "@devfn/proxy/tunnel";

import { DEFAULT_RUNTIME, isNamedRuntime, registeredRouteHostnames, resolveInstanceIdentity } from "./identity.js";
import { localRouteHostname, resolveEndpointTemplates, type EndpointResolution, type EndpointResolutionInput } from "./endpoints.js";
import { createPlan } from "./planner.js";
import { reportRouteHealth, routeCheckTargets, waitForRouteChecks } from "./route-health.js";
import { planResources, resourcePlanFingerprint, resourcesNeedComposeNetworks } from "./resources.js";
import { livePublicUrls, profileTunnel, publicTemplateInputs, publishLifecycleTunnel, selectedPublicRoutes, selectionTemplateInputs, withdrawLifecycleTunnel, type PublicSelection, type TunnelOverrides } from "./tunnel.js";
import { assertEnvironmentOutputsAvailable, claimEnvironmentOutputs, heldStateDirectory, LIFECYCLE_LOCK, makeStateDirectory, releaseEnvironmentOutputs, withInstanceLifecycleLock, type EnvironmentOutputClaim } from "./outputs.js";
import { orphanSummary } from "./orphan.js";
import { listRuntimeReceipts, newRuntimeId, readReceipt, readRuntimeId, recordRuntimeId, refuseWithoutHardLinks, secureRuntimeDirectory, sharedEnvironmentOutputs, writeEnvironmentOutputs, writeReceipt, type RuntimePath } from "./runtime.js";
import { preflightTasks, runTask, taskInputRevision, type TaskReceipt } from "./tasks.js";
import { DevFnError, type CleanupResult, type DownResult, type InstanceIdentity, type RoutingIdentity, type LifecyclePlan, type LifecycleReceipt, type LifecycleState, type StartupEnvironmentDigests, type UpOptions, type UpResult } from "./types.js";

/** The runtime name of an identity; the default runtime records none. */
const runtimeOf = (identity: Pick<InstanceIdentity, "runtime">): string => identity.runtime ?? DEFAULT_RUNTIME;

/** How messages name an instance: the default runtime as earlier releases did, a named runtime by its name too. */
const describeInstance = (identity: Pick<InstanceIdentity, "runtime" | "instanceId">): string =>
  isNamedRuntime(identity.runtime) ? `DevFn runtime ${identity.runtime} (instance ${identity.instanceId})` : `DevFn instance ${identity.instanceId}`;

/**
 * What would make a named runtime share state with the other runtimes of its
 * checkout fails before anything is read or started: an environment output
 * without `{runtime}` in its name, and a selected Wrangler, Xcode or extfn process
 * whose artifacts are neither isolated per runtime nor explicitly shared.
 * The default runtime keeps the behavior of earlier releases.
 */
function assertRuntimeIsolation(config: DevFnConfig, plan: LifecyclePlan, identity: InstanceIdentity): void {
  if (!isNamedRuntime(identity.runtime)) return;
  const shared = sharedEnvironmentOutputs(config, identity.runtime);
  if (shared.length) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `Runtime ${identity.runtime} would overwrite environment outputs every runtime of this checkout writes (${shared.join(", ")}); add {runtime} to their file names.`,
      { runtime: identity.runtime, environmentOutputs: shared });
  }
  const undeclared = plan.nodes.filter((node) => node.kind === "process" && CHECKOUT_STATE_ADAPTERS.has(config.processes![node.name].adapter) && !config.processes![node.name].artifacts).map((node) => node.name);
  if (undeclared.length) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `Processes ${undeclared.join(", ")} keep build output and local state in the checkout, which every runtime shares; declare artifacts: "runtime" (passing {{env.DEVFN_ARTIFACT_DIR}} to the command) or artifacts: "shared" to start runtime ${identity.runtime}.`,
      { runtime: identity.runtime, processes: undeclared });
  }
}

/** The directory of each selected `artifacts: "runtime"` process under its instance's runtime directory. */
function artifactDirectories(config: DevFnConfig, plan: LifecyclePlan, runtimeDir: string | undefined): Record<string, string> | undefined {
  const names = plan.nodes.filter((node) => node.kind === "process" && config.processes![node.name].artifacts === "runtime").map((node) => node.name);
  if (!runtimeDir || !names.length) return undefined;
  const unsafe = names.find((name) => name === "." || name === ".." || /[\\/\0]/.test(name));
  if (unsafe !== undefined) throw new DevFnError("DEVFN_RUNTIME_INVALID", `processes.${unsafe}.artifacts needs a process name that is one path segment.`);
  return Object.fromEntries(names.map((name) => [name, path.join(runtimeDir, "artifacts", name)]));
}

const execFileAsync = promisify(execFile);
/** The error an aborted start ends with: the signal's own reason when the caller coded it as an interrupt or a deadline, else a plain cancellation. */
function cancelledStart(signal: AbortSignal | undefined, message: string): DevFnError {
  const reason: unknown = signal?.reason;
  if (reason instanceof DevFnError && (reason.code === "DEVFN_START_INTERRUPTED" || reason.code === "DEVFN_START_TIMEOUT")) return reason;
  return new DevFnError("DEVFN_CANCELLED", message);
}
const startAbortCode = (error: unknown): boolean => error instanceof DevFnError && (error.code === "DEVFN_START_INTERRUPTED" || error.code === "DEVFN_START_TIMEOUT");

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "::1" || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

async function isProcessTreeMember(pid: number, ownerPid: number): Promise<boolean> {
  if (pid === ownerPid) return true;
  try {
    if (process.platform === "win32") {
      const script = `$current=${pid}; while ($current -gt 0) { if ($current -eq ${ownerPid}) { exit 0 }; $entry=Get-CimInstance Win32_Process -Filter \"ProcessId = $current\"; if (-not $entry) { break }; $current=$entry.ParentProcessId }; exit 1`;
      await execFileAsync("powershell", ["-NoProfile", "-Command", script], { timeout: 5000 });
      return true;
    }
    const { stdout } = await execFileAsync("ps", ["-o", "pgid=", "-p", String(pid)], { timeout: 5000 });
    return Number(stdout.trim()) === ownerPid;
  } catch { return false; }
}

function assertReceiptStateDir(receipt: LifecycleReceipt, stateDir: string): void {
  if (receipt.stateDir && path.resolve(receipt.stateDir) !== path.resolve(stateDir)) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `This invocation was started with state directory ${receipt.stateDir}; rerun cleanup with that same --state-dir.`);
  }
}

// The one lifecycle environment a process sees: generated endpoint values plus the
// lifecycle's state directory, so in-process DevFn clients read the same machine
// state as this command. Start, readiness and status all build it here.
function lifecycleGeneratedEnvironment(receipt: Pick<LifecycleReceipt, "stateDir">, generated: Readonly<Record<string, string>>): Record<string, string> {
  return { ...generated, ...(receipt.stateDir ? { [STATE_DIR_ENV]: receipt.stateDir } : {}) };
}

function resolvedHealth(health: HealthCheck | undefined, command: string[] | undefined, url?: string): HealthCheck | undefined {
  if (health?.type === "command" && command) return { ...health, command };
  if (health?.type === "http" && url) return { type: "http", url, ...(health.expectedStatus ? { expectedStatus: health.expectedStatus } : {}), ...(health.timeoutMs ? { timeoutMs: health.timeoutMs } : {}) };
  return health;
}

function provisionalComposeNetworks(config: DevFnConfig, plan: LifecyclePlan, ownerId: string): Record<string, string[]> {
  return Object.fromEntries(plan.nodes.filter((node) => node.kind === "service").map((node) =>
    [node.name, [`${composeProjectName(config.services![node.name].projectName ?? "devfn", ownerId)}_default`]]));
}

/** Which inputs of an endpoint pass are preflight placeholders rather than leases or effective networks. */
interface ProvisionalInputs { ports?: boolean; networks?: boolean }

/**
 * Resource targets and namespaces are selected first, from the same ports and
 * Compose networks, then handed to the endpoint resolver, whose templates and
 * precedence stay unchanged. Manifests without resources resolve as before.
 * With placeholder ports only manifest-fixed exact ports identify loopback
 * listeners; with provisional networks Compose service-name listeners are
 * unknown, and their collisions wait for a pass with effective networks.
 */
function resolveEndpoints({ composeNames, ...requested }: Omit<EndpointResolutionInput, "resources"> & { composeNames?: Record<string, ComposeServiceDnsNames> },
  provisional: ProvisionalInputs = {}): EndpointResolution {
  const artifacts = artifactDirectories(requested.config, requested.plan, requested.routingIdentity?.runtimeDir);
  const input = artifacts ? { ...requested, artifactDirectories: artifacts } : requested;
  if (!input.config.resources) return resolveEndpointTemplates(input);
  const runtimeId = input.routingIdentity?.runtimeId;
  // Only resource planning reads the other Docker DNS names; the endpoint resolver's network input is unchanged.
  const resources = planResources({ config: input.config, plan: input.plan, ownerId: input.ownerId, ports: input.ports, ...(runtimeId ? { runtimeId } : {}),
    provisionalPorts: provisional.ports === true, provisionalNetworks: provisional.networks === true,
    ...(input.composeNetworks ? { composeNetworks: input.composeNetworks } : {}), ...(composeNames ? { composeNames } : {}), environment: process.env });
  return resolveEndpointTemplates({ ...input, resources });
}

/** Public tunnel URL inputs of the endpoint resolver (publicTemplateInputs). */
type PublicTemplate = Awaited<ReturnType<typeof publicTemplateInputs>>;

/**
 * The Compose interpolation references of each selected service, read from
 * its Compose source without Docker; post-start public URL references among
 * them fail here, before anything else is read or started.
 */
async function composeTemplateReferences(config: DevFnConfig, plan: LifecyclePlan, root: string, identity: RoutingIdentity, ports: Record<string, number>, hostnameSuffix: string | undefined,
  publicTemplate: PublicTemplate, composeNetworks: Record<string, string[]>, provisional: ReturnType<typeof resolveEndpointTemplates>, deadline: number, provisionalPorts: boolean): Promise<Set<string>> {
  const all = new Set<string>();
  // Public and resource references are checked against permissive provisional
  // networks: whatever fails here fails on the effective networks too.
  const checkedReferences: Record<string, Set<string>> = {};
  for (const node of plan.nodes) {
    if (node.kind !== "service") continue;
    const spec = config.services![node.name];
    const selected = provisional.nodes[node.name].environment;
    const environment = createComposeEnvironment({ ...spec, env: selected }, selected);
    const references = await selectedComposeEndpointReferences({ ...spec, env: selected }, root, environment, deadline);
    checkedReferences[node.name] = new Set([...references].filter((name) => name.startsWith("DEVFN_PUBLIC_URL_") || name.startsWith("DEVFN_RESOURCE_")));
    for (const name of references) all.add(name);
  }
  resolveEndpoints({ config, plan, ownerId: identity.instanceId, ports, hostnameSuffix, routingIdentity: identity,
    composeNetworks, composeReferences: checkedReferences, ...publicTemplate }, { ports: provisionalPorts, networks: true });
  return all;
}

async function needsNetworkPreflight(config: DevFnConfig, plan: LifecyclePlan, root: string, identity: RoutingIdentity,
  ports: Record<string, number>, hostnameSuffix: string | undefined, publicTemplate: PublicTemplate): Promise<boolean> {
  // A selected sibling URL reference must fail before creating lifecycle state.
  // Without one, pure template validation is enough here; the locked pass
  // below still reads effective Compose networks before startup or publication.
  // Compose interpolation of a post-start public URL is rejected first, without Docker.
  const siblingTemplates = JSON.stringify(config).includes("{{env.DEVFN_URL_") || resourcesNeedComposeNetworks(config, plan);
  if (siblingTemplates && !publicTemplate.postStartPublicRoutes?.length) return true;
  const composeNetworks = provisionalComposeNetworks(config, plan, identity.instanceId);
  const provisional = resolveEndpoints({ config, plan, ownerId: identity.instanceId, ports, hostnameSuffix, routingIdentity: identity,
    composeNetworks, ...publicTemplate }, { ports: true, networks: true });
  const references = await composeTemplateReferences(config, plan, root, identity, ports, hostnameSuffix, publicTemplate, composeNetworks, provisional, Date.now() + 20_000, true);
  return siblingTemplates || [...references].some((name) => name.startsWith("DEVFN_URL_") || name.startsWith("DEVFN_RESOURCE_"));
}

/**
 * Every caller passes the profile's public template inputs: without them a
 * deterministic DEVFN_PUBLIC_URL_<ROUTE> reference is missing and a post-start
 * one is not rejected.
 */
async function resolveWithComposeNetworks(config: DevFnConfig, plan: LifecyclePlan, root: string, identity: RoutingIdentity, ports: Record<string, number>, hostnameSuffix: string | undefined,
  publicTemplate: PublicTemplate, provisionalPorts = false): Promise<ReturnType<typeof resolveEndpointTemplates>> {
  // Validate literals before calling Docker. Provisional defaults are used only
  // for that read-only validation; the result is never published or started.
  const ownerId = identity.instanceId;
  const provisionalNetworks = provisionalComposeNetworks(config, plan, ownerId);
  const provisional = resolveEndpoints({ config, plan, ownerId, ports, hostnameSuffix, routingIdentity: identity, composeNetworks: provisionalNetworks, ...publicTemplate },
    { ports: provisionalPorts, networks: true });
  const deadline = Date.now() + 20_000;
  if (publicTemplate.postStartPublicRoutes?.length) await composeTemplateReferences(config, plan, root, identity, ports, hostnameSuffix, publicTemplate, provisionalNetworks, provisional, deadline, provisionalPorts);
  const composeNetworks: Record<string, string[]> = {};
  // Keyed by manifest service names, which may spell __proto__.
  const composeNames: Record<string, ComposeServiceDnsNames> = Object.create(null);
  const composeReferences: Record<string, Set<string>> = {};
  for (const node of plan.nodes) {
    if (node.kind !== "service") continue;
    const spec = config.services![node.name];
    const environment = createComposeEnvironment({ ...spec, env: provisional.nodes[node.name].environment }, provisional.nodes[node.name].environment);
    const references = new Set<string>();
    composeNames[node.name] = { networks: {}, overrides: [] };
    composeNetworks[node.name] = await effectiveComposeServiceNetworks({ ...spec, env: provisional.nodes[node.name].environment }, root, ownerId, environment, deadline,
      references, composeNames[node.name]);
    composeReferences[node.name] = references;
  }
  return resolveEndpoints({ config, plan, ownerId, ports, hostnameSuffix, routingIdentity: identity, composeNetworks, composeNames, composeReferences, ...publicTemplate },
    { ports: provisionalPorts });
}

function compareCodepoint(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Startup fingerprints, plus for each process with an envAllowlist the digest of its startup without the inherited
 * allowlisted values and one salted digest per allowlisted name, so status can name the variables whose shell value
 * differs from the one up started with. No value is persisted.
 */
async function startupFingerprints(config: DevFnConfig, root: string, resolved: ReturnType<typeof resolveEndpointTemplates>, salt: string): Promise<{ fingerprints: Record<string, string>; environment: StartupEnvironmentDigests }> {
  const fingerprints: Record<string, string> = {};
  const environment: StartupEnvironmentDigests = { salt, nodes: {} };
  const deadline = Date.now() + 20_000;
  // Resource values may sit under credential-like names that the environment
  // fingerprint masks; the redacted plan still records every selected value.
  // Without resources it is undefined and earlier fingerprints are unchanged.
  const resources = resourcePlanFingerprint(resolved.resources);
  for (const [name, node] of Object.entries(resolved.nodes)) {
    const processSpec = config.processes?.[name];
    const serviceSpec = config.services?.[name];
    const secretNames = new Set([...(processSpec?.secretEnv ?? []), ...(serviceSpec?.secretEnv ?? [])]);
    const declaredEnvironment = Object.entries(node.environment).sort(([a], [b]) => compareCodepoint(a, b))
      .map(([key, value]) => [key, secretNames.has(key) || isCredentialKey(key) ? "<secret-channel>" : value]);
    let startup: unknown;
    if (processSpec) {
      const spec = { ...processSpec, env: node.environment, command: node.command, script: node.script };
      const masked = (key: string, value: string | undefined) => value !== undefined && (secretNames.has(key) || isCredentialKey(key)) ? "<secret-channel>" : value;
      const inherited = createProcessEnvironment(spec);
      const inheritedNames = [...new Set(processSpec.envAllowlist ?? [])].filter((key) => !Object.hasOwn(node.environment, key)).sort(compareCodepoint);
      // Key order is part of the fingerprint: it must stay as earlier releases wrote it, or every running lifecycle reads as changed.
      startup = {
        kind: "process", command: resolveAdapterCommand(spec), cwd: processSpec.cwd ?? ".",
        exposure: processSpec.exposure ?? "local", ports: processSpec.ports ?? [],
        environment: declaredEnvironment,
        inheritedEnvironment: Object.entries(inherited)
          .filter(([key]) => processSpec.envAllowlist?.includes(key) && !Object.hasOwn(node.environment, key))
          .sort(([a], [b]) => compareCodepoint(a, b))
          .map(([key, value]) => [key, masked(key, value)]),
        envAllowlist: [...(processSpec.envAllowlist ?? [])].sort(compareCodepoint), secretEnv: [...(processSpec.secretEnv ?? [])].sort(compareCodepoint),
        resources,
      };
      if (inheritedNames.length) environment.nodes[name] = { base: digest({ ...startup as Record<string, unknown>, inheritedEnvironment: undefined }),
        variables: Object.fromEntries(inheritedNames.map((key) => [key, digest([salt, name, key, masked(key, inherited[key]) ?? null])])) };
    } else if (serviceSpec) {
      const spec = { ...serviceSpec, env: node.environment };
      const environment = createComposeEnvironment(spec, node.environment);
      startup = {
        kind: "service", file: serviceSpec.file ?? "compose.yaml", service: serviceSpec.service,
        projectName: serviceSpec.projectName ?? "devfn", ports: serviceSpec.ports ?? {},
        environment: declaredEnvironment,
        envAllowlist: [...(serviceSpec.envAllowlist ?? [])].sort(compareCodepoint), secretEnv: [...(serviceSpec.secretEnv ?? [])].sort(compareCodepoint),
        source: await fingerprintComposeSource(spec, root, resolved.ownerId, environment, deadline),
        resources,
      };
    } else continue;
    fingerprints[name] = digest(startup);
  }
  return { fingerprints, environment };
}

/** Allowlisted names whose inherited value alone changed a process's startup fingerprint; undefined when anything else changed. */
function inheritedEnvironmentDrift(recorded: StartupEnvironmentDigests | undefined, current: StartupEnvironmentDigests, name: string): string[] | undefined {
  const before = recorded?.nodes[name];
  const now = current.nodes[name];
  if (!before || !now || before.base !== now.base) return undefined;
  const names = [...new Set([...Object.keys(before.variables), ...Object.keys(now.variables)])].sort(compareCodepoint);
  const changed = names.filter((key) => before.variables[key] !== now.variables[key]);
  return changed.length ? changed : undefined;
}

function portSpecFingerprints(config: DevFnConfig, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => {
    const spec = config.ports?.[name] ?? {};
    const canonical = { ...spec, protocol: spec.protocol ?? "tcp", exposure: spec.exposure ?? "loopback" };
    if (!canonical.exact) delete canonical.exact;
    if (!canonical.ephemeral) delete canonical.ephemeral;
    return [name, createHash("sha256")
      .update(JSON.stringify(Object.entries(canonical).sort(([a], [b]) => compareCodepoint(a, b))))
      .digest("hex")];
  }));
}

/** Observe a prerequisite's file identity without invoking a manifest command or reading executable contents. */
async function executableIdentity(root: string, command: string, environment: NodeJS.ProcessEnv = process.env): Promise<string[] | null> {
  const explicitPath = path.isAbsolute(command) || path.basename(command) !== command;
  const directories = explicitPath ? [root] : (environment.PATH ?? "").split(path.delimiter);
  const suffixes = process.platform === "win32" && !path.extname(command)
    ? (environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = path.resolve(root, directory, `${command}${suffix}`);
      try {
        await access(candidate, constants.X_OK);
        const info = await stat(candidate, { bigint: true });
        if (info.isFile()) return [info.dev, info.ino, info.size, info.mtimeNs].map(String);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES") throw error;
      }
    }
  }
  return null;
}

/** Selected settings the per-node and port fingerprints do not cover. */
function lifecycleFingerprint(config: DevFnConfig, plan: LifecyclePlan, runtimeDir: string, policy: Parameters<typeof resolvePolicy>[0]): string {
  const { protectedPorts, excludedPorts, ...ranges } = resolvePolicy(policy, config.project.id);
  return digest({
    runtimeDir, plan,
    outputs: config.environmentOutputs ?? [],
    nodes: plan.nodes.map(({ name, kind }) => kind === "process" ? {
      artifacts: config.processes?.[name].artifacts,
      shutdownTimeoutMs: config.processes?.[name].shutdownTimeoutMs,
      health: config.processes?.[name].health,
      task: config.processes?.[name].task,
    } : {
      persistent: config.services?.[name].persistent,
      health: config.services?.[name].health,
      task: config.services?.[name].task,
    }),
    portPolicy: { ...ranges, protectedPorts: [...protectedPorts].sort((a, b) => a - b), excludedPorts: [...excludedPorts].sort((a, b) => a - b) },
    routes: Object.entries(config.hostnames ?? {}).filter(([, route]) => plan.proxy && (!route.profiles || route.profiles.includes(plan.profile)))
      .sort(([a], [b]) => compareCodepoint(a, b)).map(([name, route]) => [name, route.health]),
  });
}

/** The tools the selected process adapters run, which a manifest need not list as prerequisites. */
function implicitAdapterTools(config: DevFnConfig, plan: LifecyclePlan): Array<{ adapter: string; file: string; args: string[] }> {
  const adapters = new Set(plan.nodes.filter((node) => node.kind === "process").map((node) => config.processes?.[node.name]?.adapter));
  return [
    ...(adapters.has("npm") ? [{ adapter: "npm", file: "npm", args: ["--version"] }] : []),
    ...(adapters.has("pnpm") ? [{ adapter: "pnpm", file: "corepack", args: ["pnpm", "--version"] }] : []),
    ...(adapters.has("xcode") ? [{ adapter: "xcode", file: "xcodebuild", args: ["-version"] }] : []),
    ...(["turbo", "wrangler", "extfn"] as const).filter((adapter) => adapters.has(adapter)).map((adapter) => ({ adapter, file: "npm", args: ["exec", "--offline", "--", adapter, "--version"] })),
  ];
}

type ResolvedNodes = ReturnType<typeof resolveEndpointTemplates>["nodes"];

/** The tool a process's adapter runs, as that process's own environment and directory find it; none for a plain command. */
async function adapterLauncher(config: DevFnConfig, root: string, name: string, nodes: ResolvedNodes): Promise<unknown[] | null> {
  const spec = { ...config.processes![name], env: nodes[name]?.environment };
  if (spec.adapter === "command") return null;
  const [file] = resolveAdapterCommand(spec);
  return [file, await executableIdentity(path.resolve(root, spec.cwd ?? "."), file, createProcessEnvironment(spec))];
}

/**
 * The selected prerequisites with the executables this shell's PATH finds, and the adapter tools with those each
 * process's own environment and directory find, or found when it launched (launched); status, which may run in
 * another shell, never compares it.
 */
async function prerequisiteFingerprint(config: DevFnConfig, plan: LifecyclePlan, root: string, nodes: ResolvedNodes, launched: Readonly<Record<string, unknown[] | null>> = {}): Promise<string> {
  const requirements = (config.prerequisites ?? []).filter((requirement) => !requirement.profiles || requirement.profiles.includes(plan.profile));
  const prerequisites = await Promise.all(requirements.map(async ({ command, version, optional }) => ({ command, version, optional,
    identity: await executableIdentity(root, command === "pnpm" ? "corepack" : command) })));
  const projectPin = requirements.some(({ version }) => version === "project-pinned")
    ? await readFile(path.join(root, "package.json"), "utf8").then((source) => {
      const pin: unknown = JSON.parse(source).packageManager;
      return typeof pin === "string" && /^[a-z][a-z0-9-]*@[\w.+-]+$/i.test(pin) ? pin : null;
    }).catch(() => null) : undefined;
  const adapterTools = await Promise.all(plan.nodes.filter(({ kind }) => kind === "process")
    .map(async ({ name }) => [name, Object.hasOwn(launched, name) ? launched[name] : await adapterLauncher(config, root, name, nodes)]));
  return digest({ prerequisites, projectPin, adapterTools });
}

function readyGeneration(receipt: LifecycleReceipt, state: RegistryState): PortAllocation[] | undefined {
  const live = state.invocations.filter((item) => item.instanceId === receipt.instanceId && LIVE_INVOCATIONS.has(item.state));
  const invocation = live.find((item) => item.id === receipt.invocationId);
  // A replacement still being planned leaves the recorded generation in place; a second running one does not.
  if (invocation?.state !== "ready" || live.some((item) => item !== invocation && (item.state === "ready" || item.state === "stopping")) ||
      invocation.projectId !== receipt.projectId || invocation.profile !== receipt.profile || invocation.launching?.length || invocation.composeLaunches) return;
  const active = state.allocations.filter((item) => (item.instanceId === receipt.instanceId || item.invocationId === receipt.invocationId) && item.state === "active");
  if (active.length !== receipt.allocations.length) return;
  const byId = new Map(active.map((item) => [item.id, item]));
  const verified: PortAllocation[] = [];
  for (const recorded of receipt.allocations) {
    const item = byId.get(recorded.id);
    if (!item || item.invocationId !== receipt.invocationId || item.projectId !== receipt.projectId || item.instanceId !== receipt.instanceId ||
        item.service !== recorded.service || item.port !== recorded.port || item.protocol !== recorded.protocol || item.host !== recorded.host) return;
    if (recorded.state === "planned" && !recorded.process && !recorded.container) {
      // Older receipts kept the reservation snapshot. The registry's owner must still be one the receipt recorded.
      if (item.process && !receipt.processes.some((process) => process.pid === item.process!.pid && process.birthSignature === item.process!.birthSignature)) return;
      if (item.container && !receipt.services.some((service) => service.containerIds.includes(item.container!.id))) return;
    } else if (item.process?.pid !== recorded.process?.pid || item.process?.birthSignature !== recorded.process?.birthSignature || item.container?.id !== recorded.container?.id) return;
    verified.push(item);
    byId.delete(recorded.id);
  }
  return verified;
}

const LIVE_INVOCATIONS: ReadonlySet<RegistryInvocation["state"]> = new Set(["planning", "starting", "ready", "stopping"]);

const liveReceipt = (receipt: LifecycleReceipt | null): LifecycleReceipt | undefined => receipt && receipt.state !== "stopped" ? receipt : undefined;

/**
 * This instance's invocations that still claim the runtime or its ports,
 * except the one a live receipt accounts for. Without a live receipt, an
 * interrupted one that expired without its ports still claims the runtime
 * while what it started may run; a later lifecycle was started only once that
 * was resolved, and may have reused its containers since.
 */
async function unrecordedClaims(instanceId: string, registry: FilePortRegistry, state: RegistryState, receipt: LifecycleReceipt | null): Promise<RegistryInvocation[]> {
  const recorded = liveReceipt(receipt)?.invocationId;
  const claims: RegistryInvocation[] = [];
  for (const item of state.invocations) {
    if (item.instanceId !== instanceId || item.id === recorded) continue;
    if (LIVE_INVOCATIONS.has(item.state) || state.allocations.some((allocation) => allocation.invocationId === item.id && (allocation.state === "planned" || allocation.state === "active")) ||
        (!recorded && item.state === "failed" && item.errorCode === "DEVFN_INTERRUPTED" && await registry.invocationMayRun(item.id))) claims.push(item);
  }
  return claims;
}

/** A path that does not exist, or lies below something that is not a directory; any other failure to read it proves nothing. */
const absentPath = (error: NodeJS.ErrnoException): undefined => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
};

/** Ending a Compose launch can take a while: status sees the claim stopping meanwhile, and as it was once that ended. */
async function whileStopping(registry: FilePortRegistry, claim: RegistryInvocation, action: () => Promise<void>): Promise<void> {
  const { state, updatedAt } = claim;
  await registry.updateInvocation(claim.id, { state: "stopping" });
  try { await action(); }
  finally {
    await registry.transaction((current) => {
      const item = current.invocations.find((invocation) => invocation.id === claim.id);
      if (item) Object.assign(item, { state, updatedAt });
    });
  }
}

/**
 * End the claims an interrupted command, or a lifecycle whose receipt was
 * removed, left behind. Only a claim whose journal proves nothing it launched
 * still runs is ended; any other is refused, never duplicated. Public
 * exposure and proxy routes such a lifecycle left end before its ports are
 * freed. The caller holds the instance's lifecycle lock, so no command works
 * on them. A stop also ends an interrupted Compose launch, as it does for a
 * recorded lifecycle, and keeps the claims, returning what is left, while a
 * public route still awaits withdrawal.
 */
async function endAbandonedClaims(stateDir: string, root: string, identity: InstanceIdentity, receipt: LifecycleReceipt | null, tunnelOverrides: TunnelOverrides, stopping = false): Promise<CleanupResult | undefined> {
  if (!liveReceipt(receipt)) {
    // Without a live receipt, the checkout's own claim still names the state directory that holds the lifecycle's evidence.
    const held = await heldStateDirectory(root, identity.instanceId);
    const recording = held && held !== await realpath(stateDir).catch(() => path.resolve(stateDir)) ? new FilePortRegistry(path.join(held, "registry.json")) : undefined;
    if (recording && (await unrecordedClaims(identity.instanceId, recording, await recording.read(), receipt)).length) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", `${describeInstance(identity)} was started with state directory ${held}, which still records it; rerun with that same --state-dir.`);
    }
  }
  const file = path.join(stateDir, "registry.json");
  // A state directory not created yet, or one that cannot be, holds no claims; creating it reports the latter.
  if (!await lstat(file).catch(absentPath)) return;
  const registry = new FilePortRegistry(file);
  const state = await registry.read();
  if (receipt) assertReceiptOwner(receipt, identity, state);
  const claims = await unrecordedClaims(identity.instanceId, registry, state, receipt);
  const launchesOf = (claim: RegistryInvocation) => stopping ? Object.entries(claim.composeLaunches ?? {}) : [];
  // A launch is found by its Compose project and service, which a later generation shares, so every claim's recorded owners are checked before any launch is ended.
  const checks = [...claims.map((claim) => ({ claim, end: false })), ...claims.filter((claim) => launchesOf(claim).length).map((claim) => ({ claim, end: true }))];
  for (const { claim, end } of checks) {
    const launches = launchesOf(claim);
    if (end) await whileStopping(registry, claim, async () => { for (const [name, launch] of launches) await new ComposeController().stopLaunch({ name, ...launch }); });
    const resolved = launches.map(([name]) => name);
    if (await registry.invocationMayRun(claim.id, resolved)) {
      const leases = state.allocations.filter((allocation) => allocation.invocationId === claim.id);
      if (!claim.ownerJournal && !claim.owners?.length && !claim.launching?.length && !leases.some((lease) => lease.process || lease.container)) {
        // An earlier release recorded no owners, so nothing can prove this start ended; an explicit stop accepts that its ports are free.
        const free = !recentlyRefreshed(claim) && (await Promise.all(leases.map(async (lease) => await isPortAvailable(lease.port, lease.protocol, lease.host)))).every(Boolean);
        if (stopping && free) continue;
        const ports = leases.length ? ` and its ports (${leases.map((lease) => lease.port).join(", ")}) are free` : "";
        throw new DevFnError("DEVFN_RUNTIME_NOT_READY", `Invocation ${claim.id} of ${describeInstance(identity)} has no live receipt and was started by an earlier DevFn release that did not record what it started. Stop anything it left running, then run devfn down, which ends it once it is no longer refreshed${ports}.`,
          { runtime: runtimeOf(identity), invocationId: claim.id, ports: leases.map((lease) => lease.port) });
      }
      const pids = [...new Set((claim.owners ?? []).flatMap((owner) => owner.process ? [owner.process.pid] : []))];
      const containers = [...new Set((claim.owners ?? []).flatMap((owner) => owner.container ? [owner.container.id] : []))];
      const interrupted = (claim.launching ?? []).filter((name) => !resolved.includes(name));
      const owners = [...(pids.length ? [`process groups ${pids.join(", ")}`] : []), ...(containers.length ? [`containers ${containers.join(", ")}`] : []),
        ...(interrupted.length ? [`the interrupted Compose launch of ${interrupted.join(", ")}${stopping ? "" : ", which devfn down ends"}`] : [])].join(" and ");
      throw new DevFnError("DEVFN_RUNTIME_NOT_READY", `Invocation ${claim.id} of ${describeInstance(identity)} has no live receipt, but what it started may still run${owners ? ` (${owners})` : ""}. Check that it belongs to this checkout and stop it, then retry.`,
        { runtime: runtimeOf(identity), invocationId: claim.id, ...(pids.length ? { pids } : {}), ...(containers.length ? { containers } : {}) });
    }
  }
  if (!liveReceipt(receipt) && (claims.length || stopping)) {
    const { withdrawn, outstanding } = await withdrawLifecycleTunnel(stateDir, identity.instanceId, tunnelOverrides);
    const proxy = new CaddyProxyController(stateDir);
    const removedProxy = await proxy.hasInstanceRoutes(identity.instanceId);
    if (removedProxy) await proxy.removeInstance(identity.instanceId);
    if (stopping && outstanding.length) {
      return { stoppedProcesses: [], stoppedServices: claims.flatMap((claim) => Object.keys(claim.composeLaunches ?? {})), withdrawnPublicHostnames: withdrawn, publicOutstanding: outstanding, removedProxy, releasedPorts: false, errors: [] };
    }
  }
  // Released as stopped, its journal is resolved: a container a later start reuses never revives the claim.
  for (const claim of claims) await registry.release({ invocationId: claim.id });
}

/** How long after its registry change a command may still be writing the matching receipt. */
const RECEIPT_WRITE_MS = 10_000;

/** The state of a command still working on this instance, from the claim it refreshes; a claim no longer refreshed was interrupted, which is a degraded runtime, not a transition to wait for. */
function commandInProgress(instanceId: string, state: RegistryState, receipt: LifecycleReceipt | null): LifecycleState | undefined {
  const live = liveReceipt(receipt);
  const working = state.invocations.find((item) => {
    if (item.instanceId !== instanceId || !LIVE_INVOCATIONS.has(item.state) || item.state === "ready" || !recentlyRefreshed(item)) return false;
    if (!live) return true;
    // A replacement being planned has not touched the ready lifecycle yet; one that is starting is stopping it.
    if (live.state === "ready" && item.id !== live.invocationId) return item.state !== "planning" && item.replacingInvocationId === live.invocationId;
    // A command that ended without stopping everything recorded its result after it last refreshed the claim it keeps.
    return ["ready", "planning", "starting"].includes(live.state) || item.updatedAt > live.updatedAt;
  });
  if (working || !live) return working?.state as LifecycleState | undefined;
  // A command changes the registry first and its receipt right after; in between it is still finishing.
  const own = state.invocations.find((item) => item.instanceId === instanceId && item.id === live.invocationId);
  if (!own || Date.now() - Date.parse(own.updatedAt) > RECEIPT_WRITE_MS) return;
  if (own.state === "ready" && live.state === "starting") return "starting";
  if (own.state === "stopped" && live.state === "ready") return "stopping";
}

function assertReceiptOwner(receipt: LifecycleReceipt, identity: InstanceIdentity, state: RegistryState): void {
  const conflicting = state.invocations.some((item) => item.id === receipt.invocationId &&
    (item.instanceId !== identity.instanceId || item.projectId !== identity.projectId));
  if (receipt.projectId !== identity.projectId || conflicting) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `The receipt and registry do not agree on ownership of ${describeInstance(identity)}. Inspect devfn status and devfn ports before retrying.`,
      { runtime: runtimeOf(identity), invocationId: receipt.invocationId });
  }
}

/** A failed start whose rollback stopped everything and released its ports leaves nothing to recover. */
const rolledBack = (receipt: LifecycleReceipt): boolean => receipt.state === "failed" && receipt.cleanup?.releasedPorts === true &&
  !receipt.cleanup.errors.length && !receipt.cleanup.publicOutstanding?.length;

type LiveReadiness = { publicUrls?: Record<string, string>; environmentChanged?: Record<string, string[]>; failure?: "configuration" | "health"; error?: unknown };

function isDockerProxyListener(processName?: string): boolean {
  return Boolean(processName && /^(?:docker-proxy|com\.docker|vpnkit)/i.test(processName));
}

export function selectOwnershipListeners(allocation: PortAllocation | undefined, matches: ListenerInfo[]): ListenerInfo[] {
  const ownedDocker = allocation?.container !== undefined && matches.some((listener) => listener.source === "docker" && listener.containerId !== undefined && (allocation.container!.id.startsWith(listener.containerId) || listener.containerId.startsWith(allocation.container!.id)));
  return ownedDocker ? matches.filter((listener) => listener.source === "docker" || !isDockerProxyListener(listener.process)) : matches;
}

export function hasRecordedProcessOwner(allocations: readonly PortAllocation[], projectId: string, instanceId: string, localProcessPorts: ReadonlyMap<string, "tcp" | "udp">, protocol: "tcp" | "udp"): boolean {
  return allocations.some((allocation) => allocation.projectId === projectId && allocation.instanceId === instanceId && allocation.state === "active" && allocation.process !== undefined && allocation.protocol === protocol && localProcessPorts.get(allocation.service) === protocol);
}

export function resolveAllocationUrls(allocations: readonly PortAllocation[], routes: readonly ProxyRoute[], httpPorts: ReadonlySet<string>, directUrls: Readonly<Record<string, string>> = {}, listenerPorts?: { httpPort: number; httpsPort: number }): Record<string, string> {
  const urls: Record<string, string> = {};
  for (const allocation of allocations) {
    // A service can have several aliases and paths. Prefer a root URL, then
    // choose by stable route ID instead of the persisted route order.
    // Public tunnel origin routes are reached only through their public URLs.
    const route = allocation.protocol === "tcp" ? routes.filter((item) => item.targetPort === allocation.port && item.exposure !== "public")
      .sort((a, b) => {
        const rootA = (a.path ?? "/") === "/" ? 0 : 1;
        const rootB = (b.path ?? "/") === "/" ? 0 : 1;
        return rootA - rootB || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      })[0] : undefined;
    if (route) {
      const resolvedPorts = clientListenerPorts(listenerPorts ?? proxyListenerPorts());
      const port = route.tls === "off" ? resolvedPorts.httpPort : resolvedPorts.httpsPort;
      urls[allocation.service] = `${route.tls === "off" ? "http" : "https"}://${route.hostname}${port === (route.tls === "off" ? 80 : 443) ? "" : `:${port}`}${route.path && route.path !== "/" ? route.path : ""}`;
    }
    else if (allocation.protocol === "tcp" && httpPorts.has(allocation.service)) urls[allocation.service] = directUrls[allocation.service] ?? `http://127.0.0.1:${allocation.port}`;
  }
  return urls;
}

/**
 * The manifest with exact `.localhost` names applied to local routes of a
 * profile, and those names by route. The key "" names the profile's only
 * local route. A start (strict) refuses an unknown, registered-domain or
 * ambiguous route and an invalid name; reading a recorded start (lenient)
 * skips what the manifest no longer has, so that lifecycle shows as changed.
 */
export function withLocalNames(config: DevFnConfig, profile: string, names: Readonly<Record<string, string>> | undefined, strict: boolean): { config: DevFnConfig; names: Record<string, string> } {
  const resolved: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!names || !Object.keys(names).length) return { config, names: resolved };
  const refuse = (message: string) => { if (strict) throw new DevFnError("DEVFN_RUNTIME_INVALID", message); };
  const local = Object.entries(config.hostnames ?? {}).filter(([, spec]) => !spec.domain && (!spec.profiles || spec.profiles.includes(profile))).map(([name]) => name);
  for (const [key, value] of Object.entries(names)) {
    let route = key;
    if (key === "") {
      if (local.length !== 1) {
        refuse(local.length ? `--name <name> needs a profile with one local route; profile ${profile} has ${local.join(", ")}. Use --name <route>=<name>.` : `Profile ${profile} has no local route to name.`);
        continue;
      }
      route = local[0];
    }
    if (!local.includes(route) || !Object.hasOwn(config.hostnames ?? {}, route)) { refuse(`--name: ${route} is not a local route of profile ${profile}; local routes: ${local.join(", ") || "none"}.`); continue; }
    if (Object.hasOwn(resolved, route)) { refuse(`--name names route ${route} more than once.`); continue; }
    try { resolved[route] = exactLocalName(value, `--name ${route}`); }
    catch (error) { refuse(error instanceof Error ? error.message : String(error)); }
  }
  if (!Object.keys(resolved).length) return { config, names: resolved };
  const hostnames = { ...config.hostnames };
  for (const [route, name] of Object.entries(resolved)) {
    const { hostname: _template, ...spec } = hostnames[route]!;
    Object.defineProperty(hostnames, route, { value: { ...spec, name }, enumerable: true, writable: true, configurable: true });
  }
  return { config: { ...config, hostnames }, names: { ...resolved } };
}

async function selectedProxyRoutes(config: DevFnConfig, plan: LifecyclePlan, identity: RoutingIdentity, root: string, ports: Readonly<Record<string, number>>, suffix: string, stateDir: string, verifyActivation = true): Promise<Array<Omit<ProxyRoute, "updatedAt">>> {
  if (!plan.proxy) return [];
  const registrations = Object.values(config.hostnames ?? {}).some((spec) => spec.domain && (!spec.profiles || spec.profiles.includes(plan.profile)))
    ? await readRegisteredDomains(stateDir) : [];
  const routes: Array<Omit<ProxyRoute, "updatedAt">> = [];
  // The holder is the canonical checkout path, as the instance identity is, so another spelling of it matches.
  const holder = Object.values(config.hostnames ?? {}).some((spec) => spec.name || (spec.domain && spec.exact)) ? await realpath(root).catch(() => path.resolve(root)) : undefined;
  const holderFields = holder ? { holder, ...(isNamedRuntime(identity.runtime) ? { holderRuntime: identity.runtime } : {}) } : {};
  for (const [name, spec] of Object.entries(config.hostnames ?? {}).filter(([, value]) => !value.profiles || value.profiles.includes(plan.profile))) {
    if (!plan.portNames.includes(spec.target) || !Number.isInteger(ports[spec.target])) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Selected route ${name} has no selected target port.`);
    const common = { instanceId: identity.instanceId, targetHost: "127.0.0.1", targetPort: ports[spec.target],
      ...(spec.path ? { path: spec.path } : {}), ...(spec.match ? { match: spec.match } : {}), ...(spec.stripPrefix ? { stripPrefix: true } : {}) };
    if (!spec.domain) {
      // An exact name names its holder, so another start asking for it is told whose it is.
      routes.push({ ...common, id: `${identity.instanceId}:${name}`, hostname: localRouteHostname(spec, name, config.project.id, identity.instanceId, suffix), tls: spec.tls ?? "off",
        ...(spec.name ? holderFields : {}) });
      continue;
    }
    const registration = registrations.find((item) => item.domain === spec.domain && item.projectId === config.project.id && item.repositoryIdentity === identity.repositoryIdentity);
    if (!registration) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Domain ${spec.domain} is not registered to this repository and project.`);
    let aliases: string[];
    try { aliases = registeredRouteHostnames({ ...spec, domain: spec.domain }, name, identity); }
    catch (error) { throw new DevFnError("DEVFN_RUNTIME_INVALID", `Route ${name}: ${error instanceof Error ? error.message : String(error)}`); }
    for (const [index, hostname] of aliases.entries()) {
      if (verifyActivation) {
        await verifyLocalDns(hostname);
        if (registration.tls === "certificate") await verifyCertificate(hostname, registration.certificateFile, registration.keyFile);
      }
      // The exact registered name is one lifecycle's at a time, whichever worktree runs it, so it names its holder as an exact .localhost name does.
      routes.push({ ...common, id: `${identity.instanceId}:${name}:${index}`, hostname, tls: registration.tls,
        registeredDomain: registration.domain, projectId: registration.projectId, repositoryIdentity: registration.repositoryIdentity,
        ...(spec.exact && hostname === spec.domain ? holderFields : {}),
        ...(registration.certificateFile ? { certificateFile: registration.certificateFile, keyFile: registration.keyFile } : {}) });
    }
  }
  // Public origin routes are validated against their tunnel binding, never by local loopback DNS.
  routes.push(...(await selectedPublicRoutes(config, plan, identity, ports, stateDir))?.routes ?? []);
  renderCaddyfile(routes.map((route) => ({ ...route, updatedAt: "preflight" })));
  return routes;
}

function receiptRoutesMatch(receipt: LifecycleReceipt, expected: readonly Omit<ProxyRoute, "updatedAt">[]): boolean {
  if (receipt.routes.length !== expected.length) return false;
  const actual = new Map(receipt.routes.map((route) => [route.id, route]));
  if (actual.size !== expected.length) return false;
  return expected.every((route) => {
    const saved = actual.get(route.id);
    if (!saved) return false;
    const current = saved as unknown as Record<string, unknown>;
    // An exact registered route started by a release that recorded no holder still serves the same name; it records one on its next replacement.
    const { holder: _holder, holderRuntime: _holderRuntime, ...unheld } = route;
    const planned = (route.registeredDomain !== undefined && saved.holder === undefined && saved.holderRuntime === undefined ? unheld : route) as unknown as Record<string, unknown>;
    if (current.certificateDigest !== undefined &&
      (route.tls !== "certificate" || typeof current.certificateDigest !== "string" || !/^[a-f0-9]{64}$/.test(current.certificateDigest))) return false;
    return new Set([...Object.keys(current).filter((key) => key !== "updatedAt" && key !== "certificateDigest"), ...Object.keys(planned)]).size === Object.keys(planned).length &&
      Object.entries(planned).every(([key, value]) => current[key] === value);
  });
}

function selectedHttpPorts(config: DevFnConfig, plan: LifecyclePlan): Set<string> {
  const ports = new Set<string>();
  for (const node of plan.nodes) {
    const health = node.kind === "process" ? config.processes?.[node.name]?.health : config.services?.[node.name]?.health;
    if (health?.type === "http" && health.port) ports.add(health.port);
  }
  return ports;
}

function startupOwners(config: DevFnConfig, receipt: LifecycleReceipt): Record<string, { process?: PortAllocation["process"]; container?: PortAllocation["container"] }> {
  const owners: Record<string, { process?: PortAllocation["process"]; container?: PortAllocation["container"] }> = {};
  for (const process of receipt.processes) {
    for (const name of config.processes?.[process.name]?.ports ?? []) {
      owners[name] = { process: { pid: process.pid, ...(process.birthSignature ? { birthSignature: process.birthSignature } : {}) } };
    }
  }
  for (const service of receipt.services) {
    for (const name of Object.keys(config.services?.[service.name]?.ports ?? {})) {
      owners[name] = { container: { id: service.containerIds[0], name: service.composeService,
        ...(service.dockerEnvironment !== undefined ? { dockerEnvironment: service.dockerEnvironment } : {}) } };
    }
  }
  return owners;
}

export async function verifyOwnedLoopbackListeners(processName: string, expected: Array<{ port: number; protocol: "tcp" | "udp" }>, ownerPid: number, scan: ListenerScanResult): Promise<{ port: number; protocol: "tcp" | "udp" } | undefined> {
  const requiredProtocols = new Set<"tcp" | "udp">(expected.length ? expected.map((item) => item.protocol) : ["tcp", "udp"]);
  for (const protocol of requiredProtocols) {
    if (!scan.inspection[protocol]) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Process ${processName} ${protocol.toUpperCase()} listeners could not be inspected for loopback ownership.`);
  }
  const candidates = scan.listeners.filter((listener) => listener.source === "os" && listener.pid !== undefined && (expected.length === 0 || expected.some((item) => item.port === listener.port && item.protocol === listener.protocol)));
  const ownership = await Promise.all(candidates.map(async (listener) => await isProcessTreeMember(listener.pid!, ownerPid)));
  const owned = candidates.filter((_listener, index) => ownership[index]);
  const unsafe = owned.find((listener) => !isLoopbackHost(listener.host));
  if (unsafe) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Process ${processName} exposed port ${unsafe.port} beyond loopback.`);
  return expected.find((item) => !owned.some((listener) => listener.port === item.port && listener.protocol === item.protocol));
}

async function waitForOwnedLoopbackListeners(processName: string, expected: Array<{ port: number; protocol: "tcp" | "udp" }>, ownerPid: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let missing: { port: number; protocol: "tcp" | "udp" } | undefined;
  do {
    if (signal?.aborted) throw cancelledStart(signal, `DevFn startup was cancelled while waiting for ${processName}'s listeners.`);
    if (!processExists(ownerPid)) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Process ${processName} exited before listener ownership could be verified.`);
    const scan = await scanListenerState(false);
    missing = await verifyOwnedLoopbackListeners(processName, expected, ownerPid, scan);
    if (!missing) return;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, Math.min(100, Math.max(1, deadline - Date.now())));
      signal?.addEventListener("abort", done, { once: true });
    });
  } while (Date.now() < deadline || signal?.aborted);
  if (signal?.aborted) throw cancelledStart(signal, `DevFn startup was cancelled while waiting for ${processName}'s listeners.`);
  throw new DevFnError("DEVFN_RUNTIME_INVALID", `Process ${processName} ${missing!.protocol.toUpperCase()} port ${missing!.port} has no verified loopback listener owned by its process tree after ${timeoutMs} ms.`);
}

const sameUrls = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>> | undefined): boolean =>
  Object.keys(a).length === Object.keys(b ?? {}).length && Object.entries(a).every(([name, url]) => b?.[name] === url);

/** Whether a receipt's lifecycle still serves what it recorded; live receives its current public URLs. */
async function receiptIsReady(config: DevFnConfig, root: string, receipt: LifecycleReceipt, processStates: readonly string[], serviceStates: readonly string[],
  live: LiveReadiness = {}, tolerateEnvironment = false): Promise<boolean> {
  live.failure = "configuration";
  const ports = Object.fromEntries(receipt.allocations.map((allocation) => [allocation.service, allocation.port]));
  let resolved: ReturnType<typeof resolveEndpointTemplates>;
  try {
    const plan = createPlan(config, receipt.profile);
    if (plan.portNames.length !== receipt.allocations.length || plan.portNames.some((name) => ports[name] === undefined ||
      (config.ports?.[name]?.exact === true && config.ports[name].preferred !== ports[name])) ||
      plan.nodes.filter((node) => !node.task).length !== receipt.processes.length + receipt.services.length ||
      plan.nodes.some((node) => !node.task && !(node.kind === "process" ? receipt.processes : receipt.services).some((managed) => managed.name === node.name))) return false;
    if (receipt.portSpecFingerprints) {
      const currentPorts = portSpecFingerprints(config, plan.portNames);
      if (Object.keys(currentPorts).length !== Object.keys(receipt.portSpecFingerprints).length ||
        Object.entries(currentPorts).some(([name, fingerprint]) => receipt.portSpecFingerprints?.[name] !== fingerprint)) return false;
    }
    if (receipt.allocations.some((allocation) => allocation.protocol !== (config.ports?.[allocation.service]?.protocol ?? "tcp") ||
      allocation.host !== (config.ports?.[allocation.service]?.exposure === "public" ? "0.0.0.0" : "127.0.0.1"))) return false;
    const loadedPolicy = await loadDevFnPolicy(root, config.policy);
    // Without the runtime identity it started with, the resource plan differs and the lifecycle is not reused.
    const runtimeId = config.resources ? await readRuntimeId(receipt.stateDir ?? defaultStateDir()) : undefined;
    const identity: RoutingIdentity = { ...await resolveInstanceIdentity(config.project.id, root, receipt.runtime), ...(runtimeId ? { runtimeId } : {}) };
    identity.runtimeDir = await secureRuntimeDirectory(config, root, identity.instanceId);
    if (receipt.lifecycleFingerprint && receipt.lifecycleFingerprint !== lifecycleFingerprint(config, plan, identity.runtimeDir, loadedPolicy?.policy ?? null)) return false;
    resolved = await resolveWithComposeNetworks(config, plan, root, identity, ports, loadedPolicy?.policy.hostnameSuffix,
      await publicTemplateInputs(config, plan, identity, receipt.stateDir ?? defaultStateDir()));
    if (!tolerateEnvironment && receipt.prerequisiteFingerprint && receipt.prerequisiteFingerprint !== await prerequisiteFingerprint(config, plan, root, resolved.nodes)) return false;
    if (!receiptRoutesMatch(receipt, await selectedProxyRoutes(config, plan, identity, root, ports,
      loadedPolicy?.policy.hostnameSuffix ?? ".localhost", receipt.stateDir ?? defaultStateDir(), false))) return false;
    const currentUrls = resolveAllocationUrls(receipt.allocations, receipt.routes, selectedHttpPorts(config, plan), resolved.directUrls, receipt.routes.length ? await resolveProxySettings(receipt.stateDir ?? defaultStateDir()) : undefined);
    if (Object.keys(currentUrls).length !== Object.keys(receipt.urls).length ||
      Object.entries(currentUrls).some(([name, url]) => receipt.urls[name] !== url)) return false;
    // Receipts without startup fingerprints (v0.1) still record the resource
    // plan, which can still identify a changed selection. Absent equals absent.
    if (resourcePlanFingerprint(receipt.resources) !== resourcePlanFingerprint(resolved.resources)) return false;
    // Every task completed for its current input revision; a changed one is rerun by a replacement.
    for (const node of plan.nodes.filter((item) => item.task)) {
      const completed = receipt.tasks?.find((item) => item.name === node.name);
      if (!completed || (completed.status !== "succeeded" && completed.status !== "skipped") ||
        completed.inputRevision !== await taskInputRevision(config, root, node, plan.profile, resolved.resources, resolved.nodes[node.name]?.environment, receipt.stateDir ?? defaultStateDir(), receipt.instanceId, completed.lastSuccess?.stateEntries ? undefined : completed.inputRevision)) return false;
    }
    if (receipt.startupFingerprints) {
      const recorded = receipt.startupFingerprints;
      const current = await startupFingerprints(config, root, resolved, receipt.startupEnvironment?.salt ?? "");
      if (Object.keys(current.fingerprints).length !== Object.keys(recorded).length) return false;
      // Only status tolerates a shell whose allowlisted values differ from up's: the running lifecycle is unchanged,
      // and up and restart still treat a changed environment as a changed lifecycle.
      const changed: Record<string, string[]> = {};
      for (const [name, fingerprint] of Object.entries(current.fingerprints)) {
        if (recorded[name] === fingerprint) continue;
        // A command readiness probe runs with this shell's values, so it cannot confirm the readiness of what up started.
        const names = tolerateEnvironment && Object.hasOwn(recorded, name) && config.processes?.[name]?.health?.type !== "command"
          ? inheritedEnvironmentDrift(receipt.startupEnvironment, current.environment, name) : undefined;
        if (!names) return false;
        // A completed task's inherited values do not affect the running lifecycle, and a reused success may not have
        // run with the values this receipt recorded, so its drift is tolerated without being reported.
        if (!config.processes?.[name]?.task) changed[name] = names;
      }
      if (Object.keys(changed).length) live.environmentChanged = changed;
    }
    live.failure = "health";
    // A ready receipt must still have its committed proxy routes and live public connector.
    if (!await new CaddyProxyController(receipt.stateDir ?? defaultStateDir()).instanceRoutesLive(receipt.instanceId, receipt.routes)) return false;
    if (receipt.tunnel) {
      const publicUrls = await livePublicUrls(receipt.stateDir ?? defaultStateDir(), receipt.instanceId, receipt.tunnel, config,
        await selectedPublicRoutes(config, plan, identity, ports, receipt.stateDir ?? defaultStateDir()));
      if (!publicUrls) return false;
      live.publicUrls = publicUrls;
    }
  } catch (error) {
    // A busy proxy proves nothing about this lifecycle; never replace it on that basis.
    if (error && typeof error === "object" && "code" in error && error.code === "DEVFN_REGISTRY_LOCK_TIMEOUT") throw error;
    live.error = error;
    return false;
  }
  const compose = new ComposeController();
  const supervisor = new ProcessSupervisor();
  const processReady = await Promise.all(receipt.processes.map(async (managed, index) => {
    const spec = config.processes?.[managed.name];
    if (!spec || processStates[index] !== "running") return false;
    try {
      const ready = await checkReadinessNow({
        health: resolvedHealth(spec.health, resolved.nodes[managed.name]?.healthCommand, resolved.nodes[managed.name]?.healthUrl), ports, logPath: managed.logPath, cwd: managed.cwd, environment: createProcessEnvironment({ ...spec, env: resolved.nodes[managed.name]?.environment }, lifecycleGeneratedEnvironment(receipt, resolved.generated)),
        previouslyReady: Boolean(managed.readyAt || receipt.state === "ready"), isAlive: async () => await supervisor.status(managed) === "running",
      });
      if (!ready || spec.exposure === "public") return ready;
      const expected = (spec.ports ?? []).map((name) => ({ port: ports[name], protocol: config.ports?.[name]?.protocol ?? "tcp" }));
      return !(await verifyOwnedLoopbackListeners(managed.name, expected, managed.pid, await scanListenerState(false)));
    } catch { return false; }
  }));
  const serviceReady = await Promise.all(receipt.services.map(async (managed, index) => {
    const spec = config.services?.[managed.name];
    if (!spec || serviceStates[index] !== "running") return false;
    return await checkReadinessNow({
      health: resolvedHealth(spec.health, resolved.nodes[managed.name]?.healthCommand, resolved.nodes[managed.name]?.healthUrl), ports, logPath: "", cwd: root, environment: createComposeReadinessEnvironment(spec, resolved.nodes[managed.name]?.readinessEnvironment ?? {}),
      previouslyReady: receipt.state === "ready", isAlive: async () => await compose.status(managed) === "running",
      readLog: async () => await compose.logs({ ...managed, logsDisabled: Boolean(managed.logsDisabled || spec.secretEnv?.length) }, 1000, managed.startedAt),
    });
  }));
  return processReady.every(Boolean) && serviceReady.every(Boolean);
}

type Diagnostic = { code: string; severity: "error" | "warning" | "info"; message: string; details?: unknown };

/**
 * Read-only diagnostics of local HTTPS previews: who holds the proxy's HTTPS
 * listener, and for each selected route how its name resolves and what
 * certificate the proxy serves for it. It changes no listener, DNS or trust
 * setting; a check that cannot run says why.
 */
async function routeDiagnostics(config: DevFnConfig, root: string, plan: LifecyclePlan, identity: RoutingIdentity, stateDir: string): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  let settings: Awaited<ReturnType<typeof resolveProxySettings>>;
  try { settings = await resolveProxySettings(stateDir); }
  catch { return diagnostics; } // proxyPreflight already reports invalid settings.
  const listener = await proxyHttpsListenerState(stateDir).catch(() => undefined);
  if (listener?.state === "owned") diagnostics.push({ code: "DEVFN_PROXY_HTTPS_LISTENER", severity: "info", message: `The HTTPS listener port ${listener.port} is held by DevFn's own Caddy.`, details: listener });
  else if (listener?.state === "free") diagnostics.push({ code: "DEVFN_PROXY_HTTPS_LISTENER", severity: "info", message: `The HTTPS listener port ${listener.port} is free; DevFn's Caddy binds it when a route needs it.`, details: listener });
  else if (listener?.state === "foreign") diagnostics.push({ code: "DEVFN_PROXY_HTTPS_LISTENER", severity: "info", message: `The HTTPS listener port ${listener.port} is held by another process; DevFn never takes it over.`, details: listener });
  else diagnostics.push({ code: "DEVFN_PROXY_HTTPS_LISTENER", severity: "warning", message: `Who holds the HTTPS listener port ${listener?.port ?? settings.httpsPort} could not be verified.`, ...(listener ? { details: listener } : {}) });
  const forwardTarget = installedForwardTarget();
  if (forwardTarget !== undefined && forwardTarget === settings.httpsPort) {
    diagnostics.push({ code: "DEVFN_PROXY_FORWARD_TARGET_UNUSABLE", severity: "info", message: `The port 443 forward is installed. While it is, port ${forwardTarget} is not usable directly (a direct connection to it hangs on macOS); use the 443 address. DevFn's own checks and URLs already do.`, details: { port: forwardTarget } });
  }
  let routes: Array<Omit<ProxyRoute, "updatedAt">>;
  try {
    const suffix = (await loadDevFnPolicy(root, config.policy))?.policy.hostnameSuffix ?? ".localhost";
    // Leases do not exist before a start; any port stands in, since only names and TLS are inspected.
    routes = (await selectedProxyRoutes(config, plan, identity, root, Object.fromEntries(plan.portNames.map((name) => [name, 1])), suffix, stateDir, false)).filter((route) => route.exposure !== "public");
  } catch (error) {
    return [...diagnostics, { code: "DEVFN_ROUTE_UNRESOLVED", severity: "error", message: `Routes of this profile cannot be resolved: ${error instanceof Error ? error.message : String(error)}` }];
  }
  for (const route of routes) {
    const dns = await inspectRouteDns(route.hostname);
    // A .localhost name need not resolve for a browser, which treats it as loopback itself; command-line clients can differ.
    const lenient = dns.state === "unresolved" && route.hostname.endsWith(".localhost");
    diagnostics.push({ code: dns.state === "loopback" ? "DEVFN_ROUTE_DNS_OK" : "DEVFN_ROUTE_DNS_INVALID",
      severity: dns.state === "loopback" ? "info" : lenient || dns.state === "unavailable" ? "warning" : "error", message: dns.message, details: { hostname: route.hostname, state: dns.state, addresses: dns.addresses } });
    if (route.tls === "off") continue;
    const certificate = await inspectRouteCertificate(route.hostname, clientListenerPorts(settings).httpsPort);
    diagnostics.push({ code: certificate.state === "valid" ? "DEVFN_ROUTE_CERTIFICATE_OK" : certificate.state === "unavailable" ? "DEVFN_ROUTE_CERTIFICATE_UNAVAILABLE" : "DEVFN_ROUTE_CERTIFICATE_INVALID",
      severity: certificate.state === "valid" ? "info" : certificate.state === "unavailable" || certificate.state === "untrusted" ? "warning" : "error", message: certificate.message, details: { hostname: route.hostname, state: certificate.state } });
  }
  return diagnostics;
}

/** A repeated start requires the recorded routes to answer their configured checks. */
async function routesAnswer(config: DevFnConfig, receipt: LifecycleReceipt): Promise<boolean> {
  if (!receipt.routes.length) return true;
  return await reportRouteHealth(config, receipt.profile, receipt.instanceId, receipt.routes, await resolveProxySettings(receipt.stateDir ?? defaultStateDir()))
    .then((reports) => reports.every((report) => report.health !== "unhealthy"), () => false);
}

/** Hold an instance's lifecycle lock in a state directory; one without hard links for its owner record is refused as for the runtime identity. */
async function withStateDirLifecycleLock<T>(stateDir: string, instanceId: string, action: () => Promise<T>): Promise<T> {
  let entered = false;
  try { return await withFileLock(path.join(stateDir, `lifecycle-${instanceId}.lock`), async () => { entered = true; return await action(); }, LIFECYCLE_LOCK); }
  catch (error) {
    if (!entered) refuseWithoutHardLinks(stateDir, error);
    throw error;
  }
}

/**
 * Give busy owners one second. For a verified-dead holder, allow the
 * lock record to age past the stale window so gc can recover it.
 */
const ORPHAN_PROBE_LOCK = { busyTimeoutMs: 1_000, timeoutMs: LIFECYCLE_LOCK.staleMs + 1_000, staleMs: LIFECYCLE_LOCK.staleMs };

/**
 * Remove proxy routes no lifecycle can still own, for example after a
 * worktree was deleted while running. Holding an instance's lifecycle lock
 * proves no command of it runs; every process and container identity its
 * lifecycles recorded must then be verified dead. Live or ambiguous
 * instances keep their routes.
 */
export async function recoverOrphanedProxyRoutes(requestedStateDir: string, tunnelOverrides: TunnelOverrides = {}): Promise<string[]> {
  let stateDir: string;
  try { stateDir = await realpath(requestedStateDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const proxy = new CaddyProxyController(stateDir);
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const recovered: string[] = [];
  const failures: string[] = [];
  // An owner whose proxy routes are gone may still have published tunnel hostnames.
  const published = await tunnelOwners(stateDir).catch((error: unknown) => { failures.push(error instanceof Error ? error.message : String(error)); return []; });
  const routed = [...new Set([...await proxy.routedInstanceIds(), ...published])].sort(compareNames);
  // The OAuth relay has no lifecycle lock; its recorded identities show
  // whether it may still run. Recovery also ends a dead relay's claim and
  // record after a route transition already dropped its route. A relay
  // command holding its lock owns the relay, as a lifecycle command does.
  if (routed.includes(OAUTH_RELAY_OWNER_ID) || await lstat(relayPaths(stateDir).dir).then(() => true, () => false)) {
    let entered = false;
    try {
      if (await recoverOAuthRelayRoute(stateDir, proxy, {
        lockTimeoutMs: ORPHAN_PROBE_LOCK.timeoutMs,
        busyTimeoutMs: ORPHAN_PROBE_LOCK.busyTimeoutMs,
        onLocked: () => { entered = true; },
      })) recovered.push(OAUTH_RELAY_OWNER_ID);
    } catch (error) {
      // Only a relay command holding the service lock is skipped; a lock timeout inside it fails recovery.
      if (entered || !(error && typeof error === "object" && "code" in error && error.code === "DEVFN_REGISTRY_LOCK_TIMEOUT")) throw error;
    }
  }
  for (const instanceId of routed) {
    if (instanceId === OAUTH_RELAY_OWNER_ID) continue;
    if (await recoverOrphanedInstance(stateDir, instanceId, proxy, registry, tunnelOverrides, failures)) recovered.push(instanceId);
  }
  if (failures.length) throw new DevFnError("DEVFN_RUNTIME_INVALID", `Public routes of some orphaned owners are not fully withdrawn; owners whose exposure may continue keep their routes: ${failures.join(" ")}`, { recovered, failures });
  return recovered;
}

/**
 * Remove one instance's routes when no lifecycle of it can still run; true
 * when they were removed. A lifecycle command of the instance in progress, or
 * a recorded identity that may still run, keeps them.
 */
async function recoverOrphanedInstance(stateDir: string, instanceId: string, proxy: CaddyProxyController, registry: FilePortRegistry, tunnelOverrides: TunnelOverrides, failures: string[]): Promise<boolean> {
  let entered = false;
  let recovered = false;
  try {
    await withFileLock(path.join(stateDir, `lifecycle-${instanceId}.lock`), async () => {
      entered = true;
      if (await withRoutingLock(stateDir, async () => await registry.instanceMayRun(instanceId))) return;
      // The held lifecycle lock keeps this instance from starting, so its
      // public routes are withdrawn, and only then its proxy routes removed,
      // without holding the shared routing lock across provider calls.
      // A failed withdrawal keeps this owner's routes and fails only its
      // recovery; an outstanding part stays journaled and is reported.
      try { failures.push(...(await withdrawLifecycleTunnel(stateDir, instanceId, tunnelOverrides)).outstanding.map((item) => `${instanceId}: ${item}`)); }
      catch (error) { failures.push(`${instanceId}: ${error instanceof Error ? error.message : String(error)}`); return; }
      await withRoutingLock(stateDir, async () => await proxy.removeInstance(instanceId));
      recovered = true;
    }, ORPHAN_PROBE_LOCK);
  } catch (error) {
    // A lifecycle command of this instance is running; it owns its routes.
    if (!entered && error && typeof error === "object" && "code" in error && error.code === "DEVFN_REGISTRY_LOCK_TIMEOUT") return false;
    throw error;
  }
  return recovered;
}

/**
 * Before a start reserves anything, an exact `.localhost` name it asks for
 * must be free. Routes of a holder that can no longer run are reclaimed
 * first, as devfn ports gc would; a live holder refuses the start with a
 * message naming where it runs and how to free the name.
 */
async function claimLocalNames(stateDir: string, routes: readonly Omit<ProxyRoute, "updatedAt">[], instanceId: string, tunnelOverrides: TunnelOverrides): Promise<void> {
  const hostnames = [...new Set(routes.filter((route) => route.holder !== undefined).map((route) => route.hostname.toLowerCase()))];
  if (!hostnames.length) return;
  const proxy = new CaddyProxyController(stateDir);
  let holders = await proxy.hostnameHolders(hostnames, instanceId);
  if (!holders.length) return;
  const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
  const failures: string[] = [];
  let reclaimed = false;
  for (const holder of [...new Set(holders.map((route) => route.instanceId))].sort(compareNames)) {
    // Only a DevFn lifecycle is reclaimed here; a service route owned by a recorded process is not judged by the registry.
    if (holder === OAUTH_RELAY_OWNER_ID || holders.some((route) => route.instanceId === holder && route.serviceProcess !== undefined)) continue;
    if (await recoverOrphanedInstance(stateDir, holder, proxy, registry, tunnelOverrides, failures)) reclaimed = true;
  }
  if (reclaimed) holders = await proxy.hostnameHolders(hostnames, instanceId);
  if (!holders.length) return;
  const held = holders.sort((a, b) => compareNames(a.hostname.toLowerCase(), b.hostname.toLowerCase()))[0];
  if (held.instanceId.startsWith("attach-")) {
    const claimPid = await findAttachHolderPid(stateDir, held.instanceId);
    const pidLabel = claimPid !== undefined ? ` pid ${claimPid}` : "";
    throw new DevFnError(
      "DEVFN_LOCAL_NAME_HELD",
      `${held.hostname} is held by \`devfn attach\` process${pidLabel} (${held.instanceId}). Free it by stopping that process${otherNameHint(routes, held.hostname)}.`,
      {
        hostname: held.hostname,
        holderInstanceId: held.instanceId,
        holderKind: "attach",
        ...(claimPid !== undefined ? { holderPid: claimPid } : {}),
        ...(failures.length ? { reclaimFailures: failures } : {}),
      },
    );
  }
  const flags = `${held.holderRuntime ? ` --runtime ${held.holderRuntime}` : ""}${await stateDirFlag(stateDir)}`;
  const where = held.holder
    ? `the DevFn lifecycle in ${held.holder}${held.holderRuntime ? ` (runtime ${held.holderRuntime})` : ""}. Free it by running devfn down${flags} in ${held.holder}`
    : `DevFn instance ${held.instanceId}. Free it by stopping that lifecycle with devfn down${flags}`;
  throw new DevFnError("DEVFN_LOCAL_NAME_HELD", `${held.hostname} is held by ${where}${otherNameHint(routes, held.hostname)}.`,
    { hostname: held.hostname, holderInstanceId: held.instanceId, ...(held.holder ? { holder: held.holder } : {}), ...(held.holderRuntime ? { holderRuntime: held.holderRuntime } : {}), ...(failures.length ? { reclaimFailures: failures } : {}) });
}

function parseAttachPidFromInstanceId(instanceId: string): number | undefined {
  const match = /^attach-.+-pid-(\d+)-/.exec(instanceId);
  if (!match) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

async function findAttachHolderPid(stateDir: string, instanceId: string): Promise<number | undefined> {
  try {
    const { claims } = await readLocalNameClaims(stateDir, { ignoreUnreadable: true });
    const match = claims.find((item) => item.instanceId === instanceId && typeof item.pid === "number");
    if (match && typeof match.pid === "number") return match.pid;
  } catch { /* fall back to instance id */ }
  return parseAttachPidFromInstanceId(instanceId);
}

/**
 * How a refused start can still run beside the holder: another --name for an
 * exact .localhost name, a named runtime (which serves its generated alias)
 * for an exact registered domain.
 */
function otherNameHint(routes: readonly Omit<ProxyRoute, "updatedAt">[], hostname: string): string {
  const route = routes.find((item) => item.holder !== undefined && item.hostname.toLowerCase() === hostname.toLowerCase());
  return route?.registeredDomain ? ", or start this one as a named runtime (--runtime <name>), which serves its generated alias if that alias also resolves to loopback (and, with certificate TLS, the certificate covers it)" : ", or start this one with another --name";
}

/** The --state-dir a suggested command needs: none for the default state directory. */
async function stateDirFlag(stateDir: string): Promise<string> {
  const [actual, standard] = await Promise.all([realpath(stateDir).catch(() => path.resolve(stateDir)), realpath(defaultStateDir()).catch(() => path.resolve(defaultStateDir()))]);
  return actual === standard ? "" : ` --state-dir ${JSON.stringify(actual)}`;
}

/**
 * Under the routing lock, before a start reserves its ports: every exact name
 * of its selected routes is claimed for its invocation in the state
 * directory's local-names.json. A name another instance claimed for an
 * invocation that is still recorded and may still run is refused, so of two
 * starts asking for one name at once only the first proceeds; claims of
 * ended or vanished invocations lapse. The returned commit records this
 * start's claims once its reservation exists.
 */
async function claimLocalNamesLocked(registry: FilePortRegistry, stateDir: string, routes: readonly Omit<ProxyRoute, "updatedAt">[], instanceId: string, invocationId: string): Promise<() => Promise<void>> {
  const file = localNamesFile(stateDir);
  const wanted = [...new Map(routes.filter((route) => route.holder !== undefined).map((route) => [route.hostname.toLowerCase(), route])).values()];
  if (!wanted.length) {
    // A start without exact names drops this instance's earlier claims with its reservation; an unreadable file never stops it.
    const { claims, unreadable } = await readLocalNameClaims(stateDir, { ignoreUnreadable: true });
    if (unreadable) return async () => undefined;
    return claims.some((claim) => claim.instanceId === instanceId) ? async () => await writeLocalNameClaims(stateDir, claims.filter((claim) => claim.instanceId !== instanceId)) : async () => undefined;
  }
  let claims: StoredLocalNameClaim[];
  try { claims = (await readLocalNameClaims(stateDir)).claims; }
  catch (error) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `Local name claims ${file} are unreadable; inspect or remove that file: ${error instanceof Error ? error.message : String(error)}`);
  }
  const state = await registry.read();
  const live = new Map<string, boolean>();
  const others: StoredLocalNameClaim[] = [];
  // A claim whose attach rollback could not remove its route stays as the recovery marker until the attach sweep
  // removes the route; it never counts as a holder.
  const pendingCleanup: StoredLocalNameClaim[] = [];
  for (const claim of claims.filter((item) => item.instanceId !== instanceId)) {
    if (claim.cleanupPending) { pendingCleanup.push(claim); continue; }
    const invocation = state.invocations.find((item) => item.id === claim.invocationId && item.instanceId === claim.instanceId);
    if (!invocation || invocation.state === "stopped" || invocation.state === "failed") continue;
    if (!live.has(claim.instanceId)) live.set(claim.instanceId, await registry.instanceMayRun(claim.instanceId));
    if (live.get(claim.instanceId)) others.push(claim);
  }
  const held = others.find((claim) => wanted.some((route) => route.hostname.toLowerCase() === claim.hostname));
  if (held) {
    if (held.kind === "attach" || held.instanceId.startsWith("attach-")) {
      const attachPid = typeof held.pid === "number" ? held.pid : parseAttachPidFromInstanceId(held.instanceId);
      const pidLabel = attachPid !== undefined ? ` pid ${attachPid}` : "";
      throw new DevFnError(
        "DEVFN_LOCAL_NAME_HELD",
        `${held.hostname} is held by \`devfn attach\` process${pidLabel} (${held.instanceId}). Free it by stopping that process${otherNameHint(routes, held.hostname)}.`,
        { hostname: held.hostname, holderInstanceId: held.instanceId, holder: held.holder, holderKind: "attach", ...(attachPid !== undefined ? { holderPid: attachPid } : {}) },
      );
    }
    const flags = `${held.holderRuntime ? ` --runtime ${held.holderRuntime}` : ""}${await stateDirFlag(stateDir)}`;
    throw new DevFnError("DEVFN_LOCAL_NAME_HELD", `${held.hostname} is held by the DevFn lifecycle in ${held.holder}${held.holderRuntime ? ` (runtime ${held.holderRuntime})` : ""}, which may still be starting. Free it by running devfn down${flags} in ${held.holder}${otherNameHint(routes, held.hostname)}.`,
      { hostname: held.hostname, holderInstanceId: held.instanceId, holder: held.holder, ...(held.holderRuntime ? { holderRuntime: held.holderRuntime } : {}) });
  }
  return async () => await writeLocalNameClaims(stateDir, [...pendingCleanup, ...others, ...wanted.map((route) => ({ hostname: route.hostname.toLowerCase(), instanceId, invocationId, holder: route.holder!, ...(route.holderRuntime ? { holderRuntime: route.holderRuntime } : {}) }))]);
}

type NoteUnverifiedProcess = (managed: ManagedProcess, errorIndex: number) => void;

/**
 * Stop a recorded process and its group only through its verified identity.
 * An exited wrapper with an empty group, or a readable different birth
 * signature, proves it gone; a live PID whose identity cannot be read, or a
 * wrapper that exited while its group lives on, may still be it, so teardown
 * cannot complete. A stop refused on identity grounds proves nothing by
 * itself: only a later status of stopped or identity-mismatch does.
 */
async function stopVerifiedProcess(managed: ManagedProcess, supervisor: ProcessSupervisor, result: CleanupResult, runtime: string | undefined, noteUnverified?: NoteUnverifiedProcess): Promise<void> {
  const unverified = () => `Process ${managed.name} (PID ${managed.pid}) may still run but its identity cannot be verified; DevFn will not signal it.`;
  const status = await supervisor.status(managed);
  if (status === "stopped" || status === "identity-mismatch") return;
  const repeatDown = "repeat this devfn down invocation with the same options";
  try {
    await supervisor.stop(managed);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "DEVFN_PROCESS_STOP_FAILED" && noteUnverified && error instanceof Error) {
      noteUnverified(managed, result.errors.length);
      result.errors.push(`${error.message} After the processes stop, ${repeatDown}.`);
      return;
    }
    if (code !== "DEVFN_PROCESS_OWNERSHIP_MISMATCH" && code !== "DEVFN_PROCESS_IDENTITY_UNVERIFIED") throw error;
    const after = await supervisor.status(managed);
    if (after === "running" || after === "unverified") {
      if (after === "unverified") noteUnverified?.(managed, result.errors.length);
      const down = isNamedRuntime(runtime) ? `devfn down --runtime ${runtime}` : "devfn down";
      const retry = noteUnverified ? repeatDown : `rerun ${down}`;
      result.errors.push(`${code === "DEVFN_PROCESS_IDENTITY_UNVERIFIED" && error instanceof Error ? error.message : unverified()} Stop what remains, then ${retry}.`);
    }
    return;
  }
  const after = await supervisor.status(managed);
  if (after === "running" || after === "unverified") {
    if (after === "unverified") noteUnverified?.(managed, result.errors.length);
    result.errors.push(`Process ${managed.name} (PID ${managed.pid}) did not exit when stopped.`);
    return;
  }
  result.stoppedProcesses.push(managed.name);
}

/**
 * The registry journal outlives the receipt and can hold what the receipt
 * never listed: an owner of a receipt rewritten outside DevFn, or a Compose
 * launch interrupted before its identity was recorded, which resolves only
 * once its launcher is verified gone. Each is stopped by verified identity or
 * reported; none is assumed gone.
 */
async function stopJournaledOwners(receipt: LifecycleReceipt, registry: FilePortRegistry, supervisor: ProcessSupervisor, compose: ComposeController, result: CleanupResult, noteUnverified?: NoteUnverifiedProcess): Promise<void> {
  let invocation: RegistryInvocation | undefined;
  try { invocation = (await registry.read()).invocations.find((item) => item.id === receipt.invocationId); }
  catch (error) { result.errors.push(error instanceof Error ? error.message : String(error)); return; }
  if (!invocation) return;
  const listedProcesses = new Set(receipt.processes.map((managed) => `${managed.pid}:${managed.birthSignature ?? ""}`));
  const listedContainers = new Set(receipt.services.flatMap((managed) => managed.containerIds));
  for (const owner of invocation.owners ?? []) {
    try {
      if (owner.process && !listedProcesses.has(`${owner.process.pid}:${owner.process.birthSignature ?? ""}`)) {
        // The receipt began before this owner started, so only the owner's
        // own record time can judge a legacy signature; without it, none.
        await stopVerifiedProcess({ name: owner.node, pid: owner.process.pid, ...(owner.process.birthSignature ? { birthSignature: owner.process.birthSignature } : {}),
          command: [], cwd: receipt.root, logPath: "", startedAt: owner.process.recordedAt ?? "" }, supervisor, result, receipt.runtime, noteUnverified);
      } else if (owner.container && !listedContainers.has(owner.container.id) && await inspectContainerRunning(owner.container) !== false) {
        result.errors.push(`Container ${owner.container.id} of ${owner.node} is journaled for invocation ${receipt.invocationId} but not in its receipt and may still run; stop it, then rerun devfn down.`);
      }
    } catch (error) { result.errors.push(error instanceof Error ? error.message : String(error)); }
  }
  for (const node of invocation.launching ?? []) {
    const launch = invocation.composeLaunches?.[node];
    if (!launch) {
      result.errors.push(`The launch of ${node} by invocation ${receipt.invocationId} was interrupted before its identity was recorded; DevFn cannot find what it started.`);
      continue;
    }
    try {
      await compose.stopLaunch({ name: node, ...launch });
      if (!result.stoppedServices.includes(node)) result.stoppedServices.push(node);
    } catch (error) { result.errors.push(error instanceof Error ? error.message : String(error)); }
  }
}

/** A selected tunnel binding is an external resource, not consent: every start of a public profile needs the explicit confirmation. */
function assertPublicExposureConfirmed(options: UpOptions, plan: LifecyclePlan): void {
  const processes = plan.nodes.filter((node) => node.kind === "process" && options.config.processes?.[node.name]?.exposure === "public").map((node) => node.name);
  const ports = plan.portNames.filter((name) => options.config.ports?.[name]?.exposure === "public");
  const tunnel = profileTunnel(options.config, plan);
  if ((processes.length || ports.length || tunnel) && !options.allowPublic) {
    throw new DevFnError("DEVFN_PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED", "This profile declares public exposure. Review it and rerun with --allow-public.", { processes, ports, ...(tunnel ? { tunnel } : {}) });
  }
}

export class DevFnOrchestrator {
  public constructor(private readonly tunnelOverrides: TunnelOverrides = {}) {}

  public async up(options: UpOptions): Promise<UpResult> {
    try { return await this.startUp(options); }
    catch (error) {
      // Before the start closure nothing was started, so whatever an abort surfaced as there (a cancelled task wait, a lock wait, a killed child) is the interrupt or deadline.
      // An error that already reports a rollback (details.cleanup) or carries a start-abort code is kept.
      const reported = error instanceof DevFnError && (startAbortCode(error) || error.details?.cleanup !== undefined);
      if (options.signal?.aborted && startAbortCode(options.signal.reason) && !reported) {
        const reason = cancelledStart(options.signal, "DevFn startup was cancelled.");
        // A DevFn error with its own account (routes not restored, public routes not withdrawn, a cancelled task) follows the reason with its message and details.
        if (error instanceof DevFnError && error.code !== "DEVFN_CANCELLED") throw new DevFnError(reason.code, `${reason.message} ${error.message}`, { ...(error.details ?? {}), ...(reason.details ?? {}), causeCode: error.code });
        throw error instanceof DevFnError ? new DevFnError(reason.code, `${reason.message} ${error.message}`, reason.details) : reason;
      }
      throw error;
    }
  }

  private async startUp(options: UpOptions): Promise<UpResult> {
    const checkpoint = (message: string) => { if (options.signal?.aborted) throw cancelledStart(options.signal, message); };
    checkpoint("DevFn startup was cancelled before it began.");
    validateDevFnConfig(options.config);
    // Exact names given for this start override the manifest's hostnames for every step that follows.
    const { localNames, ...rest } = options;
    const namedPlan = createPlan(options.config, options.profile);
    if (localNames && Object.keys(localNames).length && !namedPlan.proxy) throw new DevFnError("DEVFN_RUNTIME_INVALID", `--name needs the proxy; profile ${namedPlan.profile} does not enable it.`);
    const named = withLocalNames(options.config, namedPlan.profile, localNames, true);
    options = { ...rest, config: named.config, ...(Object.keys(named.names).length ? { localNames: named.names } : {}) };
    validateDevFnConfig(options.config);
    const plan = createPlan(options.config, options.profile);
    const requestedStateDir = options.stateDir ?? defaultStateDir();
    const identity = await resolveInstanceIdentity(options.config.project.id, options.root, options.runtime);
    assertRuntimeIsolation(options.config, plan, identity);
    return await withInstanceLifecycleLock(options.root, identity.instanceId, async () => {
      checkpoint("DevFn startup was cancelled while waiting for the lifecycle lock; nothing was started.");
      const receipt = await readReceipt(options.config, options.root, identity.instanceId, runtimeOf(identity));
      const stateDir = await realpath(requestedStateDir).catch(() => path.resolve(requestedStateDir));
      if (receipt && receipt.state !== "stopped") assertReceiptStateDir(receipt, stateDir);
      await endAbandonedClaims(stateDir, options.root, identity, receipt, this.tunnelOverrides);
      if (!options.replace && receipt && receipt.state !== "stopped" && !rolledBack(receipt)) {
        const reused = await this.reuseExisting(options, plan, identity, receipt, stateDir);
        checkpoint("DevFn startup was cancelled during verification; nothing was started.");
        return reused;
      }
      return await this.startNew(options, plan, identity, requestedStateDir);
    });
  }

  /** The recorded lifecycle of a repeated start, verified ready with unchanged inputs; anything else is refused without changing it. */
  private async reuseExisting(options: UpOptions, plan: LifecyclePlan, identity: InstanceIdentity, receipt: LifecycleReceipt, stateDir: string): Promise<UpResult> {
    assertPublicExposureConfirmed(options, plan);
    const details = { runtime: runtimeOf(identity), invocationId: receipt.invocationId };
    const notReady = () => new DevFnError("DEVFN_RUNTIME_NOT_READY", `${describeInstance(identity)} could not be verified ready. Inspect it with devfn status, then use devfn down to recover it or devfn restart to replace it with the same runtime and state directory.`, details);
    const allocations = receipt.state === "ready" ? readyGeneration(receipt, await new FilePortRegistry(path.join(stateDir, "registry.json")).read()) : undefined;
    if (!allocations) throw notReady();
    const drift = () => new DevFnError("DEVFN_RUNTIME_DRIFT", `Startup inputs for ${describeInstance(identity)} have changed. Review them, then repeat this invocation with restart in place of up to apply the changes.`, details);
    if (plan.profile !== receipt.profile) throw drift();
    const supervisor = new ProcessSupervisor();
    const compose = new ComposeController();
    const [processStates, serviceStates] = await Promise.all([
      Promise.all(receipt.processes.map((item) => supervisor.status(item))),
      Promise.all(receipt.services.map((item) => compose.status(item))),
    ]);
    if (processStates.some((state) => state !== "running") || serviceStates.some((state) => state !== "running")) throw notReady();
    const live: LiveReadiness = {};
    if (!await receiptIsReady(options.config, options.root, receipt, processStates, serviceStates, live)) {
      // Inputs that cannot be resolved at all (a literal credential, a removed certificate) are reported as a start reports them, not as drift a restart would apply.
      if (live.failure === "configuration") throw live.error ?? drift();
      throw notReady();
    }
    if (!await routesAnswer(options.config, receipt)) throw notReady();
    if (options.rerunTasks?.length) throw new DevFnError("DEVFN_ALREADY_RUNNING", `${describeInstance(identity)} is already running. A task reruns on a start; replace this lifecycle with devfn restart ${options.rerunTasks.map((name) => `--rerun-task ${name}`).join(" ")}.`, details);
    // Public URLs a shared connector restart reassigned are recorded; the lifecycle and every connector are kept.
    if (live.publicUrls && !sameUrls(live.publicUrls, receipt.publicUrls)) {
      receipt = { ...receipt, publicUrls: live.publicUrls, updatedAt: new Date().toISOString() };
      await writeReceipt(receipt);
    }
    return { ...receipt, allocations, alreadyRunning: true };
  }

  /** Prepare a start or an explicit replacement while the checkout-wide lifecycle lock is held. */
  private async startNew(options: UpOptions, plan: LifecyclePlan, identity: RoutingIdentity, requestedStateDir: string): Promise<LifecycleReceipt> {
    assertPublicExposureConfirmed(options, plan);
    // Resource namespaces include this runtime's identity. Preflight plans
    // with the recorded one, or a new one recorded only with the state
    // directory once preflight passed.
    if (options.config.resources) identity.runtimeId = await readRuntimeId(requestedStateDir) ?? newRuntimeId();
    await assertEnvironmentOutputsAvailable(options.config, options.root, identity, requestedStateDir);
    identity.runtimeDir = await secureRuntimeDirectory(options.config, options.root, identity.instanceId);
    const loadedPolicy = await loadDevFnPolicy(options.root, options.config.policy);
    // Effective network evidence must reject unreachable sibling references
    // before state creation. Re-read it under the lifecycle lock after ports
    // are reserved because the Compose source can change between these steps.
    const preflightPorts = Object.fromEntries(plan.portNames.map((name) => [name, 1]));
    await selectedProxyRoutes(options.config, plan, identity, options.root, preflightPorts, loadedPolicy?.policy.hostnameSuffix ?? ".localhost", requestedStateDir);
    // A reference to a public URL that exists only after start fails here, before any lease, process or connector.
    const publicTemplate = await publicTemplateInputs(options.config, plan, identity, requestedStateDir);
    const resolvePreflight = async () => await needsNetworkPreflight(options.config, plan, options.root, identity, preflightPorts, loadedPolicy?.policy.hostnameSuffix, publicTemplate)
      ? await resolveWithComposeNetworks(options.config, plan, options.root, identity, preflightPorts, loadedPolicy?.policy.hostnameSuffix, publicTemplate, true)
      : resolveEndpoints({ config: options.config, plan, ownerId: identity.instanceId, routingIdentity: identity, ports: preflightPorts,
        hostnameSuffix: loadedPolicy?.policy.hostnameSuffix, composeNetworks: provisionalComposeNetworks(options.config, plan, identity.instanceId), ...publicTemplate }, { ports: true, networks: true });
    let preflight = await resolvePreflight();
    const decideTasks = async (stateDir: string, locked?: { signal?: AbortSignal }) => await preflightTasks({ config: options.config, plan, root: options.root, stateDir, instanceId: identity.instanceId,
      ...(preflight.resources ? { resources: preflight.resources } : {}), environments: preflight.nodes, ...(options.rerunTasks ? { rerunTasks: options.rerunTasks } : {}), ...(locked ? { locked } : {}) });
    // Unknown reruns, missing task inputs and blocked tasks fail here; the locked start decides again from the journals.
    await decideTasks(requestedStateDir);
    if (options.signal?.aborted) throw cancelledStart(options.signal, "DevFn startup was cancelled during planning; nothing was started.");
    const withdraw = await makeStateDirectory(options.config, options.root, identity, requestedStateDir, true);
    try { return await this.upInstance(options, await realpath(requestedStateDir), identity, loadedPolicy, decideTasks, async () => { preflight = await resolvePreflight(); }); }
    catch (error) {
      await withdraw().catch(() => undefined);
      throw error;
    }
  }

  private async upInstance(options: UpOptions, stateDir: string, identity: RoutingIdentity, loadedPolicy: Awaited<ReturnType<typeof loadDevFnPolicy>>,
    decideTasks: (stateDir: string, locked?: { signal?: AbortSignal }) => Promise<unknown>, replan: () => Promise<void>): Promise<LifecycleReceipt> {
    return await withStateDirLifecycleLock(stateDir, identity.instanceId, async () => {
      // A concurrent first start may have recorded another; the locked pass plans with the recorded one.
      const recorded = identity.runtimeId ? await recordRuntimeId(stateDir, identity.runtimeId) : undefined;
      if (recorded && recorded !== identity.runtimeId) {
        identity.runtimeId = recorded;
        await replan();
      }
      // Environment-output files are claimed checkout-wide before anything
      // else changes; a start that never records its receipt gives them back.
      const claim = await claimEnvironmentOutputs(options.config, options.root, identity, stateDir);
      try { return await this.upLocked(options, stateDir, identity, loadedPolicy, decideTasks, claim); }
      catch (error) {
        await claim.restore().catch(() => undefined);
        throw error;
      }
    });
  }

  private async upLocked(options: UpOptions, stateDir: string, identity: RoutingIdentity, loadedPolicy: Awaited<ReturnType<typeof loadDevFnPolicy>>,
    decideTasks: (stateDir: string, locked?: { signal?: AbortSignal }) => Promise<unknown>, claim: EnvironmentOutputClaim): Promise<LifecycleReceipt> {
    // Concurrent starts may have ended task attempts since the preflight,
    // and a dead DevFn may have left one: tasks are settled and decided
    // again from their journals before any lease, replacement or node.
    await decideTasks(stateDir, { ...(options.signal ? { signal: options.signal } : {}) });
    if (options.signal?.aborted) throw cancelledStart(options.signal, "DevFn startup was cancelled during planning; nothing was started.");
    // Health and teardown may wait for minutes. The instance lock protects
    // this lifecycle while sibling route/lease transitions use the short
    // shared routing lock below.
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    const oldReady = await this.prepareExisting(options, stateDir, identity, loadedPolicy, registry, true, () => claim.previousStopped()); // A prior invocation stopped here no longer holds its outputs, also when this start fails.
    // Unless a ready lifecycle is kept for replacement, public exposure this
    // owner still has, also without a receipt, ends before any lease or
    // node start; a public profile republishes once it is ready.
    if (!oldReady) await withdrawLifecycleTunnel(stateDir, identity.instanceId, this.tunnelOverrides).catch((error: unknown) => {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", `Public routes of this lifecycle could not be withdrawn before startup: ${error instanceof Error ? error.message : String(error)}`);
    });
    const start = await this.prepareUpLocked(options, stateDir, identity, loadedPolicy, claim, oldReady);
    return await start();
  }

  private async prepareUpLocked(options: UpOptions, stateDir: string, identity: RoutingIdentity, loadedPolicy: Awaited<ReturnType<typeof loadDevFnPolicy>>, claim: EnvironmentOutputClaim, oldReady?: LifecycleReceipt): Promise<() => Promise<LifecycleReceipt>> {
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    const plan = createPlan(options.config, options.profile);
    const profileHostnames = Object.entries(options.config.hostnames ?? {}).filter(([, spec]) => !spec.profiles || spec.profiles.includes(plan.profile));
    const proxyPorts = plan.proxy && profileHostnames.length ? await resolveProxySettings(stateDir) : undefined;
    const baseListenerPorts = proxyPorts ? [proxyPorts.httpPort, proxyPorts.httpsPort, ...(profileTunnel(options.config, plan) ? [PUBLIC_ORIGIN_PORT] : [])] : [];
    const preflightPorts = Object.fromEntries(plan.portNames.map((name) => [name, 1]));
    const routes = await selectedProxyRoutes(options.config, plan, identity, options.root, preflightPorts,
      loadedPolicy?.policy.hostnameSuffix ?? ".localhost", stateDir);
    // Local TLS routes also bind the forward target listener (macOS), so no lease may take that port.
    const forwardPort = forwardTargetPortFor();
    const listenerPorts = forwardPort !== undefined && proxyPorts && routes.some((route) => route.exposure !== "public" && route.tls !== "off") ? [...baseListenerPorts, forwardPort] : baseListenerPorts;
    assertPublicExposureConfirmed(options, plan); // Again: a caller can change its configuration while the start prepares.
    const tunnel = profileTunnel(options.config, plan);
    const invocationId = randomUUID();
    const runtimeDir = await secureRuntimeDirectory(options.config, options.root, identity.instanceId);
    const policy = resolvePolicy(loadedPolicy?.policy ?? null, options.config.project.id);
    const suffix = loadedPolicy?.policy.hostnameSuffix ?? ".localhost";
    const configuredHostnames = Object.fromEntries(profileHostnames.filter(([, spec]) => !spec.domain).map(([name, spec]) => [spec.target, localRouteHostname(spec, name, options.config.project.id, identity.instanceId, suffix)]));
    if (options.signal?.aborted) throw cancelledStart(options.signal, "DevFn startup was cancelled before ports were leased; nothing was started.");
    await claimLocalNames(stateDir, routes, identity.instanceId, this.tunnelOverrides);
    const allocations = await withRoutingLock(stateDir, async () => {
      const prior = await readReceipt(options.config, options.root, identity.instanceId, runtimeOf(identity));
      if (prior && prior.state !== "stopped") assertReceiptStateDir(prior, stateDir);
      const replacingInvocationId = prior?.state === "ready" ? prior.invocationId : undefined;
      // A start of another instance that reserved one of these names, but has not activated its routes yet, holds it too.
      const commitLocalNames = await claimLocalNamesLocked(registry, stateDir, routes, identity.instanceId, invocationId);
      await registry.assertReplacementAvailable(listenerPorts, identity.instanceId,
        plan.portNames.map((name) => ({ name, spec: options.config.ports?.[name] ?? {} })),
        async () => {
          if (!routes.length) return;
          const proxy = new CaddyProxyController(stateDir);
          await proxy.assertRouteOwnershipAvailable(routes, identity.instanceId);
          await proxy.assertActivationReady(routes, identity.instanceId);
        }, replacingInvocationId);
      await registry.recoverInterrupted(identity.instanceId);
      const reserved = await registry.reserve({
        projectId: options.config.project.id,
        instanceId: identity.instanceId,
        invocationId,
        profile: plan.profile,
        requests: plan.portNames.map((name) => ({ name, spec: options.config.ports?.[name] ?? {}, ...(configuredHostnames[name] ? { hostname: configuredHostnames[name] } : {}) })),
        ...policy,
        // A selected proxy route claims both listener ports across protocols.
        ...(listenerPorts.length ? { proxyListenerPorts: listenerPorts } : {}),
        ...(oldReady ? { replacingInvocationId: oldReady.invocationId } : {}),
      });
      try { await commitLocalNames(); }
      catch (error) {
        await registry.release({ invocationId, errorCode: "DEVFN_RUNTIME_INVALID" }).catch(() => undefined);
        throw error;
      }
      return reserved;
    });
    const ports = Object.fromEntries(allocations.map((item) => [item.service, item.port]));
    let resolved: ReturnType<typeof resolveEndpointTemplates>;
    // The binding is read once per start: consumers resolve their public URLs from the same selection that is published.
    let publicSelection: PublicSelection | undefined;
    try {
      publicSelection = await selectedPublicRoutes(options.config, plan, identity, ports, stateDir);
      resolved = await resolveWithComposeNetworks(options.config, plan, options.root, identity, ports, suffix, selectionTemplateInputs(publicSelection));
    } catch (error) {
      await registry.release({ invocationId, errorCode: "DEVFN_ENDPOINT_RESOLUTION_FAILED" });
      throw error;
    }
    const environment = resolved.environment;
    let fingerprints: Awaited<ReturnType<typeof startupFingerprints>>;
    try {
      fingerprints = await startupFingerprints(options.config, options.root, resolved, randomBytes(16).toString("hex"));
    }
    catch (error) {
      await registry.release({ invocationId, errorCode: "DEVFN_STARTUP_FINGERPRINT_FAILED" });
      throw error;
    }
    const proxy = new CaddyProxyController(stateDir);
    let activatedRoutes: Awaited<ReturnType<typeof proxy.upsert>> | undefined;
    // An interrupted replacement can leave committed routes the prior receipt
    // never recorded, so the proxy's own state decides what to reconcile.
    let reconcileRoutes = false;
    let priorRoutes: ProxyRouteSnapshot | undefined;
    try {
      reconcileRoutes = oldReady !== undefined && (routes.length > 0 || oldReady.routes.length > 0 || await proxy.hasInstanceRoutes(identity.instanceId));
      // Activation prunes certificate snapshots no committed route uses, so
      // the prior routes' material is captured now for any rollback.
      if (reconcileRoutes) priorRoutes = await proxy.captureInstanceRoutes(identity.instanceId);
    } catch (error) {
      await registry.release({ invocationId, errorCode: "DEVFN_PROXY_CONFIG_INVALID" });
      throw error;
    }
    // Restore this instance's routes as they were before preactivation, and
    // only when its committed or pending route state actually changed: a
    // rejected candidate leaves both untouched and keeps its own error.
    const restorePriorRoutes = async (): Promise<void> => {
      if (!priorRoutes) return;
      const before = new Set([priorRoutes.committed, priorRoutes.pending].filter(Boolean).map((value) => JSON.stringify(value)));
      const after = await proxy.instanceRouteState(identity.instanceId).catch(() => undefined);
      if (after && [after.committed, after.pending].filter(Boolean).every((value) => before.has(JSON.stringify(value)))) return;
      await proxy.restoreInstanceRoutes(identity.instanceId, priorRoutes);
    };
    const rollbackFailure = async (): Promise<string | undefined> => activatedRoutes
      ? await restorePriorRoutes().then(() => undefined, (error: unknown) => `prior routes could not be restored: ${error instanceof Error ? error.message : String(error)}`)
      : undefined;
    if (oldReady && reconcileRoutes) {
      try {
        // Caddy run/reload can fail after validate. Activate the final routes
        // while the previous ready lifecycle and receipt are still intact.
        const finalRoutes = await selectedProxyRoutes(options.config, plan, identity, options.root, ports, suffix, stateDir);
        activatedRoutes = await proxy.upsert(finalRoutes, identity.instanceId);
      } catch (error) {
        try { await restorePriorRoutes(); }
        catch (rollbackError) {
          // The invocation's listener claim stays while its routes remain.
          await registry.release({ invocationId, errorCode: "DEVFN_PROXY_RELOAD_FAILED" }).catch(() => undefined);
          throw new DevFnError("DEVFN_RUNTIME_INVALID", `Proxy activation failed and prior routes could not be restored: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
        }
        await registry.release({ invocationId, errorCode: "DEVFN_PROXY_RELOAD_FAILED" });
        throw error;
      }
    }
    const receipt: LifecycleReceipt = {
      version: 1, projectId: options.config.project.id, instanceId: identity.instanceId, ...(identity.runtime ? { runtime: identity.runtime } : {}), invocationId, profile: plan.profile,
      state: "starting", root: options.root, runtimeDir, stateDir: path.resolve(stateDir), startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      allocations, processes: [], services: [], startedNodes: [], routes: activatedRoutes ?? [], urls: {}, environmentOutputs: [],
      startupFingerprints: fingerprints.fingerprints,
      ...(Object.keys(fingerprints.environment.nodes).length ? { startupEnvironment: fingerprints.environment } : {}),
      portSpecFingerprints: portSpecFingerprints(options.config, plan.portNames),
      lifecycleFingerprint: lifecycleFingerprint(options.config, plan, runtimeDir, loadedPolicy?.policy ?? null),
      ...(options.localNames ? { localNames: options.localNames } : {}),
      ...(resolved.resources ? { resources: resolved.resources } : {}),
    };
    try {
      await registry.updateInvocation(invocationId, { state: "starting" });
    } catch (error) {
      const rollback = await rollbackFailure();
      await registry.release({ invocationId, errorCode: "DEVFN_RECEIPT_WRITE_FAILED" }).catch(() => undefined);
      if (rollback) {
        throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unable to record the replacement, and its ${rollback}`,
          { cause: error instanceof Error ? error.message : String(error), priorInvocationId: oldReady?.invocationId, priorStopped: false, routesRestored: false });
      }
      throw error;
    }
    return async () => {
      // Interrupted after the leases were taken but before anything stopped or started: give them back and leave a prior ready runtime as it was.
      if (options.signal?.aborted) {
        const rollback = await rollbackFailure();
        await registry.release({ invocationId, errorCode: "DEVFN_CANCELLED" }).catch(() => undefined);
        const cancelled = cancelledStart(options.signal, "DevFn startup was cancelled before anything started.");
        throw new DevFnError(cancelled.code, rollback ? `${cancelled.message} Its ${rollback}` : cancelled.message, { ...(cancelled.details ?? {}), ...(oldReady ? { priorStopped: false } : {}) });
      }
      let receiptWritten = false;
      // Once the stable receipt has landed, a failure, also later in the same
      // save, is recorded there as failed rather than left starting.
      const save = async () => await writeReceipt(receipt, { runtimeCopy: claim.runtimePath, onStable: () => { receiptWritten = true; } });
      const heartbeat = setInterval(() => { void registry.updateInvocation(invocationId, {}).catch(() => undefined); }, 60_000);
      heartbeat.unref();
      const supervisor = new ProcessSupervisor();
      const compose = new ComposeController();
      if (oldReady) {
        // Replacement is stop-then-start: everything that can be checked
        // without running the new source was validated above. The old
        // processes are not relaunched after a later failure because their
        // source in the working tree may already have changed.
        const stopped = await this.cleanup(oldReady, registry, supervisor, compose, proxy, false, true, true);
        if (stopped.errors.length) {
          clearInterval(heartbeat);
          // Part of the prior lifecycle may still run, so it keeps its receipt,
          // leases and routes for an explicit down. A failed route rollback
          // is reported as such, never as routes kept.
          const rollback = await rollbackFailure();
          await registry.release({ invocationId, errorCode: "DEVFN_REPLACEMENT_STOP_FAILED" }).catch(() => undefined);
          oldReady.cleanup = rollback ? { ...stopped, errors: [...stopped.errors, rollback] } : stopped;
          oldReady.state = "degraded";
          oldReady.updatedAt = new Date().toISOString();
          await writeReceipt(oldReady).catch(() => undefined);
          throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unable to stop the prior lifecycle for replacement${rollback ? `, and its ${rollback}` : ""}; run devfn down before retrying.`,
            { cleanup: oldReady.cleanup, priorInvocationId: oldReady.invocationId, priorStopped: false, ...(activatedRoutes ? { routesRestored: !rollback } : {}) });
        }
      }
      try {
        // The prior processes are gone. The replacement's planned leases
        // already cover every port it reuses, so the prior leases end here,
        // before its receipt is superseded.
        if (oldReady) await registry.release({ invocationId: oldReady.invocationId });
        // Outputs are written before this start has a receipt: each is
        // attributed in the output claim as it is written, and a named
        // runtime refuses a file that appeared since the claim. Every
        // generated write of the start (runtime.env, each receipt copy, logs,
        // Compose files, artifacts) is checked as it happens to land in the
        // runtime directory the claim bound (claim.runtimePath).
        await claim.assertRuntimeDirectory();
        await writeEnvironmentOutputs(options.root, runtimeDir, options.config.environmentOutputs ?? [], environment, runtimeOf(identity),
          { write: claim.write, runtimePath: claim.runtimePath, written: receipt.environmentOutputs });
        await save();
        // From here this receipt holds the output claim until down.
        await claim.commit();
        receiptWritten = true;
        const launched: Record<string, unknown[] | null> = {};
        for (const node of plan.nodes) {
          if (node.kind === "process" && !node.task) launched[node.name] = await adapterLauncher(options.config, options.root, node.name, resolved.nodes);
          if (options.signal?.aborted) throw cancelledStart(options.signal, `DevFn startup was cancelled before ${node.name} started.`);
          await this.startSelectedNode(node, { options, identity, receipt, resolved, ports, allocations, supervisor, compose, registry, runtimePath: claim.runtimePath, save });
          receipt.updatedAt = new Date().toISOString();
          await save();
        }
        // This start may itself have installed or rebuilt a tool, which is no later change, unless a process already runs the earlier one.
        receipt.prerequisiteFingerprint = await prerequisiteFingerprint(options.config, plan, options.root, resolved.nodes, launched);
        // A cancellation observed as the last task ended still never ends ready.
        if (options.signal?.aborted) throw cancelledStart(options.signal, "DevFn startup was cancelled.");
        if (plan.proxy && !activatedRoutes) {
          const routes = await selectedProxyRoutes(options.config, plan, identity, options.root, ports, suffix, stateDir);
          receipt.routes = await proxy.upsert(routes, identity.instanceId);
        } else if (activatedRoutes) receipt.routes = activatedRoutes;
        receipt.urls = resolveAllocationUrls(allocations, receipt.routes, selectedHttpPorts(options.config, plan), resolved.directUrls, receipt.routes.length ? await resolveProxySettings(stateDir) : undefined);
        // Service readiness came first; a configured route check then has to pass through the proxy itself, so a healthy upstream behind a broken route is not ready.
        const routeChecks = receipt.routes.length ? routeCheckTargets(options.config, plan.profile, identity.instanceId, receipt.routes, await resolveProxySettings(stateDir)) : [];
        if (routeChecks.length) {
          const unhealthy = await waitForRouteChecks(routeChecks, options.signal);
          if (options.signal?.aborted) throw cancelledStart(options.signal, "DevFn startup was cancelled.");
          if (unhealthy) throw new DevFnError("DEVFN_ROUTE_UNHEALTHY", `Route ${unhealthy.target.name} (${unhealthy.target.probe.hostname}) did not become healthy: ${unhealthy.result.message}`,
            { route: unhealthy.target.name, hostname: unhealthy.target.probe.hostname, state: unhealthy.result.state, ...(unhealthy.result.status === undefined ? {} : { status: unhealthy.result.status }) });
        }
        // Public exposure starts last, once every node is ready and the
        // public origin routes are active; a profile without a tunnel
        // withdraws any this owner still publishes.
        if (publicSelection) {
          if (options.signal?.aborted) throw cancelledStart(options.signal, "DevFn startup was cancelled before public exposure.");
          await save();
          if (options.signal?.aborted) throw cancelledStart(options.signal, "DevFn startup was cancelled before public exposure.");
          const { hostnames, urls, outstanding } = await publishLifecycleTunnel(stateDir, identity.instanceId, publicSelection, options.config, this.tunnelOverrides);
          receipt.tunnel = { binding: publicSelection.binding.name, hostnames, urlTiming: publicSelection.timing, ...(outstanding.length ? { outstanding } : {}) };
          receipt.publicUrls = urls;
        } else await withdrawLifecycleTunnel(stateDir, identity.instanceId, this.tunnelOverrides);
        if (!receipt.routes.length && await proxy.hasInstanceRoutes(identity.instanceId)) await proxy.removeInstance(identity.instanceId);
        if (options.signal?.aborted) throw cancelledStart(options.signal, "DevFn startup was cancelled.");
        clearInterval(heartbeat);
        await registry.markActive(invocationId, startupOwners(options.config, receipt));
        // The receipt records the leases as activated, so status reports them as active, not as the planned snapshot taken before.
        const activated = new Map((await registry.read()).allocations.filter((item) => item.invocationId === invocationId).map((item) => [item.id, item]));
        receipt.allocations = receipt.allocations.map((item) => activated.get(item.id) ?? item);
        receipt.state = "ready";
        receipt.updatedAt = new Date().toISOString();
        await save();
        if (options.signal?.aborted) throw cancelledStart(options.signal, "DevFn startup was cancelled."); // An abort during activation or the ready write rolls back: no await follows.
        return receipt;
      } catch (thrown) {
        // An interrupt or deadline decides the outcome whatever error the abort surfaced as in the phase it hit.
        // A cancelled task keeps its own account (its name and what it left unknown) after the reason.
        const reason = options.signal?.aborted && !startAbortCode(thrown) ? cancelledStart(options.signal, "DevFn startup was cancelled.") : undefined;
        // A plain abort (no start reason) records DEVFN_CANCELLED, keeping a cancelled task's own error with its name and warning.
        const error: unknown = reason && startAbortCode(reason)
          ? new DevFnError(reason.code, thrown instanceof DevFnError && thrown.code === "DEVFN_CANCELLED" ? `${reason.message} ${thrown.message}` : reason.message, reason.details)
          : thrown instanceof DevFnError && thrown.code === "DEVFN_CANCELLED" ? thrown : reason ?? thrown;
        const cleanup = await this.cleanup(receipt, registry, supervisor, compose, proxy, true);
        const causeCode = error && typeof error === "object" && "code" in error ? String(error.code) : "DEVFN_START_FAILED";
        const message = error instanceof Error ? error.message : String(error);
        const details = {
          cleanup,
          causeCode,
          ...(error instanceof PortRegistryError && error.code === "DEVFN_REGISTRY_LOCK_TIMEOUT" ? { causeDetails: error.details } : {}),
          ...(error instanceof DevFnError && error.code === "DEVFN_ROUTE_UNHEALTHY" ? { causeDetails: error.details } : {}),
        };
        const abortFailure = startAbortCode(error) ? error as DevFnError : undefined;
        const fail = (code: DevFnError["code"], text: string, extra: Record<string, unknown>) => new DevFnError(abortFailure?.code ?? code,
          abortFailure ? `${abortFailure.message} ${cleanup.errors.length || cleanup.publicOutstanding?.length ? `Rollback was incomplete (${[...cleanup.errors, ...(cleanup.publicOutstanding?.length ? [`public exposure may remain: ${cleanup.publicOutstanding.join(", ")}`] : [])].join("; ")}); run devfn down.` : "What it started was rolled back."}${oldReady ? " The prior runtime was already stopped and was not restarted." : ""}` : text, { ...(abortFailure?.details ?? {}), ...extra });
        if (!receiptWritten && !oldReady && !cleanup.errors.length) {
          // Nothing started and no receipt recorded this start; its leases
          // and routes are released, and earlier state stays as it was.
          if (error instanceof DevFnError && error.code === "DEVFN_RUNTIME_INVALID") throw new DevFnError(error.code, error.message, { ...error.details, cleanup });
          throw fail("DEVFN_START_FAILED", `DevFn startup failed: ${message}`, details);
        }
        receipt.state = "failed";
        receipt.cleanup = cleanup;
        receipt.error = { code: causeCode, message: oldReady ? `${message} The prior runtime was already stopped and was not restored.` : message };
        receipt.updatedAt = new Date().toISOString();
        // The stable receipt records the failure; a runtime directory
        // redirected since the claim gets no copy.
        await save().catch(() => undefined);
        if (oldReady) {
          throw fail("DEVFN_START_FAILED", `DevFn replacement failed after prior invocation ${oldReady.invocationId} was stopped; it was not restarted: ${message}`,
            { ...details, priorInvocationId: oldReady.invocationId, priorStopped: true });
        }
        throw fail("DEVFN_START_FAILED", `DevFn startup failed: ${message}`, details);
      } finally {
        clearInterval(heartbeat);
      }
    };
  }

  private async prepareExisting(options: UpOptions, stateDir: string, identity: RoutingIdentity, loadedPolicy: Awaited<ReturnType<typeof loadDevFnPolicy>>, registry: FilePortRegistry, deferReadyCleanup = false,
    onStopped?: () => void): Promise<LifecycleReceipt | undefined> {
    const existing = await readReceipt(options.config, options.root, identity.instanceId, runtimeOf(identity));
    if (existing && existing.state !== "stopped") {
      assertReceiptStateDir(existing, stateDir);
      // down holds this instance lock for its whole run, so a stopping
      // invocation seen here was interrupted; finish that stop first. A ready
      // receipt is replaceable only while its registry invocation is ready.
      const registered = (await registry.read()).invocations.find((item) => item.id === existing.invocationId)?.state;
      if (registered === "stopping") {
        if (await this.stopExisting(existing, stateDir, registry) === "stopped") onStopped?.();
        return undefined;
      }
      const processStates = await Promise.all(existing.processes.map((item) => new ProcessSupervisor().status(item)));
      const serviceStates = await Promise.all(existing.services.map((item) => new ComposeController().status(item)));
      // A lifecycle of only setup tasks has nothing running once they completed; one that never started anything is cleaned up first.
      const allRunning = (processStates.length + serviceStates.length > 0 || (existing.tasks?.length ?? 0) > 0) && processStates.every((state) => state === "running") && serviceStates.every((state) => state === "running");
      // Validate the replacement while the old lifecycle still owns its ports
      // and containers. A malformed source must never turn a ready service off.
      const replacementPlan = createPlan(options.config, options.profile);
      const existingPorts = Object.fromEntries(existing.allocations.map((allocation) => [allocation.service, allocation.port]));
      const replacementPorts = Object.fromEntries(replacementPlan.portNames.map((name) => [name, existingPorts[name] ?? 1]));
      // Ports the old lifecycle does not lease are placeholders, so this pass is provisional.
      const replacement = await resolveWithComposeNetworks(options.config, replacementPlan, options.root, identity, replacementPorts, loadedPolicy?.policy.hostnameSuffix,
        await publicTemplateInputs(options.config, replacementPlan, identity, stateDir), true);
      await startupFingerprints(options.config, options.root, replacement, "");
      if (existing.state === "ready" && allRunning && deferReadyCleanup && registered === "ready") return existing;
      if (await this.stopExisting(existing, stateDir, registry) === "stopped") onStopped?.();
    }
  }

  private async stopExisting(existing: LifecycleReceipt, stateDir: string, registry: FilePortRegistry, preserveRoutes = false): Promise<LifecycleReceipt["state"]> {
    const recovered = await this.cleanup(existing, registry, new ProcessSupervisor(), new ComposeController(), new CaddyProxyController(stateDir), existing.state !== "ready", preserveRoutes);
    if (recovered.errors.length) {
      // Part of it may still run: it keeps its receipt, leases and routes
      // for an explicit down, and is never reported stopped.
      existing.cleanup = recovered;
      existing.state = "degraded";
      existing.updatedAt = new Date().toISOString();
      await writeReceipt(existing).catch(() => undefined);
      throw new DevFnError("DEVFN_RUNTIME_INVALID", `Unable to stop prior invocation ${existing.invocationId}; it was not replaced: ${recovered.errors.join(" ")}`, { cleanup: recovered, priorStopped: false });
    }
    existing.cleanup = recovered;
    existing.state = recovered.publicOutstanding?.length ? "degraded" : "stopped";
    existing.updatedAt = new Date().toISOString();
    await writeReceipt(existing);
    return existing.state;
  }

  private async startSelectedNode(node: LifecyclePlan["nodes"][number], context: {
    options: UpOptions;
    identity: InstanceIdentity;
    receipt: LifecycleReceipt;
    resolved: ReturnType<typeof resolveEndpointTemplates>;
    ports: Record<string, number>;
    allocations: readonly PortAllocation[];
    supervisor: ProcessSupervisor;
    compose: ComposeController;
    registry: FilePortRegistry;
    /** The start's checked path in the runtime directory its claim bound. */
    runtimePath: RuntimePath;
    /** Write the start's receipt, its runtime copy at the checked path. */
    save: () => Promise<void>;
  }): Promise<void> {
    const { options, identity, receipt, resolved, ports, allocations, supervisor, compose, registry, runtimePath, save } = context;
    // The node's logs, Compose files and artifacts go to the directory the
    // claim bound, given to its writers as that real directory, with no link
    // out of it on their paths.
    const checkedRuntimeDir = async () => {
      if (node.kind === "service") await runtimePath(path.join("compose", `${node.name}.override.yaml`));
      if (node.kind === "process" || node.task) await runtimePath(path.join("logs", `${node.name}.log`)); // A task of either kind also writes its launcher's log.
      // The directory a process receives as DEVFN_ARTIFACT_DIR exists, owner-only, before it starts.
      if (node.kind === "process" && options.config.processes![node.name].artifacts === "runtime") {
        await mkdir(await runtimePath(path.join("artifacts", node.name)), { recursive: true, mode: 0o700 });
      }
      return await runtimePath(".");
    };
    if (node.task) {
      // A task is never a running owner: it is not in startedNodes, and teardown has nothing of it to stop once it ended.
      const run = async () => await runTask({ config: options.config, root: options.root, stateDir: receipt.stateDir ?? defaultStateDir(), runtimeDir: await checkedRuntimeDir(), attemptRuntimeDir: checkedRuntimeDir, // Its paths are checked once the hand-off to whileTaskRuns lets it run, and again before each attempt.
        instanceId: identity.instanceId, invocationId: receipt.invocationId, node, profile: receipt.profile, environment: resolved.nodes[node.name].environment,
        command: resolved.nodes[node.name].command, script: resolved.nodes[node.name].script, generated: lifecycleGeneratedEnvironment(receipt, resolved.nodes[node.name].generated ?? resolved.generated),
        ...(resolved.resources ? { resources: resolved.resources } : {}), rerunRequested: options.rerunTasks?.includes(node.name) ?? false,
        ...(options.signal ? { signal: options.signal } : {}), registry, supervisor, compose,
        record: async (entry: TaskReceipt) => {
          const tasks = receipt.tasks ??= [];
          const index = tasks.findIndex((item) => item.name === entry.name);
          if (index < 0) tasks.push(entry); else tasks[index] = entry;
          receipt.updatedAt = new Date().toISOString();
          await save();
        } });
      await (options.whileTaskRuns ? options.whileTaskRuns(run) : run());
      return;
    }
    const runtimeDir = await checkedRuntimeDir();
    // Routes may already target this lifecycle's ports. Its owner identities
    // are journaled in the registry, which outlives the worktree, so orphan
    // recovery can tell a running interrupted start from a dead one. Each
    // identity is in the receipt before the journal, so teardown of the
    // receipt reaches every journaled owner; a Compose launch and its
    // launcher are journaled before the launcher runs, and a process command
    // runs only once both hold it.
    if (node.kind === "service") {
      const spec = options.config.services![node.name];
      await compose.start({
        ...(options.signal ? { signal: options.signal } : {}), name: node.name, spec: { ...spec, env: resolved.nodes[node.name].environment, health: resolvedHealth(spec.health, resolved.nodes[node.name].healthCommand, resolved.nodes[node.name].healthUrl) }, root: options.root, runtimeDir, instanceId: identity.instanceId, ports,
        portHosts: Object.fromEntries(allocations.map((item) => [item.service, item.host])),
        portProtocols: Object.fromEntries(allocations.map((item) => [item.service, item.protocol])), environment: resolved.nodes[node.name].environment, readinessEnvironment: resolved.nodes[node.name].readinessEnvironment,
        onLaunch: async ({ name: _name, ...launch }) => await registry.beginLaunch(receipt.invocationId, node.name, launch),
        onStarted: async (managed) => {
          receipt.services.push(managed);
          receipt.startedNodes?.push({ name: node.name, kind: node.kind });
          receipt.updatedAt = new Date().toISOString();
          await save();
          await registry.recordOwners(receipt.invocationId, node.name, managed.containerIds.map((id) => ({ container: { id, name: managed.composeService,
            ...(managed.dockerEnvironment !== undefined ? { dockerEnvironment: managed.dockerEnvironment } : {}) } })));
        },
      });
      return;
    }
    const spec = options.config.processes![node.name];
    const managed = await supervisor.start({
      ...(options.signal ? { signal: options.signal } : {}), name: node.name, spec: { ...spec, env: resolved.nodes[node.name].environment, command: resolved.nodes[node.name].command, script: resolved.nodes[node.name].script, health: resolvedHealth(spec.health, resolved.nodes[node.name].healthCommand, resolved.nodes[node.name].healthUrl) }, root: options.root, runtimeDir, ports,
      environment: lifecycleGeneratedEnvironment(receipt, resolved.generated),
      onStarted: async (started) => {
        receipt.processes.push(started);
        receipt.startedNodes?.push({ name: node.name, kind: node.kind });
        receipt.updatedAt = new Date().toISOString();
        await save();
        await registry.recordOwners(receipt.invocationId, node.name, [{ process: { pid: started.pid, ...(started.birthSignature ? { birthSignature: started.birthSignature } : {}) } }]);
      },
    });
    if (spec.exposure !== "public") {
      const expected = (spec.ports ?? []).map((name) => ({ name, port: ports[name], protocol: options.config.ports?.[name]?.protocol ?? "tcp" }));
      await waitForOwnedLoopbackListeners(node.name, expected, managed.pid, spec.health?.timeoutMs ?? 120_000, options.signal);
    }
  }

  private async cleanup(receipt: LifecycleReceipt, registry: FilePortRegistry, supervisor: ProcessSupervisor, compose: ComposeController, proxy: CaddyProxyController, failed: boolean, preserveRoutes = false, preserveLeases = false, noteUnverified?: NoteUnverifiedProcess): Promise<CleanupResult> {
    const result: CleanupResult = { stoppedProcesses: [], stoppedServices: [], removedProxy: false, releasedPorts: false, errors: [] };
    // Public exposure ends on every binding before any process stops, also
    // for a replacement, which republishes once it is ready. While it cannot
    // end, nothing stops and no port is freed for another process to take;
    // a part still journaled after it ended is reported, not hidden.
    try {
      const { withdrawn, outstanding } = await withdrawLifecycleTunnel(receipt.stateDir ?? defaultStateDir(), receipt.instanceId, this.tunnelOverrides);
      result.withdrawnPublicHostnames = withdrawn;
      if (outstanding.length) result.publicOutstanding = outstanding;
    } catch (error) { result.errors.push(error instanceof Error ? error.message : String(error)); return result; }
    const historical = [
      ...receipt.processes.map((value) => ({ kind: "process" as const, value })),
      ...receipt.services.map((value) => ({ kind: "service" as const, value })),
    ];
    const started = receipt.startedNodes?.length
      ? [...receipt.startedNodes].reverse().flatMap((node) => {
        const found = historical.find((item) => item.kind === node.kind && item.value.name === node.name);
        return found ? [found] : [];
      })
      : historical.sort((a, b) => Date.parse(b.value.startedAt) - Date.parse(a.value.startedAt));
    for (const item of started) {
      try {
        if (item.kind === "process") await stopVerifiedProcess(item.value, supervisor, result, receipt.runtime, noteUnverified);
        else { await compose.stop(item.value); result.stoppedServices.push(item.value.name); }
      } catch (error) {
        result.errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    await stopJournaledOwners(receipt, registry, supervisor, compose, result, noteUnverified);
    // Routes of an owner that may still run keep pointing at it until a
    // later teardown resolves it.
    if (!preserveRoutes && result.errors.length === 0) {
      try { await proxy.removeInstance(receipt.instanceId); result.removedProxy = true; } catch (error) { result.errors.push(error instanceof Error ? error.message : String(error)); }
    }
    if (result.errors.length === 0 && !preserveLeases) {
      try { await registry.release({ invocationId: receipt.invocationId, ...(failed ? { errorCode: receipt.error?.code ?? "DEVFN_START_FAILED" } : {}) }); result.releasedPorts = true; // Each lease as the registry now holds it: released, or still stale; one already collected is gone, so released.
        const current = new Map((await registry.read()).allocations.filter((item) => item.invocationId === receipt.invocationId).map((item) => [item.id, item]));
        receipt.allocations = receipt.allocations.map((item) => current.get(item.id) ?? { ...item, state: "released" }); } catch (error) { result.errors.push(error instanceof Error ? error.message : String(error)); }
    }
    return result;
  }

  public async down(options: { config: DevFnConfig; root: string; stateDir?: string; runtime?: string }): Promise<DownResult> {
    const requestedStateDir = options.stateDir ?? defaultStateDir();
    const identity = await resolveInstanceIdentity(options.config.project.id, options.root, options.runtime);
    return await withInstanceLifecycleLock<DownResult>(options.root, identity.instanceId, async () => {
      const receipt = await readReceipt(options.config, options.root, identity.instanceId, runtimeOf(identity));
      if (!receipt || receipt.state === "stopped") {
        const cleanup = await endAbandonedClaims(requestedStateDir, options.root, identity, receipt, this.tunnelOverrides, true);
        if (cleanup) return { state: "degraded", runtime: runtimeOf(identity), cleanup };
        await releaseEnvironmentOutputs(options.root, identity.instanceId);
        const otherRuntimes = (await listRuntimeReceipts(options.config, options.root))
          .filter((item) => item.instanceId !== identity.instanceId && item.state !== "stopped").map((item) => item.runtime);
        return { state: "stopped", alreadyStopped: true, runtime: runtimeOf(identity), ...(otherRuntimes.length ? { otherRuntimes } : {}) };
      }
      assertReceiptStateDir(receipt, await realpath(requestedStateDir).catch(() => path.resolve(requestedStateDir)));
      await makeStateDirectory(options.config, options.root, identity, requestedStateDir);
      const stateDir = await realpath(requestedStateDir);
      return await withStateDirLifecycleLock(stateDir, identity.instanceId, async () => {
        // Coordinate the destructive decision with sibling route/lease changes,
        // then let long process and Compose stops run under the instance lock.
        const selected = await withRoutingLock(stateDir, async () => {
          const current = await readReceipt(options.config, options.root, identity.instanceId, runtimeOf(identity));
          if (!current || current.state === "stopped" || current.invocationId !== receipt.invocationId) {
            throw new DevFnError("DEVFN_RUNTIME_NOT_READY", `The receipt for ${describeInstance(identity)} changed before teardown. Inspect it with devfn status and retry.`);
          }
          assertReceiptStateDir(current, stateDir);
          const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
          assertReceiptOwner(current, identity, await registry.read());
          await registry.updateInvocation(current.invocationId, { state: "stopping" });
          return current;
        });
        return await this.downLocked(options, stateDir, identity, selected);
      });
    });
  }

  private async downLocked(options: { root: string }, stateDir: string, identity: InstanceIdentity, receipt: LifecycleReceipt): Promise<LifecycleReceipt> {
    const registry = new FilePortRegistry(path.join(stateDir, "registry.json"));
    // Siblings honour a stopping claim only while it is refreshed; an
    // interrupted down expires and the next lifecycle command completes it.
    const heartbeat = setInterval(() => { void registry.updateInvocation(receipt.invocationId, {}).catch(() => undefined); }, 60_000);
    heartbeat.unref();
    const unverified: Array<{ managed: ManagedProcess; errorIndex: number }> = [];
    const supervisor = new ProcessSupervisor();
    let cleanup: CleanupResult;
    try {
      cleanup = await this.cleanup(receipt, registry, supervisor, new ComposeController(), new CaddyProxyController(stateDir), false, false, false,
        (managed, errorIndex) => unverified.push({ managed, errorIndex }));
    }
    finally { clearInterval(heartbeat); }
    // The instance lock is held, so any other planning/starting invocation of
    // this worktree belongs to an interrupted command.
    if (cleanup.errors.length === 0) await registry.recoverInterrupted(identity.instanceId);
    receipt.cleanup = cleanup;
    receipt.state = cleanup.errors.length || cleanup.publicOutstanding?.length ? "degraded" : "stopped";
    receipt.updatedAt = new Date().toISOString();
    // A stopped runtime no longer holds its environment-output files or its runtime directory. Its last write there, the receipt copy, lands while the claim still holds the directory;
    // the claim is released before the stable receipt says stopped, so a failed release, or a down that dies before that write, leaves a live receipt that a retried down releases.
    let released = false;
    if (receipt.state === "stopped") {
      await writeReceipt(receipt, { stable: false });
      try {
        await releaseEnvironmentOutputs(options.root, identity.instanceId);
        released = true;
      } catch (error) {
        cleanup.errors.push(`Environment-output claim of ${describeInstance(identity)} was not released, so its files and runtime directory stay held; run devfn down again: ${error instanceof Error ? error.message : String(error)}`);
        receipt.state = "degraded";
      }
    }
    await writeReceipt(receipt, released ? { runtimeCopy: false } : {}); // Nothing is written in a released runtime directory.
    // Group membership is a snapshot for this invocation only.
    const errors = [...cleanup.errors];
    const orphans = (await Promise.all(unverified.map(async ({ managed, errorIndex }) => {
      const orphan = await supervisor.describeOrphan(managed);
      if (!orphan) return [];
      errors[errorIndex] += ` ${orphanSummary(orphan)}`;
      return [{ name: managed.name, orphan }];
    }))).flat();
    if (orphans.length) receipt.cleanup = { ...cleanup, errors, orphans };
    return receipt;
  }

  public async status(options: { config: DevFnConfig; root: string; runtime?: string; stateDir?: string; probeRoutes?: boolean }): Promise<Record<string, unknown>> {
    const identity = await resolveInstanceIdentity(options.config.project.id, options.root, options.runtime);
    const receipt = await readReceipt(options.config, options.root, identity.instanceId, runtimeOf(identity));
    // Without a live receipt, evidence of an interrupted start is in the state directory the checkout's claim names, or else the requested one.
    const registry = new FilePortRegistry(path.join(liveReceipt(receipt)?.stateDir ?? await heldStateDirectory(options.root, identity.instanceId) ?? options.stateDir ?? receipt?.stateDir ?? defaultStateDir(), "registry.json"));
    const generation = await registry.read();
    const inProgress = commandInProgress(identity.instanceId, generation, receipt);
    const abandoned = !liveReceipt(receipt) && (await unrecordedClaims(identity.instanceId, registry, generation, receipt)).length > 0;
    if (!receipt) {
      const state = inProgress ?? (abandoned ? "degraded" : "stopped");
      return { ok: state === "stopped", state, instanceId: identity.instanceId, runtime: runtimeOf(identity), processes: [], services: [], urls: {} };
    }
    // A start given exact names is judged against the manifest as that start applied it.
    options = { ...options, config: withLocalNames(options.config, receipt.profile, receipt.localNames, false).config };
    const supervisor = new ProcessSupervisor();
    const processes = await Promise.all(receipt.processes.map(async (managed) => {
      const state = await supervisor.status(managed);
      const orphan = state === "unverified" ? await supervisor.describeOrphan(managed) : undefined;
      return { name: managed.name, pid: managed.pid, state, logPath: managed.logPath, ...(orphan ? { orphan } : {}) };
    }));
    const compose = new ComposeController();
    const services = await Promise.all(receipt.services.map(async (managed) => ({ ...managed, state: await compose.status(managed) })));
    const live: LiveReadiness = {};
    const verifiedReadiness = receipt.state === "ready" && readyGeneration(receipt, generation) &&
      await receiptIsReady(options.config, options.root, receipt, processes.map((item) => item.state), services.map((item) => item.state), live, true);
    const activeAllocations = verifiedReadiness ? readyGeneration(receipt, await registry.read()) : undefined;
    const runtimeReady = activeAllocations !== undefined;
    const degraded = !inProgress && (abandoned || receipt.state === "planning" || receipt.state === "starting" || (receipt.state === "ready" && !runtimeReady));
    // A configured route check is observed through the proxy now; a running process can sit behind an unhealthy route.
    const routes = options.probeRoutes !== false && receipt.state === "ready" && receipt.routes.length && !degraded
      ? await reportRouteHealth(options.config, receipt.profile, receipt.instanceId, receipt.routes, await resolveProxySettings(receipt.stateDir ?? defaultStateDir())).catch(() => undefined) : undefined;
    const routeDegraded = routes?.some((route) => route.health === "unhealthy") === true;
    const state = inProgress ?? (degraded || routeDegraded ? "degraded" : receipt.state);
    // The shared Caddy behind this lifecycle's routes: whether it runs, its supervisor and its recent exits and restarts.
    const proxy = receipt.routes.length ? await proxySupervisionStatus(receipt.stateDir ?? defaultStateDir()).catch(() => undefined) : undefined;
    // Public URLs are the ones served now; publicUrlsChanged marks those reassigned since the receipt recorded them.
    const publicUrls = state === "ready" && live.publicUrls ? { publicUrls: live.publicUrls, ...(sameUrls(live.publicUrls, receipt.publicUrls) ? {} : { publicUrlsChanged: true }) } : {};
    const tasks = receipt.tasks?.map(({ name, kind, status, reason, inputRevision, attempts }) => ({ name, kind, status, reason, inputRevision, attempts: attempts.length }));
    // Exact .localhost names and exact registered domains this lifecycle holds, by route (a registered route id also carries its alias index).
    const routeName = (route: ProxyRoute) => { const id = route.id.slice(`${receipt.instanceId}:`.length); return route.registeredDomain ? id.replace(/:\d+$/, "") : id; };
    // An exact registered route recorded before holders were is still recognised by serving the registered domain itself.
    const exactNames = Object.fromEntries(receipt.routes.filter((route) => (route.holder !== undefined || (route.registeredDomain !== undefined && route.hostname === route.registeredDomain)) && (receipt.state === "ready" || receipt.state === "starting" || receipt.state === "degraded"))
      .map((route) => [routeName(route), route.hostname] as const).sort(([a], [b]) => compareNames(a, b)));
    // Names only: this shell's allowlisted values differ from those the running processes started with.
    const environmentChanged = runtimeReady && live.environmentChanged
      ? { environmentChanged: Object.entries(live.environmentChanged).sort(([a], [b]) => compareCodepoint(a, b)).map(([name, variables]) => ({ name, variables })) } : {};
    return { ok: state === "ready" || state === "stopped", state, instanceId: identity.instanceId, runtime: runtimeOf(identity), profile: receipt.profile, processes, services, ...(tasks ? { tasks } : {}), ...(routes ? { routes } : {}), ...(Object.keys(exactNames).length ? { names: exactNames } : {}), ...(proxy ? { proxy } : {}), allocations: activeAllocations ?? receipt.allocations, urls: state === "ready" || (routeDegraded && !degraded) ? receipt.urls : {}, ...publicUrls, ...environmentChanged };
  }

  public async doctor(options: { config: DevFnConfig; root: string; profile?: string; stateDir?: string; runtime?: string }): Promise<{ ok: boolean; diagnostics: Array<{ code: string; severity: "error" | "warning" | "info"; message: string; details?: unknown }> }> {
    const diagnostics: Array<{ code: string; severity: "error" | "warning" | "info"; message: string; details?: unknown }> = [];
    const stateDir = options.stateDir ?? defaultStateDir();
    const plan = createPlan(options.config, options.profile);
    const major = Number(process.versions.node.split(".")[0]);
    if (major < 22) diagnostics.push({ code: "DEVFN_NODE_VERSION", severity: "error", message: `Node 22 or newer is required; found ${process.version}.` });
    else diagnostics.push({ code: "DEVFN_NODE_VERSION", severity: "info", message: `Node runtime ${process.version}.` });
    const equivalentRuntimeChecks = new Set<string>();
    for (const requirement of options.config.prerequisites ?? []) {
      if (requirement.profiles && !requirement.profiles.includes(plan.profile)) continue;
      try {
        const executable = requirement.command === "pnpm" ? "corepack" : requirement.command;
        const args = requirement.command === "pnpm" ? ["pnpm", "--version"] : ["--version"];
        const output = await execFileAsync(executable, args, { cwd: options.root, timeout: 5000, env: { ...process.env, ...(requirement.command === "pnpm" ? { COREPACK_ENABLE_NETWORK: "0" } : {}) } });
        const actual = (output.stdout.trim() || output.stderr.trim()).replace(/^v/, "");
        let expected = requirement.version;
        if (expected === "project-pinned") {
          try {
            const packageJson = JSON.parse(await readFile(path.join(options.root, "package.json"), "utf8")) as { packageManager?: string };
            expected = packageJson.packageManager?.startsWith(`${requirement.command}@`) ? packageJson.packageManager.slice(requirement.command.length + 1) : undefined;
          } catch { expected = undefined; }
        }
        if (expected && actual !== expected) diagnostics.push({ code: "DEVFN_PREREQUISITE_VERSION", severity: "error", message: `${requirement.command} ${expected} is required; found ${actual}.` });
        else {
          if (requirement.command === "npm" || requirement.command === "pnpm") equivalentRuntimeChecks.add(requirement.command);
          diagnostics.push({ code: "DEVFN_PREREQUISITE_OK", severity: "info", message: `${requirement.command} is available.`, details: { version: actual, ...(expected ? { expected } : {}) } });
        }
      }
      catch { diagnostics.push({ code: "DEVFN_PREREQUISITE_MISSING", severity: requirement.optional ? "warning" : "error", message: `${requirement.command} is unavailable.` }); }
    }
    for (const tool of implicitAdapterTools(options.config, plan)) {
      if (equivalentRuntimeChecks.has(tool.adapter)) continue;
      try { await execFileAsync(tool.file, tool.args, { cwd: options.root, timeout: 5000, env: { ...process.env, ...(tool.adapter === "pnpm" ? { COREPACK_ENABLE_NETWORK: "0" } : {}) } }); diagnostics.push({ code: "DEVFN_ADAPTER_AVAILABLE", severity: "info", message: `${tool.adapter} adapter runtime is available.` }); }
      catch { diagnostics.push({ code: "DEVFN_ADAPTER_UNAVAILABLE", severity: "error", message: `${tool.adapter} adapter runtime is unavailable without installation.` }); }
    }
    if (plan.nodes.some((node) => node.kind === "service") && !await new ComposeController().available()) diagnostics.push({ code: "DEVFN_DOCKER_UNAVAILABLE", severity: "error", message: "Docker Compose 2.24.4 or newer is required by this profile." });
    if (plan.proxy && !await new CaddyProxyController(stateDir).available()) diagnostics.push({ code: "DEVFN_CADDY_UNAVAILABLE", severity: "error", message: "Caddy is required by this profile but unavailable." });
    if (plan.proxy) diagnostics.push(...await proxyPreflight(stateDir, { forwardTarget: Object.values(options.config.hostnames ?? {}).some((spec) => spec.domain !== undefined || (spec.tls ?? "off") !== "off") }));
    const identity = await resolveInstanceIdentity(options.config.project.id, options.root, options.runtime);
    // What up refuses for this runtime before any mutation, doctor reports.
    try {
      assertRuntimeIsolation(options.config, plan, identity);
      await assertEnvironmentOutputsAvailable(options.config, options.root, identity, stateDir);
    } catch (error) {
      // A path escape or file-system error is reported with the other diagnostics, never instead of them.
      const failure = error as { code?: unknown; message?: unknown; details?: unknown };
      diagnostics.push({ code: typeof failure.code === "string" && failure.code.startsWith("DEVFN_") ? failure.code : "DEVFN_RUNTIME_INVALID", severity: "error",
        message: error instanceof Error ? error.message : String(error), ...(failure.details === undefined ? {} : { details: failure.details }) });
    }
    if (plan.proxy) {
      // A running start given exact names is diagnosed with the names it serves.
      const running = await readReceipt(options.config, options.root, identity.instanceId, runtimeOf(identity)).catch(() => null);
      const routed = running && running.state !== "stopped" && running.profile === plan.profile ? withLocalNames(options.config, plan.profile, running.localNames, false).config : options.config;
      diagnostics.push(...await routeDiagnostics(routed, options.root, plan, identity, stateDir));
    }
    const registry = await new FilePortRegistry(path.join(stateDir, "registry.json")).reconcile();
    const scan = await scanListenerState(plan.nodes.some((node) => node.kind === "service"));
    const listeners = scan.listeners;
    const unavailableWarnings = new Set<string>();
    const localProcessPorts = new Map<string, "tcp" | "udp">();
    const requiredLocalProtocols = new Set<"tcp" | "udp">();
    for (const node of plan.nodes.filter((candidate) => candidate.kind === "process" && !candidate.task)) {
      const processSpec = options.config.processes?.[node.name];
      if (!processSpec || processSpec.exposure === "public") continue;
      if (!(processSpec.ports?.length)) {
        requiredLocalProtocols.add("tcp");
        requiredLocalProtocols.add("udp");
      }
      for (const name of processSpec.ports ?? []) {
        const protocol = options.config.ports?.[name]?.protocol ?? "tcp";
        localProcessPorts.set(name, protocol);
        requiredLocalProtocols.add(protocol);
      }
    }
    for (const protocol of requiredLocalProtocols) {
      if (scan.inspection[protocol]) continue;
      const hasRecordedOwner = hasRecordedProcessOwner(registry.allocations, options.config.project.id, identity.instanceId, localProcessPorts, protocol);
      diagnostics.push({
        code: "DEVFN_LISTENER_INSPECTION_UNAVAILABLE",
        severity: hasRecordedOwner ? "warning" : "error",
        message: hasRecordedOwner
          ? `${protocol.toUpperCase()} listener ownership could not be inspected; recorded active owners were retained.`
          : `${protocol.toUpperCase()} listener ownership inspection is required before starting local processes. Install lsof on macOS/Linux or ensure netstat is available on Windows.`,
      });
      unavailableWarnings.add(`${protocol}:os`);
    }
    const exact = plan.portNames.flatMap((name) => options.config.ports?.[name]?.exact && options.config.ports[name].preferred ? [{ name, port: options.config.ports[name].preferred!, protocol: options.config.ports[name].protocol ?? "tcp" as const }] : []);
    for (const item of exact) {
      const allocation = registry.allocations.find((candidate) => candidate.instanceId === identity.instanceId && candidate.service === item.name && candidate.port === item.port && candidate.protocol === item.protocol && candidate.state === "active");
      const matches = listeners.filter((candidate) => candidate.port === item.port && candidate.protocol === item.protocol);
      const relevantListeners = selectOwnershipListeners(allocation, matches);
      const ownership = await Promise.all(relevantListeners.map(async (listener) => {
        if (allocation?.process !== undefined && listener.pid !== undefined) return await isProcessTreeMember(listener.pid, allocation.process.pid);
        return allocation?.container !== undefined && listener.containerId !== undefined && (allocation.container.id.startsWith(listener.containerId) || listener.containerId.startsWith(allocation.container.id));
      }));
      const owned = ownership.length > 0 && ownership.every(Boolean);
      if (owned) continue;
      if (relevantListeners.length === 0 && allocation?.process && !scan.inspection[item.protocol]) {
        const warningKey = `${item.protocol}:os`;
        if (!unavailableWarnings.has(warningKey)) {
          diagnostics.push({ code: "DEVFN_LISTENER_INSPECTION_UNAVAILABLE", severity: "warning", message: `${item.protocol.toUpperCase()} listener ownership could not be inspected; recorded active owners were retained.` });
          unavailableWarnings.add(warningKey);
        }
        continue;
      }
      if (allocation?.container && !scan.inspection.docker) {
        if (!unavailableWarnings.has("docker")) {
          diagnostics.push({ code: "DEVFN_LISTENER_INSPECTION_UNAVAILABLE", severity: "error", message: "Docker listener ownership could not be verified for an active container." });
          unavailableWarnings.add("docker");
        }
        continue;
      }
      if (relevantListeners.length || !await isPortAvailable(item.port, item.protocol)) diagnostics.push({ code: "DEVFN_EXACT_PORT_OCCUPIED", severity: "error", message: `Exact ${item.protocol.toUpperCase()} port ${item.port} for ${item.name} is occupied.`, ...(relevantListeners[0] ? { details: relevantListeners[0] } : {}) });
    }
    const stale = registry.allocations.filter((allocation) => allocation.state === "stale");
    if (stale.length) diagnostics.push({ code: "DEVFN_STALE_LEASES", severity: "warning", message: `${stale.length} stale lease(s) need garbage collection.` });
    return { ok: diagnostics.every((item) => item.severity !== "error"), diagnostics };
  }

  public async logs(options: { config: DevFnConfig; root: string; name?: string; tail?: number; runtime?: string }): Promise<Record<string, string>> {
    const identity = await resolveInstanceIdentity(options.config.project.id, options.root, options.runtime);
    const receipt = await readReceipt(options.config, options.root, identity.instanceId, runtimeOf(identity));
    if (!receipt) throw new DevFnError("DEVFN_NOT_RUNNING", `No runtime receipt exists for ${isNamedRuntime(identity.runtime) ? `runtime ${identity.runtime} of ` : ""}this worktree.`);
    const source = options.name;
    const available = [...new Set([...receipt.processes, ...receipt.services, ...receipt.tasks ?? []].map((item) => item.name))].sort(compareCodepoint);
    if (source !== undefined && !available.includes(source)) {
      throw new DevFnError("DEVFN_LOG_SOURCE_NOT_FOUND", `No log source matches ${JSON.stringify(source)} in runtime ${runtimeOf(identity)}. ${available.length ? `Available sources: ${available.join(", ")}.` : "No log sources are recorded."}`,
        { runtime: runtimeOf(identity), availableNames: available });
    }
    const output: Record<string, string> = Object.create(null);
    if (source !== undefined) output[source] = "";
    const redact = (value: string, keys: readonly string[] = []) => keys.reduce((result, key) => process.env[key] ? result.split(process.env[key]!).join("[REDACTED]") : result, value);
    for (const managed of receipt.processes.filter((item) => !options.name || item.name === options.name)) {
      const lines = (await readFile(managed.logPath, "utf8").catch(() => "")).split("\n");
      const tail = options.tail ?? 200;
      output[managed.name] = redact(tail === 0 ? "" : lines.slice(-tail).join("\n"), options.config.processes?.[managed.name]?.secretEnv);
    }
    for (const task of receipt.tasks?.filter((item) => item.logPath && (!options.name || item.name === options.name)) ?? []) {
      const lines = (await readFile(task.logPath!, "utf8").catch(() => "")).split("\n");
      const tail = options.tail ?? 200;
      const spec = task.kind === "process" ? options.config.processes?.[task.name] : options.config.services?.[task.name];
      output[task.name] = redact(tail === 0 ? "" : lines.slice(-tail).join("\n"), spec?.secretEnv);
    }
    const compose = new ComposeController();
    for (const service of receipt.services.filter((item) => !options.name || item.name === options.name)) {
      const currentSpec = options.config.services?.[service.name];
      const effective = { ...service, logsDisabled: Boolean(service.logsDisabled || currentSpec?.secretEnv?.length) };
      output[service.name] = redact(await compose.logs(effective, options.tail), currentSpec?.secretEnv);
    }
    return output;
  }
}
