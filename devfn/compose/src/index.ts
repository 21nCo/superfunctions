import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { assertEnvironmentKeyCasing, isCredentialKey, resolveContainedPath, type ComposeServiceSpec } from "@devfn/config";
import { runGatedCommand, stopGatedLauncher, waitForReadiness, type GatedCommandRunner } from "@devfn/processes";
import { createScopedPathInterpolator, readComposeEnvDefinitions, selectedInterpolationReferences, simpleInterpolation } from "./path-interpolation.js";
import { assertComposeSourceGraphBounded, composeInterpolationEnvFiles, normalizeComposeRawService, pathInterpolationNames, reconcileComposeUniqueResources, type ComposeSourceInventory } from "./source-files.js";

export { ContainerInspector, InspectionError, type ContainerBinding, type ContainerInspection, type ContainerInspectionAdapter, type ContainerInspectionHandle, type ContainerInspectionTarget,
  type ContainerState, type ContainerStatistics, type InspectionCommandRunner, type InspectionErrorCode, type LocalEngineSelection, type PublishedPort, type ResolvedEngine,
  type UnverifiedContainer, type VerifiedContainer } from "./inspect.js";

const execFileAsync = promisify(execFile);
const MINIMUM_COMPOSE_VERSION = [2, 24, 4] as const;
const COMPOSE_SOURCE_BUDGET_MS = 20_000;
// Scans of an interrupted launch's containers before new ones count as a
// launch that never settles.
const LAUNCH_SCAN_PASSES = 5;
// Docker states in which a container runs nothing; any other or unknown state
// may be running.
const STOPPED_CONTAINER_STATES = new Set(["created", "exited", "dead"]);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const INHERITED_COMPOSE_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "XDG_RUNTIME_DIR", "SystemRoot", "ComSpec", "PATHEXT"] as const;

function remainingComposeTime(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose source validation exceeded the aggregate time budget.");
  return remaining;
}

export interface ManagedComposeService {
  name: string;
  composeService: string;
  projectName: string;
  files: string[];
  containerIds: string[];
  preExisting: boolean;
  wasRunning: boolean;
  startedContainerIds?: string[];
  createdContainerIds?: string[];
  startedAt: string;
  logsDisabled?: boolean;
  dockerEnvironment?: Record<string, string>;
  composeCwd?: string;
}

function lifecycleOwnership(output: string, count: number, instanceId: string, lifecycleName: string): Array<"current" | "other" | "unmanaged"> | null {
  const rows = output.split("\n").filter(Boolean).map((line) => line.split("\t"));
  if (rows.length !== count) return null;
  return rows.map(([managed, instance, lifecycle]) => managed === "true" ? (instance === instanceId && lifecycle === lifecycleName ? "current" : "other") : "unmanaged");
}

export interface ComposeStartInput {
  name: string;
  spec: ComposeServiceSpec;
  root: string;
  runtimeDir: string;
  instanceId: string;
  ports: Record<string, number>;
  portHosts?: Record<string, string>;
  portProtocols?: Record<string, "tcp" | "udp">;
  environment?: Record<string, string>;
  /** Host-side environment used only by command readiness probes. */
  readinessEnvironment?: Record<string, string>;
  /** Aborting ends the readiness wait at once; the service is stopped as for any failed start. */
  signal?: AbortSignal;
  /**
   * Called before Compose creates or starts anything, with what it may create
   * or start, then again with the launcher identity before the launcher may run.
   */
  onLaunch?: (launch: ComposeLaunch) => Promise<void>;
  onStarted?: (service: ManagedComposeService) => Promise<void>;
}

/** What one Compose launch may create or start, known before it runs. */
export interface ComposeLaunch {
  name: string;
  projectName: string;
  composeService: string;
  preExisting: boolean;
  existingContainerIds: string[];
  runningContainerIds: string[];
  dockerEnvironment?: Record<string, string>;
  /** A task attempt's one-off container label (devfn.task-attempt); only containers carrying it are the launch's. */
  taskAttempt?: string;
  /** The gated docker compose up launcher; absent until recorded, and it runs only once recorded. */
  launcher?: { pid: number; birthSignature?: string };
}

export class ComposeError extends Error {
  public constructor(public readonly code: "DEVFN_COMPOSE_UNAVAILABLE" | "DEVFN_COMPOSE_START_FAILED" | "DEVFN_COMPOSE_STOP_FAILED", message: string, public readonly details?: Record<string, unknown>) {
    super(message); this.name = "ComposeError";
  }
}

/** The effective Docker Compose namespace shared by startup and endpoint resolution. */
export function composeProjectName(prefix: string, instanceId: string): string {
  const ownerDigest = createHash("sha256").update(instanceId).digest("hex").slice(0, 20);
  // The readable prefix is lossy (punctuation and length are normalized).
  // Hash the exact accepted prefix: punctuation, length and case are all
  // significant to the declared project even though Docker renders them alike.
  const prefixDigest = createHash("sha256").update(prefix).digest("hex").slice(0, 12);
  const suffix = `p-${prefixDigest}-o-${ownerDigest}`;
  const budget = 48 - suffix.length - 1;
  let safePrefix = "";
  for (const character of prefix.toLowerCase()) {
    if (safePrefix.length >= budget) break;
    const safe = /[a-z0-9_-]/.test(character) ? character : "-";
    if (safe === "-" && safePrefix.endsWith("-")) continue;
    if (!safePrefix && (safe === "-" || safe === "_")) continue;
    safePrefix += safe;
  }
  let end = safePrefix.length;
  while (end > 0 && (safePrefix[end - 1] === "-" || safePrefix[end - 1] === "_")) end -= 1;
  safePrefix = safePrefix.slice(0, end) || "d";
  return `${safePrefix}-${suffix}`;
}

export function createComposeEnvironment(spec: ComposeServiceSpec, generated: Record<string, string> = {}, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const base = INHERITED_COMPOSE_ENV_KEYS;
  assertEnvironmentKeyCasing(base, spec.envAllowlist ?? [], Object.keys(spec.env ?? {}), Object.keys(generated));
  const environment: NodeJS.ProcessEnv = {};
  for (const key of [...base, ...(spec.envAllowlist ?? [])]) if (source[key] !== undefined) environment[key] = source[key];
  const result = { ...environment, ...spec.env, ...generated };
  // Compose accepts HOME as an interpolation input, while Docker uses it to
  // locate its CLI plugin and auth config. Preserve the original Docker config
  // location when a declared profile supplies a different HOME.
  if (result.HOME !== source.HOME && result.DOCKER_CONFIG === undefined && source.HOME) result.DOCKER_CONFIG = path.join(source.HOME, ".docker");
  return result;
}

function implicitInterpolationKeys(spec: ComposeServiceSpec): Set<string> {
  const explicit = new Set([...(spec.envAllowlist ?? []), ...Object.keys(spec.env ?? {})]);
  return new Set(INHERITED_COMPOSE_ENV_KEYS.filter((key) => !explicit.has(key)));
}

function interpolationNameEnd(value: string, start: number): number {
  let end = start + 1;
  while (end < value.length && /\w/.test(value[end])) end += 1;
  return end;
}

function* interpolationTokens(value: string): Generator<{ start: number; end: number; name: string }> {
  let nextClose = -1;
  let noMoreCloses = false;
  let index = 0;
  while (index + 1 < value.length) {
    if (value[index] !== "$") { index += 1; continue; }
    if (value[index + 1] === "$") { index += 2; continue; }
    const braced = value[index + 1] === "{";
    const start = index + (braced ? 2 : 1);
    if (!/[A-Za-z_]/.test(value[start] ?? "")) { index += 1; continue; }
    const nameEnd = interpolationNameEnd(value, start);
    if (braced && nextClose < nameEnd && !noMoreCloses) {
      nextClose = value.indexOf("}", nameEnd);
      noMoreCloses = nextClose < 0;
    }
    yield { start: index, end: braced && nextClose >= nameEnd ? nextClose + 1 : nameEnd, name: value.slice(start, nameEnd) };
    index = nameEnd;
  }
}

/** Check only the selected effective model, after Compose has applied overlays. */
function assertSelectedInterpolation(value: unknown, forbidden: ReadonlySet<string>, referenced: Set<string>,
  values: NodeJS.ProcessEnv, unknownValues?: ReadonlySet<string>): void {
  if (typeof value === "string") {
    for (const name of selectedInterpolationReferences(value, values, { unknownValues })) {
      if (forbidden.has(name)) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Selected Compose input interpolates an inherited host value without an explicit allowlist.");
      referenced.add(name);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) assertSelectedInterpolation(item, forbidden, referenced, values, unknownValues);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) assertSelectedInterpolation(item, forbidden, referenced, values, unknownValues);
  }
}

/** Build host-side readiness environment without publishing inherited secrets in endpoint plans. */
export function createComposeReadinessEnvironment(spec: ComposeServiceSpec, resolved: Record<string, string>): NodeJS.ProcessEnv {
  const source = spec.health?.type === "command" ? process.env : resolved;
  return createComposeEnvironment({ ...spec, env: resolved }, resolved, source);
}

function compareCanonicalKeys(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function canonicalComposeValue(value: unknown, secretNames: ReadonlySet<string>, key?: string): unknown {
  if (key === "environment" && value && typeof value === "object" && !Array.isArray(value)) {
    return canonicalDeclaredEnvironment(value as Record<string, unknown>, secretNames);
  }
  if (Array.isArray(value)) return value.map((item) => canonicalComposeValue(item, secretNames));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => compareCanonicalKeys(left, right))
      .map(([name, item]) => [name, canonicalComposeValue(item, secretNames, name)]));
  }
  return value;
}

function canonicalDeclaredEnvironment(values: Record<string, unknown>, secretNames: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).sort(([left], [right]) => compareCanonicalKeys(left, right))
    .map(([key, value]) => [key, isCredentialKey(key) || secretNames.has(key)
      ? "<secret-channel>" : canonicalComposeValue(value, secretNames)]));
}

function booleanResourceValues(resources: Record<string, unknown>): unknown[] {
  const values: unknown[] = [];
  for (const kind of ["volumes", "networks", "configs", "secrets"] as const) {
    const entries = resources[kind];
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    for (const resource of Object.values(entries)) {
      if (!resource || typeof resource !== "object" || Array.isArray(resource)) continue;
      const definition = resource as Record<string, unknown>;
      for (const field of ["external", "internal", "attachable", "enable_ipv4", "enable_ipv6"]) values.push(definition[field]);
    }
  }
  return values;
}

function booleanComposeInterpolations(service: Record<string, unknown>, resources: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  const selected = ["attach", "init", "privileged", "read_only", "stdin_open", "tty"].map((name) => service[name]);
  for (const [parent, keys] of [["healthcheck", ["disable"]], ["build", ["no_cache", "pull", "privileged"]]] as const) {
    const value = service[parent];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const key of keys) selected.push((value as Record<string, unknown>)[key]);
    }
  }
  selected.push(...booleanResourceValues(resources));
  for (const value of selected) if (typeof value === "string") {
    for (const token of interpolationTokens(value)) names.add(token.name);
  }
  return names;
}

function durationComposeInterpolations(service: Record<string, unknown>): Map<string, string> {
  const names = new Map<string, string>();
  const durations = new Set(["stop_grace_period", "interval", "timeout", "start_period", "start_interval", "delay"]);
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      if (durations.has(key) && typeof item === "string") {
        for (const token of interpolationTokens(item)) {
          // A unit supplied by the source must not be repeated by the mask.
          names.set(token.name, item.slice(token.end).trim() ? "1" : "1s");
        }
      } else if (item && typeof item === "object") visit(item);
    }
  };
  visit(service);
  return names;
}

function referencedResourceNames(kind: "volumes" | "networks" | "configs" | "secrets", references: unknown): string[] {
  if (kind === "networks" && references && typeof references === "object" && !Array.isArray(references)) {
    return Object.keys(references);
  }
  if (!Array.isArray(references)) return [];
  const names: string[] = [];
  for (const entry of references) {
    if (typeof entry === "string") names.push(kind === "volumes" ? entry.split(":", 1)[0] : entry);
    else if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).source === "string") {
      names.push((entry as Record<string, string>).source);
    }
  }
  return names;
}

type ComposeResourceKind = "volumes" | "networks" | "configs" | "secrets";
const COMPOSE_RESOURCE_KINDS: readonly ComposeResourceKind[] = ["volumes", "networks", "configs", "secrets"];

function declaredComposeResources(configuration: Record<string, unknown>,
  names: (kind: ComposeResourceKind) => readonly string[]): Record<string, unknown> {
  const selected: Record<string, unknown> = {};
  for (const kind of COMPOSE_RESOURCE_KINDS) {
    const declared = configuration[kind];
    if (!declared || typeof declared !== "object" || Array.isArray(declared)) continue;
    const resources = Object.fromEntries(names(kind).filter((name) => Object.hasOwn(declared, name))
      .map((name) => [name, (declared as Record<string, unknown>)[name]]));
    if (Object.keys(resources).length) selected[kind] = resources;
  }
  return selected;
}

function selectedComposeResources(
  configuration: Record<string, unknown>,
  service: Record<string, unknown>,
): Record<string, unknown> {
  return declaredComposeResources(configuration, (kind) => referencedResourceNames(kind, service[kind]));
}

async function boundedConfigFileBytes(file: string, remaining: number): Promise<Buffer> {
  const size = (await stat(file)).size;
  if (size > remaining) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Selected Compose config files exceed the byte limit.");
  const bytes = await readFile(file);
  if (bytes.length > remaining) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Selected Compose config files exceed the byte limit.");
  return bytes;
}

interface ReferenceTrace { direct: ReadonlySet<string>; captured: readonly ReferenceTrace[] }
interface ConfigEnvProvenance { value?: string; safeValue?: string; secretDerived: boolean; references: ReferenceTrace }
type ConfigScope = Array<[string, string]>;
const MAX_CONFIG_EXPANSION_BYTES = 10 * 1024 * 1024;
const MAX_SELECTED_REFERENCES = 4096;

function configDeclarationIndex(scopes: readonly ConfigScope[]): Array<Map<string, number[]>> {
  return scopes.map((scope) => {
    const index = new Map<string, number[]>();
    for (const [position, [name]] of scope.entries()) {
      const positions = index.get(name) ?? [];
      positions.push(position);
      index.set(name, positions);
    }
    return index;
  });
}

function lastBefore(positions: readonly number[], limit: number): number | undefined {
  let left = 0;
  let right = positions.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (positions[middle] < limit) left = middle + 1;
    else right = middle;
  }
  return left === 0 ? undefined : positions[left - 1];
}

function selectedConfigDeclaration(scopes: readonly ConfigScope[], index: readonly Map<string, number[]>[], name: string,
  scopeLimit: number, declarationLimit: number): { scope: number; index: number; expression: string } | undefined {
  for (let scope = 0; scope <= scopeLimit; scope += 1) {
    const declarations = scopes[scope];
    const limit = scope === scopeLimit ? declarationLimit : declarations.length;
    const position = lastBefore(index[scope].get(name) ?? [], limit);
    if (position !== undefined) return { scope, index: position, expression: declarations[position][1] };
  }
  return undefined;
}

async function configScopeDeclarations(scopes: ComposeSourceInventory["interpolationScopes"]): Promise<ConfigScope[]> {
  return await Promise.all(scopes.map(async (scope) => {
    const declarations: ConfigScope = [];
    for (const file of await composeInterpolationEnvFiles([scope])) {
      declarations.push(...(await readComposeEnvDefinitions(file)).declarations);
    }
    return declarations;
  }));
}

interface ConfigExpression { value: string; dotenvQuotes?: boolean }

interface ConfigSelection {
  scopes: readonly ConfigScope[];
  index: readonly Map<string, number[]>[];
  environment: NodeJS.ProcessEnv;
  deadline: number;
  selected: Set<string>;
  visited: Set<string>;
  preview: Map<string, string | undefined>;
  resolving: Set<string>;
  remainingWork: number;
  previewWork: number;
}

function assertConfigSelectionBudget(selection: ConfigSelection, depth: number): void {
  if (depth > 512) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the dependency depth limit.");
  if (Date.now() > selection.deadline) {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose source validation exceeded the aggregate time budget.");
  }
}

function configExpressionReferences(selection: ConfigSelection, expression: ConfigExpression,
  scopeLimit: number, declarationLimit: number, depth: number,
  supplied?: NodeJS.ProcessEnv): { names: Set<string>; values: NodeJS.ProcessEnv } {
  const values: NodeJS.ProcessEnv = supplied ?? { ...selection.environment };
  const names = selectedInterpolationReferences(expression.value, values, {
    dotenvQuotes: expression.dotenvQuotes, includeConditions: true,
    lookup: (name) => previewConfigValue(selection, name, scopeLimit, declarationLimit, depth + 1),
  });
  return { names, values };
}

function capturedReferences(direct: ReadonlySet<string>,
  lookup: (name: string) => ReferenceTrace | undefined): ReferenceTrace {
  const captured: ReferenceTrace[] = [];
  for (const dependency of direct) {
    const earlier = lookup(dependency);
    if (earlier) captured.push(earlier);
  }
  return { direct, captured };
}

function collectedReferences(roots: Iterable<ReferenceTrace>, seen = new Set<ReferenceTrace>()): Set<string> {
  const names = new Set<string>();
  const pending: ReferenceTrace[] = [];
  const queued = new Set<ReferenceTrace>();
  const enqueue = (trace: ReferenceTrace): void => {
    if (seen.has(trace) || queued.has(trace)) return;
    queued.add(trace);
    if (queued.size > MAX_SELECTED_REFERENCES) {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the reference count limit.");
    }
    pending.push(trace);
  };
  for (const root of roots) enqueue(root);
  while (pending.length) {
    const trace = pending.pop()!;
    queued.delete(trace);
    if (seen.has(trace)) continue;
    seen.add(trace);
    if (seen.size > MAX_SELECTED_REFERENCES) {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the reference count limit.");
    }
    for (const name of trace.direct) {
      names.add(name);
      if (names.size > MAX_SELECTED_REFERENCES) {
        throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the reference count limit.");
      }
    }
    for (const child of trace.captured) enqueue(child);
  }
  return names;
}

function previewConfigValue(selection: ConfigSelection, name: string, scopeLimit: number,
  declarationLimit: number, depth: number): string | undefined {
  assertConfigSelectionBudget(selection, depth);
  if (Object.hasOwn(selection.environment, name)) return selection.environment[name];
  const declaration = selectedConfigDeclaration(selection.scopes, selection.index, name, scopeLimit, declarationLimit);
  if (!declaration) return undefined;
  const identity = `${declaration.scope}:${declaration.index}`;
  if (selection.preview.has(identity)) return selection.preview.get(identity);
  if (selection.resolving.has(identity)) return undefined;
  if (selection.preview.size + selection.resolving.size > 4096) {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the reference count limit.");
  }
  selection.resolving.add(identity);
  const { values } = configExpressionReferences(selection, { value: declaration.expression, dotenvQuotes: true },
    declaration.scope, declaration.index, depth);
  const value = simpleInterpolation(declaration.expression, values, 0, MAX_CONFIG_EXPANSION_BYTES, true);
  selection.resolving.delete(identity);
  selection.previewWork -= value === undefined ? 0 : Buffer.byteLength(value);
  if (selection.previewWork < 0) {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the aggregate work limit.");
  }
  selection.preview.set(identity, value);
  return value;
}

function visitConfigReference(selection: ConfigSelection, name: string, scopeLimit: number,
  declarationLimit: number, depth: number): void {
  assertConfigSelectionBudget(selection, depth);
  const supplied = Object.hasOwn(selection.environment, name);
  const declaration = supplied ? undefined : selectedConfigDeclaration(selection.scopes, selection.index, name, scopeLimit, declarationLimit);
  const identity = declaration ? `${declaration.scope}:${declaration.index}` : undefined;
  const visitKey = supplied ? `host:${name}` : identity ?? `missing:${name}`;
  if (selection.visited.has(visitKey)) return;
  selection.visited.add(visitKey);
  if (selection.visited.size > 4096) {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the reference count limit.");
  }
  if (supplied || !declaration || !identity) return;
  selection.selected.add(identity);
  selection.remainingWork -= Buffer.byteLength(name) + Buffer.byteLength(declaration.expression) + 1;
  if (selection.remainingWork < 0) {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the aggregate work limit.");
  }
  const { names } = configExpressionReferences(selection, { value: declaration.expression, dotenvQuotes: true },
    declaration.scope, declaration.index, depth);
  for (const dependency of names) visitConfigReference(selection, dependency, declaration.scope, declaration.index, depth + 1);
}

function selectEnvFileConfigDeclarations(selection: ConfigSelection,
  declarations: readonly (readonly [string, string])[], overridden: ReadonlySet<string>,
  scope: number, limit: number): void {
  const prior = new Map<string, { value: string | undefined; references: ReferenceTrace }>();
  const effectiveValues: NodeJS.ProcessEnv = { ...selection.environment };
  const projectDefines = (name: string): boolean =>
    selectedConfigDeclaration(selection.scopes, selection.index, name, scope, limit) !== undefined;
  for (const [name, expression] of declarations) {
    assertConfigSelectionBudget(selection, 0);
    const { names, values } = configExpressionReferences(selection, { value: expression, dotenvQuotes: true },
      scope, limit, 0, effectiveValues);
    const references = capturedReferences(names, (dependency) =>
      Object.hasOwn(selection.environment, dependency) || projectDefines(dependency)
        ? undefined : prior.get(dependency)?.references);
    const value = simpleInterpolation(expression, values, 0, MAX_CONFIG_EXPANSION_BYTES, true);
    selection.previewWork -= value === undefined ? 0 : Buffer.byteLength(value);
    if (selection.previewWork < 0) {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the aggregate work limit.");
    }
    prior.set(name, { value, references });
    if (prior.size > MAX_SELECTED_REFERENCES) {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the reference count limit.");
    }
    if (!Object.hasOwn(selection.environment, name) && !projectDefines(name)) effectiveValues[name] = value ?? "";
  }
  const active = collectedReferences([...prior].filter(([name]) => !overridden.has(name)).map(([, entry]) => entry.references));
  for (const reference of active) visitConfigReference(selection, reference, scope, limit, 0);
}

function selectedConfigDeclarations(scopes: readonly ConfigScope[], expressions: readonly ConfigExpression[],
  environment: NodeJS.ProcessEnv, deadline: number,
  envFileDeclarations: readonly (readonly [string, string])[] = [], overridden = new Set<string>()): Set<string> {
  const selection: ConfigSelection = { scopes, index: configDeclarationIndex(scopes), environment, deadline,
    selected: new Set(), visited: new Set(), preview: new Map(), resolving: new Set(),
    remainingWork: MAX_CONFIG_EXPANSION_BYTES, previewWork: MAX_CONFIG_EXPANSION_BYTES };
  const scope = scopes.length - 1;
  const limit = scopes.at(-1)?.length ?? 0;
  for (const expression of expressions) {
    const { names } = configExpressionReferences(selection, expression, scope, limit, 0);
    for (const name of names) visitConfigReference(selection, name, scope, limit, 0);
  }
  selectEnvFileConfigDeclarations(selection, envFileDeclarations, overridden, scope, limit);
  return selection.selected;
}

function interpolationExpressions(value: unknown, expressions: ConfigExpression[]): void {
  if (typeof value === "string") expressions.push({ value });
  else if (Array.isArray(value)) for (const item of value) interpolationExpressions(item, expressions);
  else if (value && typeof value === "object") for (const item of Object.values(value)) interpolationExpressions(item, expressions);
}

interface ConfigDeclarationContext {
  knownValues: NodeJS.ProcessEnv;
  safeKnownValues: NodeJS.ProcessEnv;
  local: Map<string, ConfigEnvProvenance>;
  prior: Map<string, ConfigEnvProvenance>;
  secretNames: ReadonlySet<string>;
  budget: { remaining: number };
  unknownValues: Set<string>;
}

function credentialSafeValue(name: string, value: string | undefined, secretNames: ReadonlySet<string>): string | undefined {
  if (!secretNames.has(name) && !isCredentialKey(name)) return value;
  if (value === undefined || value === "") return value;
  return "1";
}

function appendConfigDeclaration(name: string, expression: string, context: ConfigDeclarationContext): void {
  const { knownValues, safeKnownValues, local, prior, secretNames, budget, unknownValues } = context;
  const dependencies = selectedInterpolationReferences(expression, knownValues, { dotenvQuotes: true, unknownValues });
  const captured = capturedReferences(dependencies, (dependency) =>
    (local.get(dependency) ?? prior.get(dependency))?.references);
  const secretDerived = secretNames.has(name) || isCredentialKey(name) || [...dependencies].some((key) =>
    secretNames.has(key) || isCredentialKey(key) || local.get(key)?.secretDerived || prior.get(key)?.secretDerived);
  const unresolvedDependency = [...dependencies].some((key) => unknownValues.has(key));
  const evaluated = unresolvedDependency ? undefined : simpleInterpolation(expression, knownValues, 0, budget.remaining, true);
  const value = evaluated;
  const safeEvaluated = unresolvedDependency ? undefined : simpleInterpolation(expression, safeKnownValues, 0, budget.remaining, true);
  const safeValue = secretNames.has(name) || isCredentialKey(name)
    ? credentialSafeValue(name, value, secretNames) : safeEvaluated;
  if (value !== undefined) budget.remaining -= Buffer.byteLength(value);
  if (budget.remaining < 0) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the aggregate byte limit.");
  local.set(name, { value, safeValue, secretDerived, references: captured });
  if (value === undefined) { unknownValues.add(name); knownValues[name] = ""; safeKnownValues[name] = ""; }
  else { unknownValues.delete(name); knownValues[name] = value; safeKnownValues[name] = safeValue ?? ""; }
}

interface ConfigScopeInput {
  declarations: ConfigScope;
  scopeIndex: number;
  selected: ReadonlySet<string>;
  environment: NodeJS.ProcessEnv;
  prior: Map<string, ConfigEnvProvenance>;
  secretNames: ReadonlySet<string>;
  budget: { remaining: number };
}

function configScopeProvenance(input: ConfigScopeInput): Map<string, ConfigEnvProvenance> {
  const { declarations, scopeIndex, selected, environment, prior, secretNames, budget } = input;
  const local = new Map<string, ConfigEnvProvenance>();
  const knownValues: NodeJS.ProcessEnv = Object.assign(Object.create(null), environment);
  const safeKnownValues: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(environment).map(([name, value]) =>
    [name, credentialSafeValue(name, value, secretNames)]));
  const unknownValues = new Set<string>();
  for (const [name, entry] of prior) {
    knownValues[name] = entry.value ?? "";
    safeKnownValues[name] = entry.safeValue ?? "";
    if (entry.value === undefined) unknownValues.add(name);
  }
  const context = { knownValues, safeKnownValues, local, prior, secretNames, budget, unknownValues };
  for (const [index, [name, expression]] of declarations.entries()) {
    if (!selected.has(`${scopeIndex}:${index}`) || Object.hasOwn(environment, name) || prior.has(name)) continue;
    appendConfigDeclaration(name, expression, context);
  }
  return local;
}

interface SelectedInterpolationState { values: NodeJS.ProcessEnv; safeValues: NodeJS.ProcessEnv;
  secretDerived: Set<string>; unknownValues: Set<string>;
  references: ReadonlyMap<string, ReferenceTrace> }

function assertActiveReferences(names: ReadonlySet<string>, references: (name: string) => ReferenceTrace | undefined,
  forbidden: ReadonlySet<string>): Set<string> {
  const pending = new Set(names);
  const checked = new Set<string>();
  const seen = new Set<ReferenceTrace>();
  while (pending.size) {
    const name = pending.values().next().value!;
    pending.delete(name);
    if (forbidden.has(name)) {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Selected Compose input interpolates an inherited host value without an explicit allowlist.");
    }
    if (checked.has(name)) continue;
    checked.add(name);
    if (checked.size + pending.size > MAX_SELECTED_REFERENCES) {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Compose interpolation exceeds the reference count limit.");
    }
    const trace = references(name);
    for (const dependency of trace ? collectedReferences([trace], seen) : []) {
      if (!checked.has(dependency)) pending.add(dependency);
    }
  }
  return checked;
}

async function selectedComposeInterpolationValues(inventory: ComposeSourceInventory,
  environment: NodeJS.ProcessEnv, secretNames: ReadonlySet<string>,
  envFileDeclarations: readonly (readonly [string, string])[], forbidden: ReadonlySet<string>, deadline: number): Promise<SelectedInterpolationState> {
  const scopes = await configScopeDeclarations(inventory.interpolationScopes);
  const expressions: ConfigExpression[] = [];
  interpolationExpressions(inventory.service, expressions);
  if (inventory.service) interpolationExpressions(selectedComposeResources(inventory.resources, inventory.service), expressions);
  const selected = selectedConfigDeclarations(scopes, expressions, environment, deadline,
    envFileDeclarations, explicitServiceEnvironmentKeys(inventory));
  const definitions = new Map<string, ConfigEnvProvenance>();
  const budget = { remaining: MAX_CONFIG_EXPANSION_BYTES };
  for (const [index, declarations] of scopes.entries()) {
    const local = configScopeProvenance({ declarations, scopeIndex: index, selected, environment,
      prior: definitions, secretNames, budget });
    for (const [name, entry] of local) if (!definitions.has(name)) definitions.set(name, entry);
  }
  const values: NodeJS.ProcessEnv = { ...environment };
  const safeValues: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(environment).map(([name, value]) =>
    [name, credentialSafeValue(name, value, secretNames)]));
  const unknownValues = new Set<string>();
  for (const [name, entry] of definitions) {
    values[name] = entry.value ?? "";
    safeValues[name] = entry.safeValue ?? "";
    if (entry.value === undefined) unknownValues.add(name);
  }
  const active = new Set<string>();
  const { configs: _configs, devices: _devices, ports: _ports, secrets: _secrets,
    volumes: _volumes, ...serviceFields } = inventory.service ?? {};
  assertSelectedInterpolation(serviceFields, new Set(), active, values, unknownValues);
  if (inventory.service) {
    const selected = selectedComposeResources(inventory.resources, inventory.service);
    const { configs: _selectedConfigs, secrets: _selectedSecrets, volumes: _selectedVolumes,
      ...resourceFields } = selected;
    assertSelectedInterpolation(resourceFields, new Set(), active, values, unknownValues);
  }
  assertActiveReferences(active, (name) => definitions.get(name)?.references, forbidden);
  return { values, safeValues, unknownValues,
    secretDerived: new Set([...definitions].filter(([, entry]) => entry.secretDerived).map(([name]) => name)),
    references: new Map([...definitions].map(([name, entry]) => [name, entry.references])) };
}

async function selectedConfigEnvironmentContent(variable: string, environment: NodeJS.ProcessEnv,
  inventory: ComposeSourceInventory, deadline: number, secretNames: ReadonlySet<string>, forbidden: ReadonlySet<string>): Promise<{ content?: string; safeContent?: string; secretDerived: boolean }> {
  if (Object.hasOwn(environment, variable)) return { content: environment[variable],
    safeContent: credentialSafeValue(variable, environment[variable], secretNames), secretDerived: secretNames.has(variable) };
  const scopes = inventory.interpolationScopes;
  const declarations = await configScopeDeclarations(scopes);
  const selected = selectedConfigDeclarations(declarations, [{ value: `\${${variable}}` }], environment, deadline);
  const definitions = new Map<string, ConfigEnvProvenance>();
  const budget = { remaining: MAX_CONFIG_EXPANSION_BYTES };
  for (const [index, entries] of declarations.entries()) {
    const local = configScopeProvenance({ declarations: entries, scopeIndex: index, selected, environment,
      prior: definitions, secretNames, budget });
    for (const [name, entry] of local) if (!definitions.has(name)) definitions.set(name, entry);
  }
  if (!definitions.has(variable)) return { secretDerived: false };
  assertActiveReferences(new Set([variable]), (name) => definitions.get(name)?.references, forbidden);
  const interpolate = createScopedPathInterpolator(environment, deadline, new Set(), true);
  const declaration = definitions.get(variable)!;
  const content = declaration.value ?? (await interpolate([`\${${variable}}`], inventory.serviceDirectory, [], scopes))[0];
  return { content, safeContent: declaration.safeValue, secretDerived: declaration.secretDerived };
}

function credentialSafeContentState(content: string | undefined): string {
  if (content === undefined) return "<secret-absent>";
  return content === "" ? "<secret-empty>" : "<secret-present>";
}

async function configEnvironmentState(variable: string, environment: NodeJS.ProcessEnv,
  secretNames: ReadonlySet<string>, inventory: ComposeSourceInventory, deadline: number,
  remainingBytes: number, forbidden: ReadonlySet<string>): Promise<{ state: string | null; bytes: number }> {
  const { content, safeContent, secretDerived } = await selectedConfigEnvironmentContent(variable, environment, inventory, deadline, secretNames, forbidden);
  const bytes = content === undefined ? 0 : Buffer.byteLength(content);
  if (bytes > remainingBytes) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Selected Compose config contents exceed the byte limit.");
  if (secretDerived || secretNames.has(variable) || isCredentialKey(variable)) {
    return { state: safeContent === undefined ? credentialSafeContentState(content)
      : createHash("sha256").update(safeContent).digest("hex"), bytes };
  }
  return { state: content === undefined ? null : createHash("sha256").update(content).digest("hex"), bytes };
}

async function selectedConfigFileState(resources: Record<string, unknown>, environment: NodeJS.ProcessEnv,
  secretNames: ReadonlySet<string>, inventory: ComposeSourceInventory, deadline: number,
  forbidden: ReadonlySet<string>): Promise<Record<string, unknown>> {
  const configs = resources.configs;
  if (!configs || typeof configs !== "object" || Array.isArray(configs)) return {};
  const state: Record<string, unknown> = {};
  let totalBytes = 0;
  for (const [name, value] of Object.entries(configs)) {
    const definition = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    if (typeof definition.file === "string") {
      const bytes = await boundedConfigFileBytes(definition.file, 10 * 1024 * 1024 - totalBytes);
      totalBytes += bytes.length;
      state[name] = createHash("sha256").update(bytes).digest("hex");
    } else if (typeof definition.environment === "string") {
      const { state: environmentState, bytes } = await configEnvironmentState(definition.environment, environment,
        secretNames, inventory, deadline, 10 * 1024 * 1024 - totalBytes, forbidden);
      totalBytes += bytes;
      state[name] = environmentState;
    }
  }
  return state;
}

function closingEnvQuote(line: string, start: number, quote: string): number {
  for (let cursor = start; cursor < line.length; cursor += 1) {
    if (line[cursor] === "\\" && cursor + 1 < line.length) { cursor += 1; continue; }
    if (line[cursor] === quote) return cursor;
  }
  return -1;
}

function quotedEnvFileValue(lines: string[], startLine: number, startCursor: number, quote: string): { value: string; lastLine: number } {
  const parts: string[] = [];
  for (let lineIndex = startLine; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const valueStart = lineIndex === startLine ? startCursor : 0;
    const close = closingEnvQuote(line, valueStart, quote);
    if (close >= 0) {
      parts.push(line.slice(valueStart, close));
      const rest = line.slice(close + 1).trimStart();
      if (rest && !rest.startsWith("#")) throw new Error("unsupported env_file assignment");
      // Retain lexical quote context until the shared dotenv evaluator runs.
      return { value: `${quote}${parts.join("\n")}${quote}`, lastLine: lineIndex };
    }
    parts.push(line.slice(valueStart));
  }
  throw new Error("unterminated env_file quote");
}

function skipEnvSpaces(line: string, start: number): number {
  let cursor = start;
  while (line[cursor] === " " || line[cursor] === "\t") cursor += 1;
  return cursor;
}

function unquotedEnvFileValue(line: string, start: number): string {
  const tail = line.slice(start);
  for (let offset = 1; offset < tail.length; offset += 1) {
    if (tail[offset] === "#" && (tail[offset - 1] === " " || tail[offset - 1] === "\t")) {
      return tail.slice(0, offset).trimEnd();
    }
  }
  return tail.trimEnd();
}

function envFileAssignment(lines: string[], lineIndex: number): { name: string; value: string; lastLine: number } | undefined {
  const line = lines[lineIndex];
  let cursor = skipEnvSpaces(line, 0);
  if (line[cursor] === "#" || cursor === line.length) return undefined;
  if (line.startsWith("export", cursor) && /[ \t]/.test(line[cursor + 6] ?? "")) cursor = skipEnvSpaces(line, cursor + 6);
  const start = cursor;
  if (!/[A-Za-z_]/.test(line[cursor] ?? "")) throw new Error("unsupported env_file assignment");
  while (cursor < line.length && /[A-Za-z0-9_.-]/.test(line[cursor])) cursor += 1;
  const name = line.slice(start, cursor);
  cursor = skipEnvSpaces(line, cursor);
  if (cursor === line.length) return { name, value: `$${name}`, lastLine: lineIndex };
  if (line[cursor] !== "=" && line[cursor] !== ":") throw new Error("unsupported env_file assignment");
  cursor = skipEnvSpaces(line, cursor + 1);
  const quote = line[cursor] === "'" || line[cursor] === '"' ? line[cursor] : null;
  if (quote) {
    // Single-quoted values are literal in Compose, even across lines.
    const result = quotedEnvFileValue(lines, lineIndex, cursor + 1, quote);
    return { name, value: result.value, lastLine: result.lastLine };
  }
  return { name, value: unquotedEnvFileValue(line, cursor), lastLine: lineIndex };
}

function envFileAssignments(content: string): Array<[string, string]> {
  const values: Array<[string, string]> = [];
  const lines = content.split(/\r?\n/);
  // Normalize once so the assignment cursor and quote scanner read identical text.
  if (lines[0]?.startsWith("\uFEFF")) lines[0] = lines[0].slice(1);
  let lineIndex = 0;
  while (lineIndex < lines.length) {
    const assignment = envFileAssignment(lines, lineIndex);
    if (assignment) values.push([assignment.name, assignment.value]);
    lineIndex = (assignment?.lastLine ?? lineIndex) + 1;
  }
  return values;
}

type InterpolationScopes = ComposeSourceInventory["interpolationScopes"];
interface EnvFileDeclaration { path: string; required?: boolean; format?: string; devfnOrigin?: string; devfnScopes?: InterpolationScopes }

function envFileDeclarations(inventory: ComposeSourceInventory): EnvFileDeclaration[] {
  const declared = inventory.service?.env_file;
  let files: unknown[] = [];
  if (Array.isArray(declared)) files = declared;
  else if (declared != null) files = [declared];
  const entries = files.map((entry) => typeof entry === "string"
    ? { path: entry, required: true, devfnOrigin: inventory.serviceDirectory }
    : entry as EnvFileDeclaration);
  if (entries.some((entry) => typeof entry.path !== "string")) throw new Error("invalid env_file path");
  return entries;
}

async function resolvedEnvFilePaths(entries: readonly EnvFileDeclaration[], inventory: ComposeSourceInventory,
  interpolate: ReturnType<typeof createScopedPathInterpolator>): Promise<string[]> {
  const resolved = new Array<string>(entries.length);
  const byOrigin = new Map<string, { origin: string; scopes: InterpolationScopes; indices: number[] }>();
  for (const [index, entry] of entries.entries()) {
    const origin = entry.devfnOrigin ?? inventory.serviceDirectory;
    const scopes = entry.devfnScopes ?? inventory.interpolationScopes;
    const key = JSON.stringify([origin, scopes]);
    const group = byOrigin.get(key) ?? { origin, scopes, indices: [] };
    group.indices.push(index);
    byOrigin.set(key, group);
  }
  for (const { origin, scopes, indices } of byOrigin.values()) {
    const values = await interpolate(indices.map((index) => entries[index].path), origin, [], scopes);
    for (const [offset, index] of indices.entries()) {
      if (!values[offset]) throw new Error("empty env_file path");
      resolved[index] = path.resolve(origin, values[offset]);
    }
  }
  return resolved;
}

async function readEnvFileContent(filename: string, required: boolean | undefined, remaining: number): Promise<string | undefined> {
  try {
    const size = (await stat(filename)).size;
    if (size > remaining) throw new Error("env_file byte limit");
    const content = await readFile(filename, "utf8");
    if (Buffer.byteLength(content) > remaining) throw new Error("env_file byte limit");
    return content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && required === false) return undefined;
    throw error;
  }
}

async function rawEnvFileValues(inventory: ComposeSourceInventory, service: string,
  interpolate: ReturnType<typeof createScopedPathInterpolator>): Promise<Array<[string, string]>> {
  try {
    const entries = envFileDeclarations(inventory);
    const resolved = await resolvedEnvFilePaths(entries, inventory, interpolate);
    const values: Array<[string, string]> = [];
    let remaining = 10 * 1024 * 1024;
    for (const [index, entry] of entries.entries()) {
      const content = await readEnvFileContent(resolved[index], entry.required, remaining);
      if (content === undefined) continue;
      remaining -= Buffer.byteLength(content);
      if (entry.format !== "raw") values.push(...envFileAssignments(content));
    }
    return values;
  } catch {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to inventory Compose env_file provenance for ${service}.`);
  }
}

interface EnvFileProvenance { references: ReferenceTrace; secretDerived: boolean;
  resolved?: string; safeValue?: string }

interface EnvFileDeclarationContext {
  known: NodeJS.ProcessEnv;
  safeKnown: NodeJS.ProcessEnv;
  unknownValues: ReadonlySet<string>;
  remaining: number;
  secretNames: ReadonlySet<string>;
  interpolation: SelectedInterpolationState;
  selected: ReadonlyMap<string, EnvFileProvenance>;
}

function resolveEnvFileDeclaration(name: string, expression: string, context: EnvFileDeclarationContext): EnvFileProvenance {
  const { known, safeKnown, unknownValues, remaining, secretNames, interpolation, selected } = context;
  const direct = selectedInterpolationReferences(expression, known, { unknownValues, dotenvQuotes: true });
  const references = capturedReferences(direct, (reference) =>
    Object.hasOwn(interpolation.values, reference) ? undefined : selected.get(reference)?.references);
  const secretDerived = secretNames.has(name) || isCredentialKey(name) || [...direct].some((reference) =>
    secretNames.has(reference) || isCredentialKey(reference) || interpolation.secretDerived.has(reference)
    || (!Object.hasOwn(interpolation.values, reference) && selected.get(reference)?.secretDerived));
  const resolved = [...direct].some((reference) => unknownValues.has(reference))
    ? undefined : simpleInterpolation(expression, known, 0, remaining, true);
  const safeResolved = resolved === undefined ? undefined : simpleInterpolation(expression, safeKnown, 0, remaining, true);
  const safeValue = secretNames.has(name) || isCredentialKey(name)
    ? credentialSafeValue(name, resolved, secretNames) : safeResolved;
  return { references, secretDerived, resolved, safeValue };
}

function selectedEnvFileState(declarations: readonly (readonly [string, string])[], interpolation: SelectedInterpolationState,
  secretNames: ReadonlySet<string>, overridden: ReadonlySet<string>): {
    references: Set<string>; secretDerived: Set<string>; safeValues: Map<string, string | undefined>;
  } {
  const known: NodeJS.ProcessEnv = { ...interpolation.values };
  const safeKnown: NodeJS.ProcessEnv = { ...interpolation.safeValues };
  const unknownValues = new Set(interpolation.unknownValues);
  const selected = new Map<string, EnvFileProvenance>();
  let remaining = MAX_CONFIG_EXPANSION_BYTES;
  for (const [name, expression] of declarations) {
    const entry = resolveEnvFileDeclaration(name, expression,
      { known, safeKnown, unknownValues, remaining, secretNames, interpolation, selected });
    if (entry.resolved !== undefined) {
      remaining -= Buffer.byteLength(entry.resolved);
      if (!Object.hasOwn(interpolation.values, name)) {
        known[name] = entry.resolved;
        safeKnown[name] = entry.safeValue ?? "";
        unknownValues.delete(name);
      }
    } else if (!Object.hasOwn(interpolation.values, name)) {
      known[name] = "";
      safeKnown[name] = "";
      unknownValues.add(name);
    }
    selected.set(name, entry);
  }
  const roots: ReferenceTrace[] = [];
  const secretDerived = new Set<string>();
  const safeValues = new Map<string, string | undefined>();
  for (const [name, entry] of selected) {
    if (overridden.has(name)) continue;
    roots.push(entry.references);
    if (entry.secretDerived) secretDerived.add(name);
    safeValues.set(name, entry.safeValue);
  }
  return { references: collectedReferences(roots), secretDerived, safeValues };
}

function explicitServiceEnvironmentKeys(inventory: ComposeSourceInventory): Set<string> {
  const environment = inventory.service?.environment;
  if (Array.isArray(environment)) return new Set(environment.filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.split("=", 1)[0]));
  return new Set(environment && typeof environment === "object" ? Object.keys(environment) : []);
}

function assertSelectedEnvFileReferences(inventory: ComposeSourceInventory, spec: ComposeServiceSpec,
  environment: NodeJS.ProcessEnv, unknownValues?: ReadonlySet<string>): void {
  const references = new Set<string>();
  assertSelectedInterpolation(inventory.service?.env_file, implicitInterpolationKeys(spec), references, environment, unknownValues);
  if ([...references].some((name) => isCredentialKey(name) || spec.secretEnv?.includes(name))) {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Selected Compose env_file path interpolates a secret value.");
  }
}

async function assertSelectedResourcePaths(inventory: ComposeSourceInventory,
  scopedPaths: ReturnType<typeof createScopedPathInterpolator>): Promise<void> {
  if (!inventory.service) return;
  const resources = selectedComposeResources(inventory.resources, inventory.service);
  const paths: string[] = [];
  for (const kind of ["configs", "secrets"] as const) {
    const declarations = resources[kind];
    if (!declarations || typeof declarations !== "object" || Array.isArray(declarations)) continue;
    for (const value of Object.values(declarations)) {
      if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as Record<string, unknown>).file === "string") {
        paths.push((value as Record<string, string>).file);
      }
    }
  }
  if (paths.length) await scopedPaths(paths, inventory.serviceDirectory, [], inventory.interpolationScopes);
}

async function selectedComposeSourceState(spec: ComposeServiceSpec, root: string,
  environment: NodeJS.ProcessEnv, deadline: number) {
  const sourceFile = await resolveContainedPath(root, spec.file ?? "compose.yaml", `services.${spec.service}.file`);
  const implicit = implicitInterpolationKeys(spec);
  const scopedPaths = createScopedPathInterpolator(environment, deadline, implicit);
  let inventory: ComposeSourceInventory;
  try {
    inventory = await assertComposeSourceGraphBounded(sourceFile, spec.service, scopedPaths,
      implicit, new Set(spec.secretEnv ?? []));
  } catch {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to inventory Compose sources for ${spec.service}.`);
  }
  await assertSelectedResourcePaths(inventory, scopedPaths);
  const rawEnvDeclarations = inventory.service?.env_file === undefined
    ? [] : await rawEnvFileValues(inventory, spec.service, scopedPaths);
  const interpolation = await selectedComposeInterpolationValues(inventory, environment,
    new Set(spec.secretEnv ?? []), rawEnvDeclarations, implicit, deadline);
  if (inventory.service?.env_file !== undefined) {
    assertSelectedEnvFileReferences(inventory, spec, interpolation.values, interpolation.unknownValues);
  }
  const envFileState = selectedEnvFileState(rawEnvDeclarations, interpolation,
    new Set(spec.secretEnv ?? []), explicitServiceEnvironmentKeys(inventory));
  assertActiveReferences(envFileState.references, (name) => interpolation.references.get(name), implicit);
  return { sourceFile, inventory, interpolation, envFileState };
}

/** Generated sibling (DEVFN_URL_), public tunnel (DEVFN_PUBLIC_URL_) and selected resource (DEVFN_RESOURCE_) names. */
const isEndpointReference = (name: string): boolean => name.startsWith("DEVFN_URL_") || name.startsWith("DEVFN_PUBLIC_URL_") || name.startsWith("DEVFN_RESOURCE_");

/** Read selected raw references without a Compose config subprocess. */
export async function selectedComposeEndpointReferences(spec: ComposeServiceSpec, root: string,
  environment: NodeJS.ProcessEnv, deadline = Date.now() + COMPOSE_SOURCE_BUDGET_MS): Promise<Set<string>> {
  try {
    const { inventory, interpolation, envFileState } = await selectedComposeSourceState(spec, root, environment, deadline);
    const references = new Set<string>();
    const { configs, devices, ports, secrets,
      volumes: _volumes, ...prelockService } = inventory.service ?? {};
    assertSelectedInterpolation(prelockService, implicitInterpolationKeys(spec), references,
      interpolation.values, interpolation.unknownValues);
    const resourceReferences = new Set<string>();
    assertSelectedInterpolation({ configs, devices, ports, secrets, volumes: _volumes }, new Set(),
      resourceReferences, interpolation.values, interpolation.unknownValues);
    for (const name of envFileState.references) {
      if (implicitInterpolationKeys(spec).has(name)) {
        throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Selected Compose input interpolates an inherited host value without an explicit allowlist.");
      }
      references.add(name);
    }
    const active = assertActiveReferences(references, (name) => interpolation.references.get(name), implicitInterpolationKeys(spec));
    for (const name of assertActiveReferences(resourceReferences, (item) => interpolation.references.get(item), new Set())) {
      if (isEndpointReference(name)) active.add(name);
    }
    return new Set([...active].filter(isEndpointReference));
  } catch {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to inspect selected Compose endpoint references for ${spec.service}.`);
  }
}

/** Ask Compose about selected-scope presence without rendering credential bytes. */
async function probeComposeInterpolationPresence(
  names: readonly string[], projectDirectory: string, envFiles: readonly string[], environment: NodeJS.ProcessEnv, deadline: number,
): Promise<Map<string, boolean | null>> {
  remainingComposeTime(deadline);
  const directory = await mkdtemp(path.join(tmpdir(), "devfn-compose-presence-"));
  const helper = path.join(directory, "compose.yaml");
  try {
    const probes = Object.fromEntries([...names].map((name) => [name, {
      present: `\${${name}+x}`, nonempty: `\${${name}:+x}`,
    }]));
    await writeFile(helper, JSON.stringify({ "x-devfn-presence": probes, services: { placeholder: { image: "busybox" } } }), { mode: 0o600 });
    const output = (await execFileAsync("docker", ["compose", ...envFiles.flatMap((file) => ["--env-file", file]),
      "--project-directory", projectDirectory, "-f", helper, "config", "--format", "json"],
    { cwd: projectDirectory, env: environment, timeout: remainingComposeTime(deadline), maxBuffer: 10 * 1024 * 1024 })).stdout;
    const resolved = (JSON.parse(output) as { "x-devfn-presence"?: Record<string, { present?: unknown; nonempty?: unknown }> })["x-devfn-presence"];
    if (!resolved || typeof resolved !== "object") throw new Error("invalid Compose presence probe");
    return new Map([...names].map((name) => {
      const value = resolved[name];
      if (!value || !["", "x"].includes(String(value.present)) || !["", "x"].includes(String(value.nonempty))) {
        throw new Error("invalid Compose presence result");
      }
      return [name, value.present === "" ? null : value.nonempty === "x"];
    }));
  } catch {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Unable to resolve Compose interpolation provenance.");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function composeInterpolationPresence(
  names: ReadonlySet<string>, inventory: ComposeSourceInventory, projectDirectory: string, environment: NodeJS.ProcessEnv, deadline: number,
): Promise<Map<string, boolean | null>> {
  // Compose variable names cannot contain dots or hyphens. Such names can
  // still be environment keys, but placing them in ${...} makes the probe
  // invalid before the valid service is started.
  const variableNames = [...names].filter((name) => /^[A-Za-z_]\w*$/.test(name));
  if (variableNames.length === 0) return new Map();
  const scopes = inventory.interpolationScopes.length ? inventory.interpolationScopes
    : [{ directory: projectDirectory, envFiles: [] }];
  const presence = new Map<string, boolean | null>();
  const scopeDefinitions = await Promise.all(scopes.map(async (scope) => {
    const values = new Map<string, string>();
    for (const file of await composeInterpolationEnvFiles([scope])) {
      for (const [name, value] of await readComposeEnvDefinitions(file)) values.set(name, value);
    }
    return values;
  }));
  const selected = new Map<number, string[]>();
  for (const name of variableNames) {
    if (Object.hasOwn(environment, name)) { presence.set(name, environment[name] !== ""); continue; }
    const index = scopeDefinitions.findIndex((values) => values.has(name));
    if (index < 0) { presence.set(name, null); continue; }
    const group = selected.get(index) ?? [];
    group.push(name);
    selected.set(index, group);
  }
  // Only the first scope defining each secret can win Compose precedence.
  // Probe those scopes as groups; unrelated nested projects need no Docker call.
  const scopedPaths = createScopedPathInterpolator(environment, deadline, new Set());
  await Promise.all([...selected].map(async ([index, selectedNames]) => {
    const scope = scopes[index];
    const dependencies = new Set<string>();
    for (const name of selectedNames) {
      for (const token of interpolationTokens(scopeDefinitions[index].get(name)!)) {
        if (!Object.hasOwn(environment, token.name) && scopeDefinitions.slice(0, index).some((values) => values.has(token.name))) {
          dependencies.add(token.name);
        }
      }
    }
    const inherited: Record<string, string> = {};
    if (dependencies.size) {
      const names = [...dependencies];
      const values = await scopedPaths(names.map((name) => `\${${name}}`), scope.directory, [], scopes.slice(0, index));
      for (const [offset, name] of names.entries()) inherited[name] = values[offset];
    }
    const values = await probeComposeInterpolationPresence(selectedNames, scope.directory,
      await composeInterpolationEnvFiles([scope]), { ...environment, ...inherited }, deadline);
    for (const name of selectedNames) presence.set(name, values.get(name) ?? null);
  }));
  return presence;
}

type ComposeConfiguration = { services?: Record<string, Record<string, unknown>> };

async function resolvedComposeConfiguration<T>(args: string[], root: string, environment: NodeJS.ProcessEnv,
  deadline: number, service: string): Promise<T> {
  try {
    const output = (await execFileAsync("docker", args,
      { cwd: root, env: environment, timeout: remainingComposeTime(deadline), maxBuffer: 10 * 1024 * 1024 })).stdout;
    return JSON.parse(output) as T;
  } catch {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to resolve effective Compose configuration for ${service}.`);
  }
}

function canonicalFingerprintEnvironment(declared: Record<string, unknown>,
  envFileState: ReturnType<typeof selectedEnvFileState>, spec: ComposeServiceSpec): Record<string, unknown> {
  const destinationSecrets = new Set(spec.secretEnv ?? []);
  const canonicalEnvironment = { ...declared };
  for (const [name, safeValue] of envFileState.safeValues) {
    if (!envFileState.secretDerived.has(name)) continue;
    if (safeValue === undefined) destinationSecrets.add(name);
    else if (Object.hasOwn(canonicalEnvironment, name)) canonicalEnvironment[name] = safeValue;
  }
  return canonicalDeclaredEnvironment(canonicalEnvironment, destinationSecrets);
}

interface CredentialSafeComposeInput {
  args: string[];
  root: string;
  environment: NodeJS.ProcessEnv;
  sourceFile: string;
  inventory: ComposeSourceInventory;
  rawService: Record<string, unknown>;
  rawSelectedResources: Record<string, unknown>;
  maskNames: ReadonlySet<string>;
  interpolation: SelectedInterpolationState;
  service: string;
  deadline: number;
  /** Also mask a credential the selected scopes leave undefined (an included model may define it), so neither its value nor its presence counts. */ maskUnscoped?: boolean;
}

async function credentialSafeComposeConfiguration(input: CredentialSafeComposeInput): Promise<ComposeConfiguration> {
  const { args, root, environment, sourceFile, inventory, rawService, rawSelectedResources, maskNames, interpolation, service, deadline } = input;
  try {
    const presence = new Map<string, boolean | null>();
    const unresolved = new Set<string>();
    for (const name of maskNames) {
      if (interpolation.unknownValues.has(name) || !Object.hasOwn(interpolation.values, name)) unresolved.add(name);
      else presence.set(name, Object.hasOwn(interpolation.values, name) ? interpolation.values[name] !== "" : null);
    }
    if (unresolved.size) {
      for (const [name, value] of await composeInterpolationPresence(unresolved, inventory,
        path.dirname(sourceFile), environment, deadline)) presence.set(name, value);
    }
    // Missing variables must stay missing so Compose chooses the same default.
    // Typed fields use valid sentinels while credential bytes stay out of the digest.
    const booleanNames = booleanComposeInterpolations(rawService, rawSelectedResources);
    const durationNames = durationComposeInterpolations(rawService);
    const masked = [...maskNames].filter((name) => input.maskUnscoped ? /^[A-Za-z_]\w*$/.test(name) : presence.has(name) && presence.get(name) !== null).map((name) => {
      let value = "";
      if (presence.get(name) ?? input.maskUnscoped) value = booleanNames.has(name) ? "true"
        : durationNames.get(name) ?? (interpolation.safeValues[name] || "1");
      return [name, value];
    });
    const maskedEnvironment = { ...environment, ...Object.fromEntries(masked) };
    const output = (await execFileAsync("docker", args, { cwd: root, env: maskedEnvironment,
      timeout: remainingComposeTime(deadline), maxBuffer: 10 * 1024 * 1024 })).stdout;
    return JSON.parse(output) as ComposeConfiguration;
  } catch {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to resolve credential-safe Compose configuration for ${service}.`);
  }
}

/** Interpolation .env declarations with secret-channel and credential-named values masked; the file's absence counts too. */
async function maskedEnvDeclarations(file: string, secretNames: ReadonlySet<string>): Promise<unknown> {
  try {
    return (await readComposeEnvDefinitions(file)).declarations.map(([name, value]) =>
      [name, secretNames.has(name) || isCredentialKey(name) ? "<secret-channel>" : value]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** An env_file's declarations as the startup fingerprint reads them (a raw-format file line by line), with the same values masked; its absence counts too. */
async function maskedEnvFileDeclarations(file: string, format: string | undefined, secretNames: ReadonlySet<string>, budget: { remaining: number }): Promise<unknown> {
  const content = await readEnvFileContent(file, true, budget.remaining).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (content === undefined) return null;
  budget.remaining -= Buffer.byteLength(content);
  const declarations: Array<[string, string | null]> = format === "raw"
    ? content.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim() !== "")
      .map((line): [string, string | null] => line.includes("=") ? [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] : [line, null])
    : envFileAssignments(content);
  return declarations.map(([name, value]) => [name, secretNames.has(name) || isCredentialKey(name) ? "<secret-channel>" : value]);
}

/** Build arguments with secret-channel and credential-named values masked, as environment entries are. */
function maskedBuildArguments(service: Record<string, unknown>, secretNames: ReadonlySet<string>): Record<string, unknown> {
  const build = service.build;
  if (!build || typeof build !== "object" || Array.isArray(build)) return service;
  const args = (build as Record<string, unknown>).args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return service;
  return { ...service, build: { ...build, args: Object.fromEntries(Object.entries(args).map(([name, value]) =>
    [name, secretNames.has(name) || isCredentialKey(name) ? "<secret-channel>" : value])) } };
}

/**
 * Digest of a Compose setup task's source for its input revision, read from
 * the same source state as the startup fingerprint (the selected service
 * through include and extends, resolved with the environment startup
 * selects): that service's definition, where each part of it was defined
 * and the declarations of its env_file and interpolation .env files, and the volumes, networks, configs (with the content they select) and secrets it uses,
 * as Compose's own effective model resolves them. The paths Compose resolves (config and secret file, bind volume device) count relative to the canonical root, every other value as written, and the project name is fixed, so worktrees agree. Only values are masked:
 * those of secret-channel and credential-named entries, build arguments, env-file declarations, and values the scopes declaring a selected resource derive from a credential.
 * Its definition is hashed as written, so the profile counts where it or its env or interpolation files name DEVFN_PROFILE. Each worktree runs a task under its own project name, so a shared task may use no value derived from it in its selected view (only the config and secret object names Compose generates, and its networks, may carry it): a volume named after it, or ${COMPOSE_PROJECT_NAME}.
 */
export async function composeTaskSourceDigest(spec: ComposeServiceSpec, root: string,
  environment: NodeJS.ProcessEnv = createComposeEnvironment(spec), shared = false): Promise<string> {
  const canonicalRoot = await realpath(root);
  const deadline = Date.now() + COMPOSE_SOURCE_BUDGET_MS;
  const project = composeProjectName(spec.projectName ?? "devfn", "task-source");
  const view = await credentialSafeComposeView(spec, canonicalRoot, project, environment, deadline, true).catch((error: unknown) => {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to select the resources of ${spec.service}: ${error instanceof Error ? error.message : String(error)}`);
  });
  const { inventory } = view;
  if (!inventory.service) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose service ${spec.service} is not defined in its Compose files.`);
  const observed = (kind: string) => Object.entries((view.safeResources as Record<string, Record<string, { name?: unknown }>>)[kind] ?? {}).map(([key, { name, ...rest }]) => [`${kind.slice(0, -1)} ${key}`, kind !== "volumes" && name === `${project}_${key}` ? rest : { name, ...rest }]);
  for (const [part, value] of shared ? [...["volumes", "configs", "secrets"].flatMap(observed), ["definition", [view.safeService, view.declaredEnvironment]]] : []) {
    if (JSON.stringify(value).includes(project)) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose ${part} depends on the per-worktree Compose project name, but this task's completion is shared across worktrees; use literal external or explicit names.`);
  }
  const secretNames = new Set(spec.secretEnv ?? []);
  // A host value may spell a selected path through a symlink; its canonical location is what counts.
  const relative = async (file: string) => path.relative(canonicalRoot, await realpath(file).catch(() => file)).split(path.sep).join("/");
  const { env_file: _envFiles, ...service } = inventory.service;
  let envFiles: unknown[];
  try {
    const entries = envFileDeclarations(inventory);
    const resolved = await resolvedEnvFilePaths(entries, inventory, createScopedPathInterpolator(environment, deadline, implicitInterpolationKeys(spec)));
    envFiles = [];
    const budget = { remaining: 10 * 1024 * 1024 };
    for (const [index, entry] of entries.entries()) {
      // A selected path is hashed as written; the file it selects counts by its declarations.
      envFiles.push({ path: entry.path.includes("$") ? entry.path : await relative(resolved[index]), required: entry.required ?? true, format: entry.format ?? null,
        declarations: await maskedEnvFileDeclarations(resolved[index], entry.format, secretNames, budget) });
    }
  } catch (error) {
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to read the env_file sources of ${spec.service}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const interpolationFiles = [];
  for (const file of await composeInterpolationEnvFiles(inventory.interpolationScopes)) {
    interpolationFiles.push([await relative(file), await maskedEnvDeclarations(file, secretNames)]);
  }
  const inside = (value: unknown) => { const relative = typeof value === "string" && path.isAbsolute(value) ? path.relative(canonicalRoot, value) : ".."; return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? value : relative.split(path.sep).join("/"); }, portable = (resources: Record<string, Record<string, { file?: unknown; driver_opts?: { device?: unknown } }>>) => Object.fromEntries(Object.entries(resources).map(([kind, items]) => [kind, Object.fromEntries(Object.entries(items).map(([key, item]) => [key, kind === "volumes"
    ? { ...item, ...(item?.driver_opts?.device === undefined ? {} : { driver_opts: { ...item.driver_opts, device: inside(item.driver_opts.device) } }) } : { ...item, ...(item?.file === undefined ? {} : { file: inside(item.file) }) }]))]));
  const origins: Array<[string, string]> = [];
  for (const { file, directory } of inventory.serviceOrigins) origins.push([await relative(file), await relative(directory)]);
  return createHash("sha256").update(JSON.stringify({
    service: canonicalComposeValue(maskedBuildArguments(service, secretNames), secretNames), origins,
    resources: portable(view.safeResources as Parameters<typeof portable>[0]), configFiles: view.configFiles, profile: JSON.stringify([inventory.service, envFiles, interpolationFiles]).includes("DEVFN_PROFILE") ? environment.DEVFN_PROFILE : undefined,
    envFiles, interpolationFiles,
  })).digest("hex");
}

/** Names every scope chain declaring a selected resource with them derives from a credential, with credential-safe values; a declaration counts only for names the effective resource still references (uninterpolated, Compose lists merged labels in order and the later one for a key wins), so an overridden one adds none. The mask is global process environment, so chains (or the service's scopes) that disagree fail closed. */
async function credentialDerivedInModelScopes(selected: Record<string, unknown>, inventory: ComposeSourceInventory, environment: NodeJS.ProcessEnv, secretNames: ReadonlySet<string>, serviceDerived: ReadonlySet<string>, deadline: number): Promise<Map<string, string | undefined>> {
  const chains = new Map<string, Set<string>>();
  const effective = (resource: { labels?: unknown } = {}) => [...pathInterpolationNames(JSON.stringify({ ...resource, labels: Array.isArray(resource.labels) ? Object.fromEntries(resource.labels.map((label: string) => [label.split("=")[0], label])) : resource.labels }))];
  for (const { scopes, data } of inventory.modelDocuments ?? []) {
    const names = chains.get(JSON.stringify(scopes)) ?? new Set<string>(), own = declaredComposeResources(data, (kind) => Object.keys((selected[kind] ?? {}) as object));
    for (const [kind, declared] of Object.entries(own)) for (const [key, item] of Object.entries(declared as object)) for (const name of pathInterpolationNames(JSON.stringify(item))) if (!isCredentialKey(name) && !secretNames.has(name) && effective((selected[kind] as Record<string, { labels?: unknown }>)[key]).includes(name)) names.add(name);
    if (names.size) chains.set(JSON.stringify(scopes), names);
  }
  // Per name, the credential-safe value in each chain that uses it, or null where that chain does not derive it from a credential.
  const provenance = new Map<string, Array<string | undefined | null>>();
  for (const [chain, names] of chains) {
    const scopes = await configScopeDeclarations(JSON.parse(chain) as ComposeSourceInventory["interpolationScopes"]);
    const chosen = selectedConfigDeclarations(scopes, [...names].map((name) => ({ value: `\${${name}}` })), environment, deadline);
    const definitions = new Map<string, ConfigEnvProvenance>();
    const budget = { remaining: MAX_CONFIG_EXPANSION_BYTES };
    for (const [scopeIndex, declarations] of scopes.entries()) for (const [name, entry] of configScopeProvenance({ declarations, scopeIndex, selected: chosen, environment, prior: definitions, secretNames, budget })) if (!definitions.has(name)) definitions.set(name, entry);
    for (const name of names) provenance.set(name, [...provenance.get(name) ?? [], definitions.get(name)?.secretDerived ? definitions.get(name)!.safeValue : null]);
  }
  for (const [name, values] of provenance) {
    if (new Set(values).size > 1 || (values.includes(null) && serviceDerived.has(name))) {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Selected Compose resources interpolate ${name}, which their scopes do not derive from a credential alike, so it cannot be masked in one scope only.`);
    }
  }
  return new Map([...provenance].filter(([, values]) => !values.includes(null)).map(([name, values]) => [name, values[0] as string | undefined]));
}

/** The selected service and resources of the effective Compose model as the startup fingerprint reads them: raw references checked against the uninterpolated model, hashed values from the resolved model with secrets masked. Without Compose's uninterpolated model (some supported versions reject it), the task digest takes a selected resource only from the one model document declaring it, never from a merge DevFn would make. */
async function credentialSafeComposeView(spec: ComposeServiceSpec, root: string, projectName: string, environment: NodeJS.ProcessEnv, deadline: number, maskUnscoped = false) {
  const { sourceFile, inventory, interpolation, envFileState } = await selectedComposeSourceState(spec, root, environment, deadline);
  const referencedInterpolation = new Set<string>();
  const interpolationValues = interpolation.values;
  const args = ["compose", "-p", projectName,
    "-f", sourceFile, "config", "--format", "json"];
  const configuration = await resolvedComposeConfiguration<ComposeConfiguration>(args, root, environment, deadline, spec.service);
  const rawConfiguration = await uninterpolatedComposeConfiguration(args, root, environment, spec.service, inventory, deadline,
    configuration.services?.[spec.service]);
  const service = configuration.services?.[spec.service];
  const rawFound = rawConfiguration.services?.[spec.service];
  const rawService = rawFound ? normalizeComposeRawService(rawFound) : undefined;
  if (!service || !rawService) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose service ${spec.service} is absent from the effective configuration.`);
  const { env_file: _rawEnvFiles, environment: _rawServiceEnvironment, ...rawEffectiveService } = rawService;
  const selectedResources = selectedComposeResources(configuration, service);
  const declarations = (kind: string, key: string) => (inventory.modelDocuments ?? []).flatMap(({ data }) => Object.entries(declaredComposeResources(data, (item) => item === kind ? [key] : [])).map(([, items]) => (items as Record<string, unknown>)[key]));
  const rawSelectedResources = Object.fromEntries(Object.entries(selectedComposeResources(rawConfiguration, service)).map(([kind, items]) => [kind, !maskUnscoped || !rawConfiguration.fallback ? items : Object.fromEntries(Object.keys(items as object).map((key) => {
    if (declarations(kind, key).length !== 1) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose ${kind.slice(0, -1)} ${key} of ${spec.service} merges several declarations, and this Compose cannot show the uninterpolated model they merge to; declare it once, or keep config --no-interpolate working for this project.`);
    return [key, declarations(kind, key)[0]]; }))]));
  assertSelectedInterpolation(rawEffectiveService, implicitInterpolationKeys(spec), referencedInterpolation,
    interpolationValues, interpolation.unknownValues);
  assertSelectedInterpolation(rawService.env_file, implicitInterpolationKeys(spec), referencedInterpolation,
    interpolationValues, interpolation.unknownValues);
  assertSelectedInterpolation(rawSelectedResources, implicitInterpolationKeys(spec), referencedInterpolation,
    interpolationValues, interpolation.unknownValues);
  const effectiveEnvironment = service.environment && typeof service.environment === "object" && !Array.isArray(service.environment)
    ? service.environment as Record<string, unknown> : {};
  const rawDeclaredEnvironment = inventory.service?.environment;
  assertSelectedInterpolation(rawDeclaredEnvironment, implicitInterpolationKeys(spec), referencedInterpolation,
    interpolationValues, interpolation.unknownValues);
  for (const name of envFileState.references) {
    if (implicitInterpolationKeys(spec).has(name)) {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", "Selected Compose input interpolates an inherited host value without an explicit allowlist.");
    }
    referencedInterpolation.add(name);
  }
  assertActiveReferences(referencedInterpolation, (name) => interpolation.references.get(name), implicitInterpolationKeys(spec));
  const maskNames = new Set([...(spec.secretEnv ?? []), ...Object.keys(environment).filter(isCredentialKey),
    ...Object.keys(effectiveEnvironment).filter(isCredentialKey), ...[...referencedInterpolation].filter(isCredentialKey),
    ...interpolation.secretDerived,
    // The task digest also masks every credential a selected resource names, and a value the scopes declaring it derive from one.
    ...(maskUnscoped ? [...pathInterpolationNames(JSON.stringify(rawSelectedResources))].filter(isCredentialKey) : [])]);
  const derived = maskUnscoped ? await credentialDerivedInModelScopes(rawSelectedResources, inventory, environment, new Set(spec.secretEnv ?? []), interpolation.secretDerived, deadline) : new Map<string, string | undefined>();
  for (const name of derived.keys()) maskNames.add(name);
  const secretNames = new Set([...maskNames, ...envFileState.secretDerived]);
  assertSelectedInterpolation(inventory.service?.env_file, new Set([...implicitInterpolationKeys(spec), ...secretNames]),
    referencedInterpolation, interpolationValues, interpolation.unknownValues);
  const safeConfiguration = secretNames.size > 0
    ? await credentialSafeComposeConfiguration({ args, root, environment, sourceFile, inventory, rawService,
      rawSelectedResources, maskNames, interpolation: { ...interpolation, safeValues: { ...interpolation.safeValues, ...Object.fromEntries(derived) } }, service: spec.service, deadline, maskUnscoped })
    : configuration;
  const safeSelected = safeConfiguration.services?.[spec.service];
  if (!safeSelected) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose service ${spec.service} is absent from the effective configuration.`);
  const { env_file: _safeEnvFiles, environment: _safeEnvironment, ...safeEffectiveService } = safeSelected;
  const safeService = canonicalComposeValue(safeEffectiveService, secretNames);
  const safeResources = canonicalComposeValue(selectedComposeResources(safeConfiguration, safeSelected), secretNames);
  const configFiles = await selectedConfigFileState(selectedResources, environment, secretNames, inventory, deadline,
    implicitInterpolationKeys(spec));
  const declared = safeSelected.environment;
  const declaredEnvironment = declared && typeof declared === "object" && !Array.isArray(declared)
    ? declared as Record<string, unknown> : {};
  return { inventory, envFileState, safeService, safeResources, configFiles, declaredEnvironment };
}

/** Fingerprint effective Compose inputs without hashing inherited host or secret values. */
export async function fingerprintComposeSource(spec: ComposeServiceSpec, root: string, instanceId: string, environment: NodeJS.ProcessEnv,
  deadline = Date.now() + COMPOSE_SOURCE_BUDGET_MS): Promise<string> {
  const { envFileState, safeService, safeResources, configFiles, declaredEnvironment } = await credentialSafeComposeView(spec, root, composeProjectName(spec.projectName ?? "devfn", instanceId), environment, deadline);
  return createHash("sha256")
    .update(JSON.stringify(safeService))
    .update("\0").update(JSON.stringify(canonicalFingerprintEnvironment(declaredEnvironment, envFileState, spec)))
    .update("\0").update(JSON.stringify(safeResources))
    .update("\0").update(JSON.stringify(configFiles)).digest("hex");
}

async function uninterpolatedComposeConfiguration(args: string[], root: string, environment: NodeJS.ProcessEnv, service: string,
  inventory: ComposeSourceInventory, deadline: number, effective?: Record<string, unknown>): Promise<{ services?: Record<string, Record<string, unknown>>; fallback?: true }> {
  try {
    const output = (await execFileAsync("docker", [...args.slice(0, -3), "config", "--no-interpolate", "--format", "json"],
      { cwd: root, env: environment, timeout: remainingComposeTime(deadline), maxBuffer: 10 * 1024 * 1024 })).stdout;
    const parsed = JSON.parse(output) as { services?: Record<string, Record<string, unknown>> };
    const raw = parsed.services?.[service];
    if (raw) {
      const inventoryDevices = inventory.deviceCandidates;
      const effectiveDevices = effective?.devices;
      const rawDeviceCount = Array.isArray(raw.devices) ? raw.devices.length : 0;
      const source = Array.isArray(effectiveDevices) && effectiveDevices.length > rawDeviceCount
        ? { ...raw, devices: inventoryDevices } : raw;
      const identityPaths = createScopedPathInterpolator(environment, deadline, new Set());
      parsed.services![service] = await reconcileComposeUniqueResources(source,
        (values) => identityPaths(values, inventory.serviceDirectory, [], inventory.interpolationScopes), effective);
    }
    return parsed;
  } catch {
    // Supported Compose versions may reject valid typed and env_file fields
    // under --no-interpolate. The normal config already succeeded; use the
    // bounded inventory for raw provenance when this diagnostic view fails.
    if (!inventory.service) {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to resolve Compose source provenance for ${service}.`);
    }
    try {
      const identityPaths = createScopedPathInterpolator(environment, deadline, new Set());
      const source = inventory.deviceCandidates.length
        ? { ...inventory.service, devices: inventory.deviceCandidates } : inventory.service;
      const selected = await reconcileComposeUniqueResources(source,
        (values) => identityPaths(values, inventory.serviceDirectory, [], inventory.interpolationScopes), effective);
      return { ...inventory.resources, services: { [service]: selected }, fallback: true };
    } catch {
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to resolve Compose source provenance for ${service}.`);
    }
  }
}

/**
 * Docker DNS names of a Compose service besides its service name, which Docker
 * resolves on every network the service joins.
 */
export interface ComposeServiceDnsNames {
  /** Its container_name and that network's aliases, by effective network name. */
  networks: Record<string, string[]>;
  /** Names its own links, external_links and extra_hosts map inside it, ahead of Docker DNS. */
  overrides: ComposeNameOverride[];
}

/** A name a service maps itself, with the address extra_hosts gives it; a link names a container instead. */
export interface ComposeNameOverride { name: string; address?: string }

/** Each extra_hosts entry: name:address or name=address, or in mapping form a name and its address or addresses. */
function hostMappings(extraHosts: string[] | Record<string, unknown> | undefined): ComposeNameOverride[] {
  if (!Array.isArray(extraHosts)) {
    return Object.entries(extraHosts ?? {}).flatMap(([name, address]) => [address].flat().map((value) => ({ name, address: String(value ?? "") })));
  }
  return extraHosts.map((entry) => {
    const separator = /[:=]/.exec(entry)?.index ?? entry.length;
    return { name: entry.slice(0, separator), address: entry.slice(separator + 1) };
  });
}

/** What effectiveComposeServiceNetworks reports in dnsNames for one effective service. */
function serviceDnsNames(service: { container_name?: string; networks?: Record<string, { aliases?: string[] } | null> | string[]; links?: string[];
  external_links?: string[]; extra_hosts?: string[] | Record<string, unknown> }, networkNames: Record<string, string>): ComposeServiceDnsNames {
  const keyed = Array.isArray(service.networks) ? Object.fromEntries(service.networks.map((key) => [key, null])) : service.networks ?? {};
  const container = service.container_name ? [service.container_name] : [];
  const networks = Object.fromEntries(Object.entries(keyed).map(([key, value]) => [networkNames[key], [...container, ...(value?.aliases ?? [])]]));
  // A plain link (service or service:service) resolves the name Docker DNS resolves already.
  const links = (service.links ?? []).flatMap((link) => {
    const separator = link.indexOf(":");
    const alias = link.slice(separator + 1);
    return separator >= 0 && alias !== link.slice(0, separator) ? [{ name: alias }] : [];
  });
  const external = (service.external_links ?? []).map((link) => ({ name: link.slice(link.indexOf(":") + 1) }));
  return { networks, overrides: [...links, ...external, ...hostMappings(service.extra_hosts)] };
}

/**
 * Read Compose's effective service networks before publishing sibling DNS URLs.
 * With dnsNames, also report the service's other Docker DNS names.
 */
export async function effectiveComposeServiceNetworks(spec: ComposeServiceSpec, root: string, instanceId: string, environment: NodeJS.ProcessEnv,
  deadline = Date.now() + COMPOSE_SOURCE_BUDGET_MS, selectedReferences?: Set<string>, dnsNames?: ComposeServiceDnsNames): Promise<string[]> {
  try {
    const { sourceFile, inventory, interpolation, envFileState } = await selectedComposeSourceState(spec, root, environment, deadline);
    const interpolationValues = interpolation.values;
    const args = ["compose", "-p", composeProjectName(spec.projectName ?? "devfn", instanceId), "-f", sourceFile, "config", "--format", "json"];
    const configuration = await resolvedComposeConfiguration<{
      services?: Record<string, Parameters<typeof serviceDnsNames>[0] & { network_mode?: string }>;
      networks?: Record<string, { name?: string }>;
    }>(args, root, environment, deadline, spec.service);
    const service = configuration.services?.[spec.service];
    if (!service) throw new Error("missing service");
    const rawConfig = await uninterpolatedComposeConfiguration(args, root, environment, spec.service, inventory, deadline);
    const rawFound = rawConfig.services?.[spec.service];
    const rawService = rawFound ? normalizeComposeRawService(rawFound) : undefined;
    if (!rawService) throw new Error("missing service");
    const references = new Set<string>();
    // Older Compose versions resolve env_file values even with
    // --no-interpolate. Inspect the selected source expressions instead so an
    // escaped literal dollar cannot look like an inherited host reference.
    const { environment: _resolvedEnvironment, ...rawWithoutEnvironment } = rawService;
    assertSelectedInterpolation(rawWithoutEnvironment, implicitInterpolationKeys(spec), references,
      interpolationValues, interpolation.unknownValues);
    const sourceEnvironment = inventory.service?.environment;
    const selectedSourceEnvironment = sourceEnvironment && typeof sourceEnvironment === "object" && !Array.isArray(sourceEnvironment)
      ? sourceEnvironment as Record<string, unknown> : {};
    assertSelectedInterpolation(selectedSourceEnvironment, implicitInterpolationKeys(spec), references,
      interpolationValues, interpolation.unknownValues);
    for (const name of envFileState.references) {
      if (implicitInterpolationKeys(spec).has(name)) throw new Error("inherited host value");
      references.add(name);
    }
    assertSelectedInterpolation(selectedComposeResources(rawConfig, service), implicitInterpolationKeys(spec), references,
      interpolationValues, interpolation.unknownValues);
    const active = assertActiveReferences(references, (name) => interpolation.references.get(name), implicitInterpolationKeys(spec));
    for (const name of active) selectedReferences?.add(name);
    const keys = Array.isArray(service.networks) ? service.networks : Object.keys(service.networks ?? {});
    const networkNames = Object.fromEntries(keys.map((key) => [key, configuration.networks?.[key]?.name ?? `${composeProjectName(spec.projectName ?? "devfn", instanceId)}_${key}`]));
    // Its own host mappings apply in any network mode.
    if (dnsNames) Object.assign(dnsNames, serviceDnsNames(service, networkNames));
    // Host/none/container namespace modes have no Compose DNS network. A
    // standalone service may still start; sibling URL wiring will be omitted.
    if (service.network_mode || !keys.length) return [];
    return keys.map((key) => networkNames[key]);
  } catch {
    // Compose output may contain interpolated credentials; never include it in an error.
    throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to verify effective Compose networks for ${spec.service}.`);
  }
}

const DOCKER_ENVIRONMENT_KEYS = ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"] as const;

function persistedDockerEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(DOCKER_ENVIRONMENT_KEYS.flatMap((key) => environment[key] === undefined ? [] : [[key, environment[key]!]]));
}

function directDockerEnvironment(persisted?: Record<string, string>): NodeJS.ProcessEnv {
  const environment = createComposeEnvironment({ adapter: "compose", service: "docker" });
  if (persisted !== undefined) for (const key of DOCKER_ENVIRONMENT_KEYS) delete environment[key];
  return { ...environment, ...(persisted ?? {}) };
}

function supportedComposeVersion(output: string): boolean {
  const match = /(?:^|\D)(\d+)\.(\d+)\.(\d+)(?:\D|$)/.exec(output);
  if (!match) return false;
  const actual = match.slice(1, 4).map(Number);
  for (let index = 0; index < MINIMUM_COMPOSE_VERSION.length; index += 1) {
    if (actual[index] !== MINIMUM_COMPOSE_VERSION[index]) return actual[index] > MINIMUM_COMPOSE_VERSION[index];
  }
  return true;
}

function dockerContainerMissing(error: unknown): boolean {
  const candidate = error as { message?: unknown; stderr?: unknown };
  const stderr = typeof candidate.stderr === "string" ? candidate.stderr : "";
  const message = typeof candidate.message === "string" ? candidate.message : "";
  const detail = `${stderr}\n${message}`;
  return /no such (?:object|container)/i.test(detail);
}

interface EffectivePort { target: number; published?: string | number; host_ip?: string; protocol?: string }

function effectivePortBindings(ports: EffectivePort[]): string[] {
  return ports.map((port) => {
    const published = String(port.published ?? "");
    if (!Number.isInteger(port.target) || port.target < 1 || (published !== "" && !/^\d+(?:-\d+)?$/.test(published))) throw new Error("Compose returned an unsupported published port.");
    return `${port.target}/${port.protocol ?? "tcp"}|${port.host_ip || "0.0.0.0"}|${published}`;
  }).sort(compareCanonicalKeys);
}

function containerPortBindings(value: Record<string, Array<{ HostIp: string; HostPort: string }> | null> | null): string[] {
  return Object.entries(value ?? {}).flatMap(([target, bindings]) => {
    if (!bindings) throw new Error("Docker returned an incomplete port binding.");
    return bindings.map((binding) => `${target}|${binding.HostIp || "0.0.0.0"}|${binding.HostPort}`);
  }).sort(compareCanonicalKeys);
}

function bindingsMatch(expected: string[], observed: string[]): boolean {
  if (expected.length !== observed.length) return false;
  const unmatched = [...observed];
  const bySpecificity = [...expected].sort((left, right) => {
    const score = (item: string) => {
      const value = item.split("|")[2];
      if (value === "" || value === "0") return 2;
      return value.includes("-") ? 1 : 0;
    };
    return score(left) - score(right) || compareCanonicalKeys(left, right);
  });
  for (const binding of bySpecificity) {
    const [target, host, published] = binding.split("|");
    const range = /^(\d+)-(\d+)$/.exec(published);
    const index = unmatched.findIndex((actual) => {
      const [actualTarget, actualHost, actualPort] = actual.split("|");
      if (target !== actualTarget || host !== actualHost || !/^\d+$/.test(actualPort)) return false;
      const port = Number(actualPort);
      return published === "" || published === "0" || (range ? port >= Number(range[1]) && port <= Number(range[2]) : published === actualPort);
    });
    if (index < 0) return false;
    unmatched.splice(index, 1);
  }
  return unmatched.length === 0;
}

export function renderComposeOverride(spec: ComposeServiceSpec, ports: Record<string, number>, hosts: Record<string, string> = {}, protocols: Record<string, "tcp" | "udp"> = {}, metadata?: { instanceId: string; lifecycleName: string }): string {
  const mappings = Object.entries(spec.ports ?? {}).map(([name, internal]) => {
    const host = ports[name];
    if (!host) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Missing allocation ${name} for Compose service ${spec.service}.`);
    return `      - "${hosts[name] ?? "127.0.0.1"}:${host}:${internal}${protocols[name] === "udp" ? "/udp" : ""}"`;
  });
  const logging = spec.secretEnv?.length ? ["    logging:", "      driver: none"] : [];
  const labels = metadata ? ["    labels:", '      devfn.managed: "true"', `      devfn.instance: ${JSON.stringify(metadata.instanceId)}`, `      devfn.lifecycle: ${JSON.stringify(metadata.lifecycleName)}`] : [];
  return ["services:", `  ${spec.service}:`, ...(mappings.length ? ["    ports: !override", ...mappings] : []), ...logging, ...labels, ...(!mappings.length && !logging.length && !labels.length ? ["    {}"] : []), ""].join("\n");
}

export class ComposeController {
  /**
   * launchSettleMs is how long an interrupted launch's container scan waits
   * for Docker to finish requests its killed launcher already sent.
   */
  public constructor(private readonly run = execFileAsync, private readonly launch: GatedCommandRunner = runGatedCommand,
    private readonly launchSettleMs = 1_000) {}

  public async available(cwd?: string, environment?: NodeJS.ProcessEnv): Promise<boolean> {
    try {
      const { stdout, stderr } = await this.run("docker", ["compose", "version", "--short"], { ...(cwd ? { cwd } : {}), ...(environment ? { env: environment } : {}), timeout: 5000 });
      return supportedComposeVersion(`${stdout}${stderr}`);
    } catch { return false; }
  }

  public async start(input: ComposeStartInput): Promise<ManagedComposeService> {
    if (!/^[A-Za-z0-9_.-]+$/.test(input.name) || input.name !== input.name.trim()) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose lifecycle name ${input.name} contains unsupported characters.`);
    const environment = createComposeEnvironment(input.spec, input.environment);
    const dockerEnvironment = persistedDockerEnvironment(environment);
    if (!await this.available(input.root, environment)) throw new ComposeError("DEVFN_COMPOSE_UNAVAILABLE", "Docker Compose 2.24.4 or newer is required.");
    const projectName = composeProjectName(input.spec.projectName ?? "devfn", input.instanceId);
    const sourceFile = await resolveContainedPath(input.root, input.spec.file ?? "compose.yaml", `services.${input.name}.file`);
    const overrideDir = path.join(input.runtimeDir, "compose");
    await mkdir(overrideDir, { recursive: true, mode: 0o700 });
    const overrideFile = await resolveContainedPath(input.runtimeDir, path.join("compose", `${input.name}.override.yaml`), `services.${input.name}`);
    if (input.spec.secretEnv?.length && input.spec.health?.type === "log") throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose service ${input.name} cannot use log readiness while secret-bearing logs are disabled.`);
    await writeFile(overrideFile, renderComposeOverride(input.spec, input.ports, input.portHosts, input.portProtocols, { instanceId: input.instanceId, lifecycleName: input.name }), { encoding: "utf8", mode: 0o600 });
    const files = [sourceFile, overrideFile];
    const baseArgs = ["compose", "-p", projectName, ...files.flatMap((file) => ["-f", file])];
    const before = await this.containerIds(baseArgs, input.spec.service, input.root, environment, true);
    const beforeRunning = await this.containerIds(baseArgs, input.spec.service, input.root, environment, false);
    let reclaimManaged = false;
    if (before.length > 0) {
      try {
        const labels = (await this.run("docker", ["inspect", "--format", "{{ index .Config.Labels \"devfn.managed\" }}\t{{ index .Config.Labels \"devfn.instance\" }}\t{{ index .Config.Labels \"devfn.lifecycle\" }}", ...before], { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout;
        const ownership = lifecycleOwnership(labels, before.length, input.instanceId, input.name);
        if (!ownership) throw new Error("Docker returned incomplete ownership labels.");
        if (ownership.includes("other")) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose service ${input.name} contains containers managed by another DevFn lifecycle; refusing to mutate them.`);
        reclaimManaged = ownership.every((owner) => owner === "current");
      } catch (error) {
        if (error instanceof ComposeError) throw error;
        throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to inspect ownership for pre-existing Compose service ${input.name}.`, { cause: error instanceof Error ? error.message : String(error) });
      }
    }
    const preservePreExisting = before.length > 0 && !reclaimManaged;
    const preExistingIds = new Set(before);
    const previouslyRunning = new Set(beforeRunning);
    if (preservePreExisting) {
      try {
        const configuration = JSON.parse((await this.run("docker", [...baseArgs, "config", "--format", "json"], { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 10 * 1024 * 1024 })).stdout) as { services?: Record<string, { environment?: Record<string, string>; ports?: EffectivePort[] }> };
        const serviceConfiguration = configuration.services?.[input.spec.service];
        if (!serviceConfiguration) throw new Error("Compose did not return the selected service.");
        const expected = serviceConfiguration.environment ?? {};
        if (typeof expected !== "object" || Array.isArray(expected)) throw new Error("Compose returned a malformed service environment.");
        const actualRows = (await this.run("docker", ["inspect", "--format", "{{json .Config.Env}}", ...before], { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 10 * 1024 * 1024 })).stdout.trim().split("\n");
        if (actualRows.length !== before.length) throw new Error("Docker returned incomplete container environments.");
        for (const [index, row] of actualRows.entries()) {
          const actual = Object.fromEntries((JSON.parse(row) as string[]).map((entry) => {
            const separator = entry.indexOf("=");
            if (separator < 0) throw new Error("Docker returned a malformed container environment.");
            return [entry.slice(0, separator), entry.slice(separator + 1)];
          }));
          const extraKeys = Object.keys(actual).filter((key) => !Object.hasOwn(expected, key));
          if (Object.entries(expected).some(([key, value]) => actual[key] !== value) || extraKeys.some((key) => key.startsWith("DEVFN_"))) {
            throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Pre-existing Compose service ${input.name} has a stale startup environment; refusing to reuse it.`);
          }
          if (extraKeys.length) {
            // Image defaults appear in Config.Env even when Compose does not set them.
            // A removed profile or service literal is safe only if it equals that default.
            const imageId = (await this.run("docker", ["inspect", "--format", "{{.Image}}", before[index]], { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.trim();
            if (!imageId) throw new Error("Docker returned no container image ID.");
            const imageRows = JSON.parse((await this.run("docker", ["image", "inspect", "--format", "{{json .Config.Env}}", imageId], { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout) as string[] | null;
            const imageDefaults = Object.fromEntries((imageRows ?? []).map((entry) => {
              const separator = entry.indexOf("=");
              if (separator < 0) throw new Error("Docker returned a malformed image environment.");
              return [entry.slice(0, separator), entry.slice(separator + 1)];
            }));
            if (extraKeys.some((key) => actual[key] !== imageDefaults[key])) {
              throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Pre-existing Compose service ${input.name} has a stale startup environment; refusing to reuse it.`);
            }
          }
        }
      } catch (error) {
        if (error instanceof ComposeError) throw error;
        throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to verify pre-existing Compose service ${input.name} environment.`);
      }
    }
    if (preservePreExisting) {
      try {
        // Compose's persisted service hash covers effective command, ports,
        // image and other startup settings that --no-recreate would retain.
        const hashOutput = (await this.run("docker", ["compose", "-p", projectName, "-f", sourceFile, "config", "--hash", input.spec.service],
          { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.trim();
        const expectedHash = /^\S+ ([a-f0-9]{64})$/.exec(hashOutput)?.[1];
        if (!expectedHash || !hashOutput.startsWith(`${input.spec.service} `)) throw new Error("incomplete Compose service hash");
        const actualRows = (await this.run("docker", ["inspect", "--format", '{{ index .Config.Labels "com.docker.compose.config-hash" }}', ...before],
          { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.trim().split("\n");
        if (actualRows.length !== before.length) throw new Error("incomplete container config hashes");
        if (actualRows.some((row) => row !== expectedHash)) {
          throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Pre-existing Compose service ${input.name} has a stale startup configuration; refusing to reuse it.`);
        }
        const configuration = JSON.parse((await this.run("docker", [...baseArgs, "config", "--format", "json"],
          { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 10 * 1024 * 1024 })).stdout) as { services?: Record<string, { ports?: EffectivePort[] }> };
        const service = configuration.services?.[input.spec.service];
        if (!service || (service.ports !== undefined && !Array.isArray(service.ports))) throw new Error("incomplete effective service ports");
        const expectedPorts = effectivePortBindings(service.ports ?? []);
        const portRows = (await this.run("docker", ["inspect", "--format", "{{json .HostConfig.PortBindings}}", ...before],
          { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.trim().split("\n");
        if (portRows.length !== before.length || portRows.some((row) => !bindingsMatch(expectedPorts, containerPortBindings(JSON.parse(row))))) {
          throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Pre-existing Compose service ${input.name} has stale published ports; refusing to reuse it.`);
        }
      } catch (error) {
        if (error instanceof ComposeError) throw error;
        throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to verify pre-existing Compose service ${input.name} configuration.`);
      }
    }
    if (input.spec.secretEnv?.length && before.length) {
      try {
        const drivers = (await this.run("docker", ["inspect", "--format", "{{.HostConfig.LogConfig.Type}}", ...before], { cwd: input.root, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.split(/\s+/).filter(Boolean);
        if (drivers.some((driver) => driver !== "none")) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Pre-existing Compose service ${input.name} persists logs; refusing to expose secret-bearing output.`);
      } catch (error) {
        if (error instanceof ComposeError) throw error;
        throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to inspect pre-existing Compose service ${input.name}.`, { cause: error instanceof Error ? error.message : String(error) });
      }
    }
    let containerIds: string[] = [];
    const startedAt = new Date().toISOString();
    const launch: ComposeLaunch = { name: input.name, projectName, composeService: input.spec.service, preExisting: preservePreExisting,
      existingContainerIds: before, runningContainerIds: beforeRunning, dockerEnvironment };
    const abortedStart = () => new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose service ${input.name} was not started: the start was aborted.`);
    if (input.signal?.aborted) throw abortedStart();
    await input.onLaunch?.(launch);
    // The journal write is asynchronous: a cancel that landed during it must not reach `docker compose up`.
    if (input.signal?.aborted) throw abortedStart();
    try {
      // Only this command creates or starts containers. It outlives DevFn, so
      // it runs only after its launcher identity is journaled.
      await this.launch("docker", [...baseArgs, "up", "-d", ...(preservePreExisting ? ["--no-recreate"] : []), "--no-deps", input.spec.service], { cwd: input.root, env: environment, timeout: 120_000, maxBuffer: 10 * 1024 * 1024,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.spec.secretEnv?.length ? { redactKeys: input.spec.secretEnv } : {}),
        onLaunched: async (launcher) => { await input.onLaunch?.({ ...launch, launcher }); } });
      containerIds = await this.containerIds(baseArgs, input.spec.service, input.root, environment, true);
      if (containerIds.length === 0) throw new Error("Compose returned no container IDs.");
      const startedContainerIds = preservePreExisting ? containerIds.filter((id) => preExistingIds.has(id) && !previouslyRunning.has(id)) : containerIds;
      const createdContainerIds = preservePreExisting ? containerIds.filter((id) => !preExistingIds.has(id)) : containerIds;
      const managed = { name: input.name, composeService: input.spec.service, projectName, files, containerIds, preExisting: preservePreExisting, wasRunning: preservePreExisting && startedContainerIds.length === 0, startedContainerIds, createdContainerIds, startedAt, logsDisabled: Boolean(input.spec.secretEnv?.length), dockerEnvironment, composeCwd: input.root };
      await input.onStarted?.(managed);
      await waitForReadiness({
        ...(input.signal ? { signal: input.signal } : {}), health: input.spec.health, ports: input.ports, logPath: overrideFile, cwd: input.root,
        environment: input.readinessEnvironment ? createComposeReadinessEnvironment(input.spec, input.readinessEnvironment) : environment,
        isAlive: async () => await this.status(managed) === "running",
        readLog: async () => await this.logs(managed, 1000, managed.startedAt),
      });
      return managed;
    } catch (error) {
      const cleanupIds = containerIds.length ? containerIds : (preservePreExisting ? before : []);
      const startedContainerIds = preservePreExisting ? cleanupIds.filter((id) => preExistingIds.has(id) && !previouslyRunning.has(id)) : cleanupIds;
      const createdContainerIds = preservePreExisting ? cleanupIds.filter((id) => !preExistingIds.has(id)) : cleanupIds;
      const failed = { name: input.name, composeService: input.spec.service, projectName, files, containerIds: cleanupIds, preExisting: preservePreExisting, wasRunning: preservePreExisting && startedContainerIds.length === 0, startedContainerIds, createdContainerIds, startedAt, dockerEnvironment, composeCwd: input.root };
      let cleanupError: unknown;
      try {
        if (cleanupIds.length) await this.stop(failed);
        else await this.stopWithCompose(failed, input.root, environment);
      } catch (cleanupFailure) {
        cleanupError = cleanupFailure;
        if (cleanupIds.length === 0) {
          try { await input.onStarted?.(failed); }
          catch (journalFailure) {
            throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to start Compose service ${input.name}.`, {
              cause: error instanceof Error ? error.message : String(error),
              cleanupCause: cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure),
              journalCause: journalFailure instanceof Error ? journalFailure.message : String(journalFailure),
            });
          }
        }
      }
      throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to start Compose service ${input.name}.`, {
        cause: error instanceof Error ? error.message : String(error),
        ...(cleanupError === undefined ? {} : { cleanupCause: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) }),
      });
    }
  }

  /**
   * Prepare a finite Compose task: a one-off `docker compose run --rm` of
   * the service, without its dependencies or published ports, labeled for
   * this lifecycle like a started service. The caller runs the command
   * through a gated launcher whose identity it journals with the returned
   * launch, so stopLaunch can find a container the run left behind.
   */
  public async prepareTask(input: Omit<ComposeStartInput, "ports" | "portHosts" | "portProtocols" | "readinessEnvironment" | "onLaunch" | "onStarted"> & { attempt: string }):
    Promise<{ command: string[]; environment: NodeJS.ProcessEnv; launch: ComposeLaunch }> {
    if (!/^[A-Za-z0-9_.-]+$/.test(input.name) || input.name !== input.name.trim()) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose lifecycle name ${input.name} contains unsupported characters.`);
    if (!/^[A-Za-z0-9_.-]+$/.test(input.attempt)) throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Compose task attempt ${input.attempt} contains unsupported characters.`);
    const environment = createComposeEnvironment(input.spec, input.environment);
    if (!await this.available(input.root, environment)) throw new ComposeError("DEVFN_COMPOSE_UNAVAILABLE", "Docker Compose 2.24.4 or newer is required.");
    const projectName = composeProjectName(input.spec.projectName ?? "devfn", input.instanceId);
    const sourceFile = await resolveContainedPath(input.root, input.spec.file ?? "compose.yaml", `services.${input.name}.file`);
    await mkdir(path.join(input.runtimeDir, "compose"), { recursive: true, mode: 0o700 });
    const overrideFile = await resolveContainedPath(input.runtimeDir, path.join("compose", `${input.name}.override.yaml`), `services.${input.name}`);
    await writeFile(overrideFile, renderComposeOverride({ ...input.spec, ports: {} }, {}, {}, {}, { instanceId: input.instanceId, lifecycleName: input.name }), { encoding: "utf8", mode: 0o600 });
    return {
      command: ["docker", "compose", "-p", projectName, "-f", sourceFile, "-f", overrideFile, "run", "--rm", "--no-deps", "-T", "--label", `devfn.task-attempt=${input.attempt}`, input.spec.service],
      environment,
      // A one-off container is always new, so every container of this lifecycle and service carrying the attempt's label is the run's own;
      // another attempt's one-off of the same project and service (from another scope) is never matched.
      launch: { name: input.name, projectName, composeService: input.spec.service, preExisting: false, existingContainerIds: [], runningContainerIds: [],
        dockerEnvironment: persistedDockerEnvironment(environment), taskAttempt: input.attempt },
    };
  }

  private async containerIds(baseArgs: string[], service: string, cwd: string, environment: NodeJS.ProcessEnv, all = false): Promise<string[]> {
    try { return (await this.run("docker", [...baseArgs, "ps", ...(all ? ["-a"] : []), "-q", service], { cwd, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.split(/\s+/).filter(Boolean); }
    catch (error) { throw new ComposeError("DEVFN_COMPOSE_START_FAILED", `Unable to query Compose service ${service}.`, { cause: error instanceof Error ? error.message : String(error) }); }
  }

  private async stopWithCompose(service: ManagedComposeService, cwd: string, environment: NodeJS.ProcessEnv): Promise<void> {
    if (service.preExisting) return;
    const baseArgs = ["compose", "-p", service.projectName, ...service.files.flatMap((file) => ["-f", file])];
    await this.run("docker", [...baseArgs, "stop", service.composeService], { cwd, env: environment, timeout: 30_000, maxBuffer: 1024 * 1024 });
    if (!service.preExisting) await this.run("docker", [...baseArgs, "rm", "-f", service.composeService], { cwd, env: environment, timeout: 30_000, maxBuffer: 1024 * 1024 });
  }

  private async applyContainerAction(action: string[], ids: string[], environment: NodeJS.ProcessEnv): Promise<void> {
    if (ids.length === 0) return;
    const options = { env: environment, timeout: 30_000, maxBuffer: 1024 * 1024 };
    try { await this.run("docker", [...action, ...ids], options); }
    catch (error) {
      if (!dockerContainerMissing(error)) throw error;
      for (const id of ids) {
        try { await this.run("docker", [...action, id], options); }
        catch (retryError) { if (!dockerContainerMissing(retryError)) throw retryError; }
      }
    }
  }

  public async stop(service: ManagedComposeService): Promise<void> {
    const startedContainerIds = service.preExisting ? (service.startedContainerIds ?? (service.wasRunning ? [] : service.containerIds)) : service.containerIds;
    const createdContainerIds = service.preExisting ? (service.createdContainerIds ?? []) : service.containerIds;
    const stopIds = [...new Set([...startedContainerIds, ...createdContainerIds])];
    try {
      const environment = directDockerEnvironment(service.dockerEnvironment);
      if (stopIds.length === 0) {
        if (!service.preExisting && service.composeCwd) await this.stopWithCompose(service, service.composeCwd, environment);
        return;
      }
      await this.applyContainerAction(["stop"], stopIds, environment);
      await this.applyContainerAction(["rm", "-f"], createdContainerIds, environment);
    } catch (error) {
      throw new ComposeError("DEVFN_COMPOSE_STOP_FAILED", `Unable to stop Compose service ${service.name}.`, { cause: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Stop what an interrupted launch may have created or started, found by its
   * Compose project and service labels: containers it created carry its
   * DevFn lifecycle label, so a sibling lifecycle's containers are never
   * matched. Containers that ran before the launch are left running, as a
   * recorded launch would leave them. The label scan is conclusive only once
   * nothing more can be created: a recorded launcher must be stopped by its
   * verified identity and every process it started gone; an unrecorded
   * launcher never ran. Docker may still finish a create or start request a
   * killed launcher already sent, even for a container an earlier pass
   * stopped, so every pass re-reads the state of every matching container and
   * the launch resolves only after a settle period in which none it created
   * remains and none it started is running.
   */
  public async stopLaunch(launch: ComposeLaunch): Promise<void> {
    if (launch.launcher) {
      try { await stopGatedLauncher(launch.launcher); }
      catch (error) {
        throw new ComposeError("DEVFN_COMPOSE_STOP_FAILED", `The interrupted launch of Compose service ${launch.name} (launcher process group ${launch.launcher.pid}) may still create or start containers; stop what remains of it, then rerun devfn down.`,
          { cause: error instanceof Error ? error.message : String(error) });
      }
    }
    const existing = new Set(launch.existingContainerIds);
    const running = new Set(launch.runningContainerIds);
    for (let pass = 0; pass < LAUNCH_SCAN_PASSES; pass += 1) {
      const scanned = await this.launchContainers(launch);
      const created = scanned.filter(({ id, lifecycle }) => lifecycle === launch.name && !existing.has(id)).map(({ id }) => id);
      const started = launch.preExisting ? scanned.filter(({ id, state }) => existing.has(id) && !running.has(id) && !STOPPED_CONTAINER_STATES.has(state)).map(({ id }) => id)
        : scanned.filter(({ lifecycle }) => lifecycle === launch.name).map(({ id }) => id);
      if (pass > 0 && created.length === 0 && started.length === 0) return;
      await this.stop({
        name: launch.name, composeService: launch.composeService, projectName: launch.projectName, files: [], containerIds: [...new Set([...started, ...created])],
        preExisting: launch.preExisting, wasRunning: false, startedAt: new Date(0).toISOString(),
        startedContainerIds: started, createdContainerIds: launch.preExisting ? created : started,
        ...(launch.dockerEnvironment !== undefined ? { dockerEnvironment: launch.dockerEnvironment } : {}),
      });
      await delay(this.launchSettleMs);
    }
    throw new ComposeError("DEVFN_COMPOSE_STOP_FAILED", `Containers of the interrupted launch of Compose service ${launch.name} kept appearing or starting; stop what creates or starts them, then rerun devfn down.`);
  }

  private async launchContainers(launch: ComposeLaunch): Promise<Array<{ id: string; lifecycle: string; state: string }>> {
    try {
      const { stdout } = await this.run("docker", ["ps", "-a", "--no-trunc", "--filter", `label=com.docker.compose.project=${launch.projectName}`,
        "--filter", `label=com.docker.compose.service=${launch.composeService}`, ...(launch.taskAttempt ? ["--filter", `label=devfn.task-attempt=${launch.taskAttempt}`] : []),
        "--format", '{{.ID}}\t{{.Label "devfn.lifecycle"}}\t{{.State}}'],
      { env: directDockerEnvironment(launch.dockerEnvironment), timeout: 10_000, maxBuffer: 1024 * 1024 });
      return stdout.split("\n").filter((line) => line.trim()).map((line) => {
        const [id, lifecycle = "", state = ""] = line.split("\t");
        return { id: id.trim(), lifecycle: lifecycle.trim(), state: state.trim() };
      });
    } catch (error) {
      throw new ComposeError("DEVFN_COMPOSE_STOP_FAILED", `Unable to find what the interrupted launch of Compose service ${launch.name} started.`, { cause: error instanceof Error ? error.message : String(error) });
    }
  }

  public async logs(service: ManagedComposeService, tail: number | null = 200, since?: string): Promise<string> {
    if (service.logsDisabled) return "";
    const environment = directDockerEnvironment(service.dockerEnvironment);
    const outputs = await Promise.all(service.containerIds.map(async (id) => {
      const { stdout, stderr } = await this.run("docker", ["logs", ...(since ? ["--since", since] : []), ...(tail === null ? [] : ["--tail", String(tail)]), id], { env: environment, timeout: 10_000, maxBuffer: 10 * 1024 * 1024 });
      return `${stdout}${stderr}`;
    }));
    return outputs.join("\n");
  }

  public async status(service: ManagedComposeService): Promise<"running" | "stopped"> {
    if (service.containerIds.length === 0) return "stopped";
    try {
      const { stdout } = await this.run("docker", ["inspect", "--format", "{{.State.Running}}", ...service.containerIds], { env: directDockerEnvironment(service.dockerEnvironment), timeout: 10_000, maxBuffer: 1024 * 1024 });
      return stdout.split(/\s+/).filter(Boolean).every((value) => value === "true") ? "running" : "stopped";
    } catch { return "stopped"; }
  }
}
