import path from "node:path";

import type {
  ComposeServiceSpec,
  DevFnConfig,
  DevFnPolicy,
  EnvironmentOutput,
  HealthCheck,
  HostnameSpec,
  RouteHealthCheck,
  PortPolicyEntry,
  PortSpec,
  ProcessSpec,
  ProfileSpec,
  ProfileTunnelSpec,
  ResourceKind,
  ResourceNamespaceSpec,
  ResourceScope,
  ResourceSpec,
  ResourceTargetSpec,
  RuntimePrerequisite,
  TaskSpec,
} from "./types.js";
import { DevFnConfigError } from "./errors.js";
import { isCredentialKey } from "./credentials.js";

type RecordValue = Record<string, unknown>;

function fail(message: string, field?: string): never {
  throw new DevFnConfigError("DEVFN_CONFIG_INVALID", message, field);
}

function record(value: unknown, field: string): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${field} must be an object.`, field);
  return value as RecordValue;
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${field} must be a non-empty string.`, field);
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : string(value, field);
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(`${field} must be a boolean.`, field);
  return value;
}

function stringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail(`${field} must be an array.`, field);
  return value.map((item, index) => string(item, `${field}[${index}]`));
}

function stringMap(value: unknown, field: string, allowHost = false): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const seen = new Set<string>();
  return Object.fromEntries(Object.entries(record(value, field)).map(([key, item]) => {
    environmentKey(key, `${field}.${key}`, allowHost);
    if (seen.has(key.toUpperCase())) fail(`${field} has colliding environment keys for ${key}.`, `${field}.${key}`);
    seen.add(key.toUpperCase());
    return [key, string(item, `${field}.${key}`)];
  }));
}

function environmentKey(key: string, field: string, allowHost = false): void {
  if (!/^[A-Za-z_]\w*$/.test(key)) fail(`${field} must be an environment variable name.`, field);
  if (["__proto__", "constructor", "prototype"].includes(key)) fail(`${field} is not a supported environment key.`, field);
  if (key.toUpperCase().startsWith("DEVFN_") || (!allowHost && key.toUpperCase() === "HOST")) fail(`${field} is reserved for DevFn startup.`, field);
}

function integer(value: unknown, field: string, min = 1, max = 65535): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    fail(`${field} must be an integer between ${min} and ${max}.`, field);
  }
  return value as number;
}

function range(value: unknown, field: string): [number, number] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length !== 2) fail(`${field} must be a two-item port range.`, field);
  const start = integer(value[0], `${field}[0]`);
  const end = integer(value[1], `${field}[1]`);
  if (start > end) fail(`${field} must be ascending.`, field);
  return [start, end];
}

function relativePath(value: unknown, field: string): string {
  const result = string(value, field);
  if (path.isAbsolute(result) || result.split(/[\\/]+/).includes("..")) {
    throw new DevFnConfigError("DEVFN_CONFIG_PATH_ESCAPE", `${field} must stay inside the repository.`, field);
  }
  return result;
}

function healthTimeout(input: RecordValue, field: string): { timeoutMs?: number } {
  const timeoutMs = input.timeoutMs === undefined ? undefined : integer(input.timeoutMs, `${field}.timeoutMs`, 1, 3_600_000);
  return timeoutMs === undefined ? {} : { timeoutMs };
}

function httpHealth(input: RecordValue, field: string): HealthCheck {
  if (input.url === undefined && input.port === undefined) fail(`${field} requires url or port.`, field);
  const url = optionalString(input.url, `${field}.url`);
  const port = optionalString(input.port, `${field}.port`);
  const healthPath = optionalString(input.path, `${field}.path`);
  return { type: "http", ...(url ? { url } : {}), ...(port ? { port } : {}), ...(healthPath ? { path: healthPath } : {}), ...(input.expectedStatus === undefined ? {} : { expectedStatus: integer(input.expectedStatus, `${field}.expectedStatus`, 100, 599) }), ...healthTimeout(input, field) };
}

function commandHealth(input: RecordValue, field: string): HealthCheck {
  const command = stringArray(input.command, `${field}.command`);
  if (!command?.length) fail(`${field}.command cannot be empty.`, `${field}.command`);
  return { type: "command", command, ...healthTimeout(input, field) };
}

function health(value: unknown, field: string): HealthCheck | undefined {
  if (value === undefined) return undefined;
  const input = record(value, field);
  switch (string(input.type, `${field}.type`)) {
    case "http": return httpHealth(input, field);
    case "tcp": return { type: "tcp", port: string(input.port, `${field}.port`), ...healthTimeout(input, field) };
    case "command": return commandHealth(input, field);
    case "log": return { type: "log", pattern: string(input.pattern, `${field}.pattern`), ...healthTimeout(input, field) };
    default: return fail(`${field}.type is unsupported.`, `${field}.type`);
  }
}

function portSpec(value: unknown, field: string): PortSpec {
  const input = record(value, field);
  const preferred = input.preferred === undefined ? undefined : integer(input.preferred, `${field}.preferred`);
  const configuredRange = range(input.range, `${field}.range`);
  const ephemeral = optionalBoolean(input.ephemeral, `${field}.ephemeral`) ?? false;
  const exact = optionalBoolean(input.exact, `${field}.exact`) ?? false;
  const block = optionalString(input.block, `${field}.block`);
  if (exact && preferred === undefined) fail(`${field}.preferred is required when exact is true.`, field);
  if (ephemeral && (preferred !== undefined || configuredRange !== undefined || exact || block !== undefined)) {
    fail(`${field} ephemeral ports cannot also be preferred, ranged, exact, or part of a block.`, field);
  }
  const protocol = input.protocol === undefined ? "tcp" : string(input.protocol, `${field}.protocol`);
  if (protocol !== "tcp" && protocol !== "udp") fail(`${field}.protocol must be tcp or udp.`, `${field}.protocol`);
  const exposure = input.exposure === undefined ? "loopback" : string(input.exposure, `${field}.exposure`);
  if (exposure !== "loopback" && exposure !== "public") fail(`${field}.exposure must be loopback or public.`, `${field}.exposure`);
  return {
    protocol,
    exposure,
    ...(preferred === undefined ? {} : { preferred }),
    ...(configuredRange === undefined ? {} : { range: configuredRange }),
    ...(exact ? { exact } : {}),
    ...(ephemeral ? { ephemeral } : {}),
    ...(input.internal === undefined ? {} : { internal: integer(input.internal, `${field}.internal`) }),
    ...(block ? { block } : {}),
    ...(optionalString(input.env, `${field}.env`) ? { env: optionalString(input.env, `${field}.env`) } : {}),
  };
}

function assertUniqueEnvironmentKeys(keys: string[] | undefined, field: string): void {
  const seen = new Set<string>();
  for (const key of keys ?? []) {
    const folded = key.toUpperCase();
    if (seen.has(folded)) fail(`${field} has colliding environment keys for ${key}.`, field);
    seen.add(folded);
  }
}

function assertSecretEnvironmentChannels(env: Record<string, string> | undefined, envAllowlist: string[] | undefined,
  secretEnv: string[] | undefined, field: string): void {
  for (const key of Object.keys(env ?? {})) if (isCredentialKey(key)) fail(`${field}.env.${key} must not contain a literal secret; inherit it through envAllowlist and declare it in secretEnv.`, `${field}.env.${key}`);
  for (const key of secretEnv ?? []) if (!envAllowlist?.includes(key)) fail(`${field}.secretEnv contains ${key}, which is not present in envAllowlist.`, `${field}.secretEnv`);
  for (const key of envAllowlist ?? []) if (isCredentialKey(key) && !secretEnv?.includes(key)) fail(`${field}.envAllowlist contains sensitive key ${key}; declare it in secretEnv for log redaction.`, `${field}.envAllowlist`);
}

function environmentFields(input: RecordValue, field: string, allowHost = false): Pick<ProcessSpec, "env" | "envAllowlist" | "secretEnv"> {
  const env = stringMap(input.env, `${field}.env`, allowHost);
  const envAllowlist = stringArray(input.envAllowlist, `${field}.envAllowlist`);
  const secretEnv = stringArray(input.secretEnv, `${field}.secretEnv`);
  assertUniqueEnvironmentKeys(envAllowlist, `${field}.envAllowlist`);
  assertUniqueEnvironmentKeys(secretEnv, `${field}.secretEnv`);
  for (const key of envAllowlist ?? []) environmentKey(key, `${field}.envAllowlist`, allowHost);
  for (const key of secretEnv ?? []) environmentKey(key, `${field}.secretEnv`, allowHost);
  assertSecretEnvironmentChannels(env, envAllowlist, secretEnv, field);
  return { ...(env ? { env } : {}), ...(envAllowlist ? { envAllowlist } : {}), ...(secretEnv ? { secretEnv } : {}) };
}

function taskSpec(value: unknown, field: string): TaskSpec | undefined {
  if (value === undefined) return undefined;
  const input = record(value, field);
  const rerun = input.rerun === undefined ? "on-change" : string(input.rerun, `${field}.rerun`);
  if (rerun !== "on-change" && rerun !== "always" && rerun !== "once") fail(`${field}.rerun must be on-change, always or once.`, `${field}.rerun`);
  const idempotent = optionalBoolean(input.idempotent, `${field}.idempotent`) ?? false;
  const retries = input.retries === undefined ? 0 : integer(input.retries, `${field}.retries`, 0, 5);
  if (rerun === "always" && !idempotent) fail(`${field}.rerun always requires idempotent: true.`, `${field}.rerun`);
  if (retries > 0 && !idempotent) fail(`${field}.retries requires idempotent: true; a non-idempotent task is never repeated automatically.`, `${field}.retries`);
  const inputs = uniqueNames(input.inputs, `${field}.inputs`)?.map((item, index) => relativePath(item, `${field}.inputs[${index}]`));
  return {
    rerun, idempotent, retries,
    timeoutMs: input.timeoutMs === undefined ? 600_000 : integer(input.timeoutMs, `${field}.timeoutMs`, 1, 86_400_000),
    ...(inputs ? { inputs } : {}),
  };
}

/** A task serves nothing: no ports, readiness probe or persistence, and never public. */
function assertFiniteTask(input: RecordValue, field: string, keys: readonly string[]): void {
  for (const key of keys) if (input[key] !== undefined) fail(`${field}.${key} cannot be declared by a task; a task is ready when it exits successfully.`, `${field}.${key}`);
}

/**
 * Adapters whose tools keep build output, caches or local state at fixed
 * checkout paths, which every runtime of the checkout would share: a named
 * runtime starts them only with an explicit `artifacts` choice.
 */
export const CHECKOUT_STATE_ADAPTERS: ReadonlySet<string> = new Set(["wrangler", "xcode", "extfn"]);
const ARTIFACT_DIRECTORY_HINTS: Readonly<Record<string, string>> = {
  wrangler: "for example --persist-to",
  xcode: "for example -derivedDataPath",
  extfn: "extfn dev has no output-directory option and writes dist/<target>-dev; declare artifacts \"shared\" unless the command passes the directory",
};

function processSpec(value: unknown, field: string): ProcessSpec {
  const input = record(value, field);
  const adapter = string(input.adapter, `${field}.adapter`) as ProcessSpec["adapter"];
  if (!["command", "npm", "pnpm", "turbo", "wrangler", "xcode", "extfn"].includes(adapter)) {
    fail(`${field}.adapter is unsupported.`, `${field}.adapter`);
  }
  const command = stringArray(input.command, `${field}.command`);
  const script = optionalString(input.script, `${field}.script`);
  if (adapter === "command" && !command?.length) fail(`${field}.command is required for command adapters.`, field);
  if ((adapter === "npm" || adapter === "pnpm") && !script) fail(`${field}.script is required for ${adapter}.`, field);
  const exposure = input.exposure === undefined ? "local" : string(input.exposure, `${field}.exposure`);
  if (exposure !== "local" && exposure !== "public") fail(`${field}.exposure must be local or public.`, `${field}.exposure`);
  const ports = stringArray(input.ports, `${field}.ports`);
  const dependsOn = stringArray(input.dependsOn, `${field}.dependsOn`);
  const resources = uniqueNames(input.resources, `${field}.resources`);
  const parsedHealth = health(input.health, `${field}.health`);
  const task = taskSpec(input.task, `${field}.task`);
  if (task) assertFiniteTask(input, field, ["ports", "health"]);
  const artifacts = optionalString(input.artifacts, `${field}.artifacts`);
  if (artifacts !== undefined && artifacts !== "runtime" && artifacts !== "shared") fail(`${field}.artifacts must be runtime or shared.`, `${field}.artifacts`);
  // DevFn never rewrites adapter flags: a per-runtime directory isolates these adapters only when their command passes it.
  if (artifacts === "runtime" && CHECKOUT_STATE_ADAPTERS.has(adapter) && !command?.some((part) => part.includes("{{env.DEVFN_ARTIFACT_DIR}}"))) {
    fail(`${field}.artifacts "runtime" requires its ${adapter} command to pass {{env.DEVFN_ARTIFACT_DIR}} (${ARTIFACT_DIRECTORY_HINTS[adapter]}).`, `${field}.artifacts`);
  }
  if (task && exposure === "public") fail(`${field}.exposure cannot be public for a task; a task serves nothing.`, `${field}.exposure`);
  return {
    adapter,
    exposure,
    ...(command ? { command } : {}),
    ...(script ? { script } : {}),
    ...(input.cwd === undefined ? {} : { cwd: relativePath(input.cwd, `${field}.cwd`) }),
    ...environmentFields(input, field, exposure === "public"),
    ...(ports ? { ports } : {}),
    ...(dependsOn ? { dependsOn } : {}),
    ...(resources ? { resources } : {}),
    ...(parsedHealth ? { health: parsedHealth } : {}),
    ...(input.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: integer(input.shutdownTimeoutMs, `${field}.shutdownTimeoutMs`, 1, 3_600_000) }),
    ...(task ? { task } : {}),
    ...(artifacts ? { artifacts } : {}),
  };
}

function serviceSpec(value: unknown, field: string): ComposeServiceSpec {
  const input = record(value, field);
  if (input.adapter !== "compose") fail(`${field}.adapter must be compose.`, `${field}.adapter`);
  const ports = input.ports === undefined ? undefined : Object.fromEntries(
    Object.entries(record(input.ports, `${field}.ports`)).map(([name, internal]) => [name, integer(internal, `${field}.ports.${name}`)]),
  );
  const dependsOn = stringArray(input.dependsOn, `${field}.dependsOn`);
  const resources = uniqueNames(input.resources, `${field}.resources`);
  const parsedHealth = health(input.health, `${field}.health`);
  const task = taskSpec(input.task, `${field}.task`);
  if (task) assertFiniteTask(input, field, ["ports", "health", "persistent"]);
  return {
    adapter: "compose",
    service: string(input.service, `${field}.service`),
    ...(input.file === undefined ? {} : { file: relativePath(input.file, `${field}.file`) }),
    ...(optionalString(input.projectName, `${field}.projectName`) ? { projectName: optionalString(input.projectName, `${field}.projectName`) } : {}),
    ...(ports ? { ports } : {}),
    ...(dependsOn ? { dependsOn } : {}),
    ...(resources ? { resources } : {}),
    ...(parsedHealth ? { health: parsedHealth } : {}),
    ...(input.persistent === undefined ? {} : { persistent: input.persistent === true }),
    ...environmentFields(input, field, true),
    ...(task ? { task } : {}),
  };
}

function profileSpec(value: unknown, field: string): ProfileSpec {
  const input = record(value, field);
  const environment = stringMap(input.environment, `${field}.environment`);
  const proxy = optionalBoolean(input.proxy, `${field}.proxy`);
  for (const key of Object.keys(environment ?? {})) if (isCredentialKey(key)) fail(`${field}.environment.${key} must not contain a secret. Use process envAllowlist and secretEnv.`, `${field}.environment.${key}`);
  const tunnel = input.tunnel === undefined ? undefined : profileTunnelSpec(input.tunnel, `${field}.tunnel`);
  const resources = input.resources === undefined ? undefined : Object.fromEntries(Object.entries(record(input.resources, `${field}.resources`))
    .map(([name, target]) => [name, string(target, `${field}.resources.${name}`)]));
  return {
    ...(stringArray(input.processes, `${field}.processes`) ? { processes: stringArray(input.processes, `${field}.processes`) } : {}),
    ...(stringArray(input.services, `${field}.services`) ? { services: stringArray(input.services, `${field}.services`) } : {}),
    ...(environment ? { environment } : {}),
    ...(proxy === undefined ? {} : { proxy }),
    ...(tunnel ? { tunnel } : {}),
    ...(resources ? { resources } : {}),
  };
}

function profileTunnelSpec(value: unknown, field: string): ProfileTunnelSpec {
  const input = record(value, field);
  for (const key of Object.keys(input)) if (!["binding", "routes", "ephemeral"].includes(key)) fail(`${field}.${key} is not a tunnel field; credentials and provider accounts belong to the machine binding.`, `${field}.${key}`);
  const binding = string(input.binding, `${field}.binding`);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(binding)) fail(`${field}.binding must be a registered tunnel binding name.`, `${field}.binding`);
  const routes = stringArray(input.routes, `${field}.routes`) ?? [];
  if (!routes.length || new Set(routes).size !== routes.length) fail(`${field}.routes must name each public route once.`, `${field}.routes`);
  const ephemeral = optionalBoolean(input.ephemeral, `${field}.ephemeral`);
  return { binding, routes, ...(ephemeral ? { ephemeral } : {}) };
}

/** The most a route check may wait: the default startup readiness deadline of a process or service. */
const ROUTE_HEALTH_MAX_TIMEOUT_MS = 120_000;

function routeHealth(value: unknown, field: string, match: string | undefined): RouteHealthCheck {
  const input = record(value, field);
  for (const key of Object.keys(input)) if (!["path", "expectedStatus", "timeoutMs"].includes(key)) fail(`${field}.${key} is not a route health field.`, `${field}.${key}`);
  const healthPath = optionalString(input.path, `${field}.path`);
  // The check path is relative to the route, so it can only reach what the route serves.
  if (healthPath !== undefined && (!/^\/(?:[A-Za-z0-9._~!$&'()+,;=:@/-]*)$/.test(healthPath) || healthPath.includes("//") || healthPath.split("/").some((part) => part === "." || part === ".."))) {
    fail(`${field}.path must be an unambiguous path below the route, starting with "/".`, `${field}.path`);
  }
  if (healthPath && healthPath !== "/" && match === "exact") fail(`${field}.path must be "/" for an exact route, which serves one path.`, `${field}.path`);
  const expectedStatus = input.expectedStatus === undefined ? undefined : integer(input.expectedStatus, `${field}.expectedStatus`, 200, 599);
  if (expectedStatus !== undefined && expectedStatus >= 300 && expectedStatus <= 399) fail(`${field}.expectedStatus cannot be a redirect; the check never follows redirects.`, `${field}.expectedStatus`);
  const timeoutMs = input.timeoutMs === undefined ? undefined : integer(input.timeoutMs, `${field}.timeoutMs`, 1, ROUTE_HEALTH_MAX_TIMEOUT_MS);
  return { ...(healthPath ? { path: healthPath } : {}), ...(expectedStatus === undefined ? {} : { expectedStatus }), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

const LOCAL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * The exact name a local route serves, without the `.localhost` suffix: one
 * or more lowercase DNS labels. A trailing `.localhost` is accepted and
 * dropped, so `rhombus` and `rhombus.localhost` name the same route.
 */
export function exactLocalName(value: string, field = "name"): string {
  const name = value.toLowerCase().endsWith(".localhost") ? value.slice(0, -".localhost".length) : value;
  // One suffix only: a name ending in localhost itself would be stripped again when a recorded start is read back.
  if (!LOCAL_NAME.test(name) || name === "localhost" || name.endsWith(".localhost") || `${name}.localhost`.length > 253) {
    fail(`${field} must be lowercase DNS labels such as rhombus or api.rhombus, served as <name>.localhost.`, field);
  }
  return name;
}

function hostnameSpec(value: unknown, field: string): HostnameSpec {
  const input = record(value, field);
  const tls = input.tls === undefined ? "off" : string(input.tls, `${field}.tls`);
  if (tls !== "off" && tls !== "internal") fail(`${field}.tls must be off or internal.`, `${field}.tls`);
  const hostname = optionalString(input.hostname, `${field}.hostname`);
  const domain = optionalString(input.domain, `${field}.domain`);
  const host = optionalString(input.host, `${field}.host`);
  const exact = optionalBoolean(input.exact, `${field}.exact`);
  if (exact && (!domain || host)) fail(`${field}.exact requires a registered domain and excludes host.`, `${field}.exact`);
  const name = input.name === undefined ? undefined : exactLocalName(string(input.name, `${field}.name`), `${field}.name`);
  if (name !== undefined && (hostname || domain || host || exact)) fail(`${field}.name is a local route's exact .localhost name; it excludes hostname, domain, host and exact.`, `${field}.name`);
  // The generated alias adds a separator and a 22-character minimum
  // worktree suffix; a longer host cannot fit in one DNS label.
  if (host && (!domain || host.length > 40 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host))) fail(`${field}.host requires a registered domain and one DNS label of at most 40 characters.`, `${field}.host`);
  if (domain && hostname) fail(`${field} cannot set both hostname and domain.`, field);
  if (domain && (domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) || domain.endsWith(".localhost"))) {
    fail(`${field}.domain must be a concrete registered domain.`, `${field}.domain`);
  }
  if (domain && input.tls !== undefined) fail(`${field}.tls is controlled by the machine domain registration; omit it from the manifest.`, `${field}.tls`);
  const routePath = optionalString(input.path, `${field}.path`);
  if (routePath && (!/^\/(?:[A-Za-z0-9._~!$&'()+,;=:@/-]*)$/.test(routePath) || routePath.includes("//") || routePath.split("/").some((part) => part === "." || part === ".."))) {
    fail(`${field}.path must be an unambiguous absolute URL path.`, `${field}.path`);
  }
  const match = input.match === undefined ? undefined : string(input.match, `${field}.match`);
  if (match && match !== "exact" && match !== "prefix") fail(`${field}.match must be exact or prefix.`, `${field}.match`);
  const stripPrefix = optionalBoolean(input.stripPrefix, `${field}.stripPrefix`);
  if (stripPrefix && (match === "exact" || !routePath || routePath === "/")) fail(`${field}.stripPrefix requires a non-root prefix path.`, `${field}.stripPrefix`);
  const expandedHostname = hostname?.replaceAll("{project}", "project").replaceAll("{instance}", "instance");
  if (hostname && (expandedHostname?.includes("{") || expandedHostname?.includes("}") || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+localhost$/i.test(expandedHostname!))) {
    fail(`${field}.hostname must be a .localhost hostname using only {project} and {instance} placeholders.`, `${field}.hostname`);
  }
  return {
    target: string(input.target, `${field}.target`),
    ...(hostname ? { hostname } : {}),
    ...(domain ? { domain } : {}),
    ...(host ? { host } : {}),
    ...(exact ? { exact } : {}),
    ...(name ? { name } : {}),
    ...(routePath ? { path: routePath } : {}),
    ...(match ? { match: match as "exact" | "prefix" } : {}),
    ...(stripPrefix === undefined ? {} : { stripPrefix }),
    ...(domain ? {} : { tls }),
    ...(input.health === undefined ? {} : { health: routeHealth(input.health, `${field}.health`, match) }),
    ...(stringArray(input.profiles, `${field}.profiles`) ? { profiles: stringArray(input.profiles, `${field}.profiles`) } : {}),
  };
}

function uniqueNames(value: unknown, field: string): string[] | undefined {
  const names = stringArray(value, field);
  if (names && new Set(names).size !== names.length) fail(`${field} must name each entry once.`, field);
  return names;
}

const RESOURCE_KINDS: readonly ResourceKind[] = ["service", "database", "broker", "cache", "object-store", "browser"];
const RESOURCE_NAME = /^[a-z][a-z0-9_-]{0,39}$/;
const RESOURCE_MEMBER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DATABASE_IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
// An isolated namespace appends a separator and a 13-character owner token.
const NAMESPACE_BASE: Record<string, RegExp> = { database: /^[a-z][a-z0-9_]{0,48}$/, other: /^[a-z0-9][a-z0-9_-]{0,47}$/ };
const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443" };

/** Normalized environment token of a resource or member name. */
export function resourceToken(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

/** Every generated key a resource can emit, whichever target a profile selects. */
export function resourceEnvironmentKeys(name: string, spec: ResourceSpec): string[] {
  const prefix = `DEVFN_RESOURCE_${resourceToken(name)}_`;
  const suffixes: string[] = [];
  if (spec.kind !== "browser") suffixes.push("HOST", "PORT", "ENDPOINT", "URL", "HOST_ENDPOINT", "INTERNAL_ENDPOINT");
  if (spec.kind !== "service") suffixes.push("NAMESPACE");
  if (spec.kind === "database") suffixes.push("DATABASE", ...(spec.namespace?.level === "schema" ? ["SCHEMA"] : []));
  if (spec.kind === "cache" || spec.kind === "object-store") suffixes.push("PREFIX");
  if (spec.kind === "broker") suffixes.push(...(spec.topics ?? []).map((topic) => `TOPIC_${resourceToken(topic)}`), "CONSUMER_GROUP");
  if (spec.kind === "browser") {
    suffixes.push(...(spec.cookies ?? []).map((cookie) => `COOKIE_${resourceToken(cookie)}`));
    suffixes.push(...(spec.storageKeys ?? []).map((key) => `STORAGE_${resourceToken(key)}`));
  }
  return suffixes.map((suffix) => `${prefix}${suffix}`);
}

function resourceMembers(value: unknown, field: string): string[] | undefined {
  const names = uniqueNames(value, field);
  const tokens = new Set<string>();
  for (const name of names ?? []) {
    if (!RESOURCE_MEMBER.test(name)) fail(`${field} entries must use letters, numbers, underscores, and hyphens.`, field);
    if (tokens.has(resourceToken(name))) fail(`${field} has ambiguous names that normalize to ${resourceToken(name)}.`, field);
    tokens.add(resourceToken(name));
  }
  return names;
}

function secretReferences(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  return Object.fromEntries(Object.entries(record(value, field)).map(([name, environment]) => {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) fail(`${field}.${name} must be a lowercase secret field name.`, `${field}.${name}`);
    const key = string(environment, `${field}.${name}`);
    environmentKey(key, `${field}.${name}`);
    return [name, key];
  }));
}

function remoteResourceUrl(value: unknown, kind: ResourceKind, field: string): string {
  const raw = string(value, field);
  let url: URL;
  try { url = new URL(raw); } catch { fail(`${field} must be an absolute URL.`, field); }
  if (url.username || url.password) fail(`${field} must not embed credentials; name them in secrets.`, field);
  // Clients decode percent escapes, so an encoded assignment, query or
  // userinfo would reach them as a credential. A target URL is only a host,
  // port and plain path.
  if (raw.includes("%")) fail(`${field} must not contain percent-encoded data; name credentials in secrets.`, field);
  if (url.search || url.hash || raw.includes("?") || raw.includes("#")) fail(`${field} must not contain a query or fragment; add options in a template.`, field);
  if (!url.hostname) fail(`${field} requires a host.`, field);
  if (!url.port && !DEFAULT_PORTS[url.protocol]) fail(`${field} requires an explicit port for ${url.protocol} targets.`, field);
  if (/[=;@]/.test(url.pathname)) fail(`${field} path must not carry assignments or credentials.`, field);
  if (kind === "database" && url.pathname && url.pathname !== "/") fail(`${field} cannot name a database; the database comes from the resource namespace.`, field);
  return raw;
}

function resourceTarget(value: unknown, kind: ResourceKind, field: string): ResourceTargetSpec {
  const input = record(value, field);
  const secrets = secretReferences(input.secrets, `${field}.secrets`);
  if (input.url !== undefined) {
    for (const key of Object.keys(input)) if (!["url", "secrets"].includes(key)) fail(`${field}.${key} is not a remote target field.`, `${field}.${key}`);
    return { url: remoteResourceUrl(input.url, kind, `${field}.url`), ...(secrets ? { secrets } : {}) };
  }
  for (const key of Object.keys(input)) if (!["node", "port", "scheme", "path", "secrets", "scope", "retention"].includes(key)) fail(`${field}.${key} is not a local target field.`, `${field}.${key}`);
  const { scope, retention } = input;
  if (scope !== undefined && scope !== "runtime" && scope !== "project" && scope !== "machine") {
    fail(`${field}.scope must be runtime, project, or machine.`, `${field}.scope`);
  }
  if (retention !== undefined && (retention !== "keep" || (scope !== "project" && scope !== "machine"))) {
    fail(`${field}.retention must be keep on a project or machine target.`, `${field}.retention`);
  }
  const scheme = optionalString(input.scheme, `${field}.scheme`);
  if (scheme && !/^[a-z][a-z0-9+.-]{0,31}$/.test(scheme)) fail(`${field}.scheme must be a URL scheme without "://".`, `${field}.scheme`);
  const targetPath = optionalString(input.path, `${field}.path`);
  if (targetPath && (!/^\/[A-Za-z0-9._~!$&'()+,:/-]*$/.test(targetPath) || targetPath.split("/").some((part) => part === "." || part === ".."))) {
    fail(`${field}.path must be an absolute URL path without queries, assignments, or dot segments.`, `${field}.path`);
  }
  if (targetPath && kind === "database") fail(`${field}.path cannot name a database; the database comes from the resource namespace.`, `${field}.path`);
  return { node: string(input.node, `${field}.node`), port: string(input.port, `${field}.port`),
    ...(scheme ? { scheme } : {}), ...(targetPath ? { path: targetPath } : {}), ...(secrets ? { secrets } : {}),
    ...(scope ? { scope } : {}), ...(retention ? { retention } : {}) };
}

function resourceNamespace(value: unknown, kind: ResourceKind, field: string): ResourceNamespaceSpec | undefined {
  if (value === undefined) return undefined;
  if (kind === "service") fail(`${field} is unavailable for service resources.`, field);
  const input = record(value, field);
  for (const key of Object.keys(input)) if (!["base", "sharing", "level", "database"].includes(key)) fail(`${field}.${key} is not a namespace field.`, `${field}.${key}`);
  const base = optionalString(input.base, `${field}.base`);
  if (base && !NAMESPACE_BASE[kind === "database" ? "database" : "other"].test(base)) fail(`${field}.base is not a valid ${kind} namespace base.`, `${field}.base`);
  const sharing = input.sharing === undefined ? undefined : string(input.sharing, `${field}.sharing`);
  if (sharing !== undefined && sharing !== "isolated" && sharing !== "shared") fail(`${field}.sharing must be isolated or shared.`, `${field}.sharing`);
  const level = input.level === undefined ? undefined : string(input.level, `${field}.level`);
  if (level !== undefined && (kind !== "database" || (level !== "database" && level !== "schema"))) fail(`${field}.level must be database or schema on a database resource.`, `${field}.level`);
  const database = optionalString(input.database, `${field}.database`);
  if ((level === "schema") !== (database !== undefined)) fail(`${field}.database is required exactly when level is schema.`, `${field}.database`);
  if (database && !DATABASE_IDENTIFIER.test(database)) fail(`${field}.database must be a lowercase database identifier.`, `${field}.database`);
  return { ...(base ? { base } : {}), ...(sharing ? { sharing: sharing as "isolated" | "shared" } : {}),
    ...(level ? { level: level as "database" | "schema" } : {}), ...(database ? { database } : {}) };
}

function resourceSpec(value: unknown, field: string): ResourceSpec {
  const input = record(value, field);
  const kind = string(input.kind, `${field}.kind`) as ResourceKind;
  if (!RESOURCE_KINDS.includes(kind)) fail(`${field}.kind must be one of ${RESOURCE_KINDS.join(", ")}.`, `${field}.kind`);
  const allowed = new Set(["kind", "targets", "defaultTarget", "namespace",
    ...(kind === "broker" ? ["topics", "consumerGroup"] : []), ...(kind === "browser" ? ["cookies", "storageKeys"] : [])]);
  for (const key of Object.keys(input)) if (!allowed.has(key)) fail(`${field}.${key} is not a field of ${kind} resources.`, `${field}.${key}`);
  if (kind === "browser" && (input.targets !== undefined || input.defaultTarget !== undefined)) {
    fail(`${field} browser metadata has no targets.`, `${field}.${input.targets !== undefined ? "targets" : "defaultTarget"}`);
  }
  const targets = input.targets === undefined ? undefined : named(input.targets, `${field}.targets`, (item, itemField) => resourceTarget(item, kind, itemField));
  if (kind !== "browser" && (!targets || !Object.keys(targets).length)) fail(`${field}.targets must declare at least one target.`, `${field}.targets`);
  for (const name of Object.keys(targets ?? {})) if (!RESOURCE_NAME.test(name)) fail(`${field}.targets.${name} must be a lowercase target name.`, `${field}.targets.${name}`);
  const defaultTarget = optionalString(input.defaultTarget, `${field}.defaultTarget`);
  if (defaultTarget && !Object.hasOwn(targets ?? {}, defaultTarget)) fail(`${field}.defaultTarget references unknown target ${defaultTarget}.`, `${field}.defaultTarget`);
  const topics = resourceMembers(input.topics, `${field}.topics`);
  if (kind === "broker" && !topics?.length) fail(`${field}.topics must declare at least one topic.`, `${field}.topics`);
  const consumerGroup = optionalString(input.consumerGroup, `${field}.consumerGroup`);
  if (consumerGroup && !RESOURCE_MEMBER.test(consumerGroup)) fail(`${field}.consumerGroup must use letters, numbers, underscores, and hyphens.`, `${field}.consumerGroup`);
  const cookies = resourceMembers(input.cookies, `${field}.cookies`);
  const storageKeys = resourceMembers(input.storageKeys, `${field}.storageKeys`);
  const namespace = resourceNamespace(input.namespace, kind, `${field}.namespace`);
  return {
    kind,
    ...(targets ? { targets } : {}),
    ...(defaultTarget ? { defaultTarget } : {}),
    ...(namespace ? { namespace } : {}),
    ...(topics ? { topics } : {}),
    ...(consumerGroup ? { consumerGroup } : {}),
    ...(cookies ? { cookies } : {}),
    ...(storageKeys ? { storageKeys } : {}),
  };
}

function validateLocalResourceTarget(config: DevFnConfig, target: Extract<ResourceTargetSpec, { node: string }>, field: string): void {
  const process = config.processes && Object.hasOwn(config.processes, target.node) ? config.processes[target.node] : undefined;
  const service = config.services && Object.hasOwn(config.services, target.node) ? config.services[target.node] : undefined;
  if (!process && !service) fail(`${field}.node references unknown lifecycle node ${target.node}.`, `${field}.node`);
  if (!config.ports || !Object.hasOwn(config.ports, target.port)) fail(`${field}.port references unknown port ${target.port}.`, `${field}.port`);
  const declared = process ? process.ports?.includes(target.port) : service!.ports?.[target.port] !== undefined;
  if (!declared) fail(`${field}.port ${target.port} is not an exposed port declared by ${target.node}.`, `${field}.port`);
}

function validateResourceReferences(config: DevFnConfig): void {
  const resources = config.resources ?? {};
  const tokens = new Map<string, string>();
  const keys = new Map<string, string>();
  const providers = new Map<string, { scope: ResourceScope; field: string }>();
  for (const [name, spec] of Object.entries(resources)) {
    if (!RESOURCE_NAME.test(name)) fail(`resources.${name} must be a lowercase resource name.`, `resources.${name}`);
    const prior = tokens.get(resourceToken(name));
    if (prior) fail(`resources.${prior} and resources.${name} are ambiguous: both normalize to ${resourceToken(name)}.`, `resources.${name}`);
    tokens.set(resourceToken(name), name);
    for (const key of resourceEnvironmentKeys(name, spec)) {
      const owner = keys.get(key);
      if (owner && owner !== name) fail(`resources.${owner} and resources.${name} both emit ${key}.`, `resources.${name}`);
      keys.set(key, name);
    }
    for (const [targetName, target] of Object.entries(spec.targets ?? {})) {
      if (!("node" in target)) continue;
      const field = `resources.${name}.targets.${targetName}`;
      validateLocalResourceTarget(config, target, field);
      const scope = target.scope ?? "runtime";
      const previous = providers.get(target.node);
      if (previous && previous.scope !== scope) {
        fail(`${field}.scope is ${scope}, but ${previous.field}.scope is ${previous.scope} for the same provider node ${target.node}.`, `${field}.scope`);
      }
      if (!previous) providers.set(target.node, { scope, field });
    }
  }
  const consumers = [...Object.entries(config.processes ?? {}).map(([name, spec]) => [`processes.${name}`, spec.resources] as const),
    ...Object.entries(config.services ?? {}).map(([name, spec]) => [`services.${name}`, spec.resources] as const)];
  for (const [field, consumed] of consumers) {
    for (const resource of consumed ?? []) if (!Object.hasOwn(resources, resource)) fail(`${field}.resources references unknown resource ${resource}.`, `${field}.resources`);
  }
  for (const [profileName, profile] of Object.entries(config.profiles)) {
    for (const [resource, target] of Object.entries(profile.resources ?? {})) {
      const field = `profiles.${profileName}.resources.${resource}`;
      if (!Object.hasOwn(resources, resource)) fail(`${field} references unknown resource ${resource}.`, field);
      if (!Object.hasOwn(resources[resource].targets ?? {}, target)) fail(`${field} references unknown target ${target}.`, field);
    }
  }
}

function prerequisites(value: unknown): RuntimePrerequisite[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail("prerequisites must be an array.", "prerequisites");
  return value.map((item, index) => {
    const input = record(item, `prerequisites[${index}]`);
    const optional = optionalBoolean(input.optional, `prerequisites[${index}].optional`);
    return {
      command: string(input.command, `prerequisites[${index}].command`),
      ...(optionalString(input.version, `prerequisites[${index}].version`) ? { version: optionalString(input.version, `prerequisites[${index}].version`) } : {}),
      ...(optional === undefined ? {} : { optional }),
      ...(stringArray(input.profiles, `prerequisites[${index}].profiles`) ? { profiles: stringArray(input.profiles, `prerequisites[${index}].profiles`) } : {}),
    };
  });
}

/** A runtime name as a command selects it (see selectRuntime in @devfn/core): 1 to 24 of [a-z0-9-], alphanumeric at both ends. */
const RUNTIME_NAME_LENGTH = 24;
const isRuntimeNameCharacter = (character: string): boolean => /^[a-z0-9-]$/.test(character);

/** One position of a file-name matcher: a literal character, or the runtime name slot with how much of a name it has read. */
type OutputState = { index: number; read: number; hyphen: boolean };

/**
 * Whether two environment-output file names can name one file, each `{runtime}`
 * token standing for any runtime name, the default runtime's "default"
 * included. The names are compared case-folded, as a case-insensitive file
 * system does. A product of the two small matchers decides it exactly.
 */
function outputNamesOverlap(first: string, second: string): boolean {
  const patterns = [first, second].map((name) => {
    // Only the exact token is the slot; a literal {RUNTIME} folds like any other text.
    const [prefix, suffix] = name.split("{runtime}").map((segment) => segment.toLowerCase());
    return suffix === undefined ? [...prefix] : [...prefix, null, ...suffix];
  });
  const closure = (pattern: Array<string | null>, state: OutputState): OutputState[] =>
    pattern[state.index] === null && state.read > 0 && !state.hyphen ? [state, { index: state.index + 1, read: 0, hyphen: false }] : [state];
  const step = (pattern: Array<string | null>, state: OutputState, character: string): OutputState | undefined => {
    const expected = pattern[state.index];
    if (expected === undefined) return undefined;
    if (expected !== null) return expected === character ? { index: state.index + 1, read: 0, hyphen: false } : undefined;
    if (!isRuntimeNameCharacter(character) || state.read === RUNTIME_NAME_LENGTH || (state.read === 0 && character === "-")) return undefined;
    return { index: state.index, read: state.read + 1, hyphen: character === "-" };
  };
  const alphabet = new Set([...first.toLowerCase(), ...second.toLowerCase(), ..."abcdefghijklmnopqrstuvwxyz0123456789-"]);
  const key = (a: OutputState, b: OutputState) => `${a.index}:${a.read}:${a.hyphen ? 1 : 0}|${b.index}:${b.read}:${b.hyphen ? 1 : 0}`;
  const seen = new Set<string>();
  const queue: Array<[OutputState, OutputState]> = [];
  const visit = (a: OutputState, b: OutputState) => {
    for (const left of closure(patterns[0], a)) for (const right of closure(patterns[1], b)) {
      if (!seen.has(key(left, right))) { seen.add(key(left, right)); queue.push([left, right]); }
    }
  };
  visit({ index: 0, read: 0, hyphen: false }, { index: 0, read: 0, hyphen: false });
  while (queue.length) {
    const [left, right] = queue.shift()!;
    if (left.index === patterns[0].length && right.index === patterns[1].length) return true;
    for (const character of alphabet) {
      const a = step(patterns[0], left, character), b = step(patterns[1], right, character);
      if (a && b) visit(a, b);
    }
  }
  return false;
}

/**
 * Every runtime writes its own files: two `{runtime}` outputs must never
 * resolve to one file for any two runtimes, or one runtime would overwrite
 * another's. An output without the token is written only by the default
 * runtime (a named runtime refuses to start with one), so it must differ from
 * the default runtime's file of each `{runtime}` output; two outputs without
 * the token keep the behavior of earlier releases.
 */
function assertDisjointEnvironmentOutputs(outputs: readonly EnvironmentOutput[]): void {
  const split = outputs.map((output) => {
    const normalized = path.normalize(output.path);
    return { directory: path.dirname(normalized).toLowerCase(), name: path.basename(normalized) };
  });
  for (let first = 0; first < split.length; first += 1) {
    for (let second = first + 1; second < split.length; second += 1) {
      const [a, b] = [split[first], split[second]];
      const templates = [a, b].filter((item) => item.name.includes("{runtime}")).length;
      if (templates === 0 || a.directory !== b.directory) continue;
      const overlap = templates === 2 ? outputNamesOverlap(a.name, b.name)
        : a.name.replace("{runtime}", "default").toLowerCase() === b.name.replace("{runtime}", "default").toLowerCase();
      if (overlap) {
        fail(`environmentOutputs[${first}].path ${outputs[first].path} and environmentOutputs[${second}].path ${outputs[second].path} can name one file; make their names differ outside {runtime} so no runtime name turns one into the other.`, `environmentOutputs[${second}].path`);
      }
    }
  }
}

function environmentOutputs(value: unknown): EnvironmentOutput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail("environmentOutputs must be an array.", "environmentOutputs");
  const outputs = value.map((item, index) => {
    const input = record(item, `environmentOutputs[${index}]`);
    const format = input.format === undefined ? "dotenv" : string(input.format, `environmentOutputs[${index}].format`);
    if (format !== "dotenv" && format !== "json") fail("Environment output format must be dotenv or json.");
    const outputPath = relativePath(input.path, `environmentOutputs[${index}].path`);
    // Each runtime's file sits next to the others; only its name varies.
    if (path.dirname(outputPath).includes("{runtime}")) fail(`environmentOutputs[${index}].path may carry {runtime} only in its file name.`, `environmentOutputs[${index}].path`);
    if (outputPath.split("{runtime}").length > 2) fail(`environmentOutputs[${index}].path may carry {runtime} once.`, `environmentOutputs[${index}].path`);
    return {
      path: outputPath,
      format,
      ...(input.mode === undefined ? {} : { mode: (() => {
        const mode = integer(input.mode, `environmentOutputs[${index}].mode`, 0, 0o777);
        if ((mode & 0o077) !== 0) fail(`environmentOutputs[${index}].mode must not grant group or other permissions.`, `environmentOutputs[${index}].mode`);
        return mode;
      })() }),
    } as EnvironmentOutput;
  });
  assertDisjointEnvironmentOutputs(outputs);
  return outputs;
}

function named<T>(value: unknown, field: string, parser: (item: unknown, itemField: string) => T): Record<string, T> {
  return Object.fromEntries(Object.entries(record(value, field)).map(([name, item]) => [name, parser(item, `${field}.${name}`)]));
}

function validateProcessReferences(config: DevFnConfig, ports: Set<string>, nodes: Set<string>): void {
  for (const [name, process] of Object.entries(config.processes ?? {})) {
    for (const port of process.ports ?? []) if (!ports.has(port)) fail(`processes.${name} references unknown port ${port}.`);
    const healthPort = process.health && (process.health.type === "http" || process.health.type === "tcp") ? process.health.port : undefined;
    if (healthPort && (!ports.has(healthPort) || !process.ports?.includes(healthPort))) fail(`processes.${name}.health references port ${healthPort}, which must also appear in processes.${name}.ports.`);
    if (healthPort && config.ports?.[healthPort]?.protocol === "udp") fail(`processes.${name}.health requires TCP port ${healthPort}, but that allocation uses UDP.`);
    for (const dependency of process.dependsOn ?? []) if (!nodes.has(dependency)) fail(`processes.${name} references unknown dependency ${dependency}.`);
  }
}

function validateServiceReferences(config: DevFnConfig, ports: Set<string>, nodes: Set<string>): void {
  for (const [name, service] of Object.entries(config.services ?? {})) {
    for (const port of Object.keys(service.ports ?? {})) if (!ports.has(port)) fail(`services.${name} references unknown port ${port}.`);
    const healthPort = service.health && (service.health.type === "http" || service.health.type === "tcp") ? service.health.port : undefined;
    if (healthPort && (!ports.has(healthPort) || service.ports?.[healthPort] === undefined)) fail(`services.${name}.health references port ${healthPort}, which must also appear in services.${name}.ports.`);
    if (healthPort && config.ports?.[healthPort]?.protocol === "udp") fail(`services.${name}.health requires TCP port ${healthPort}, but that allocation uses UDP.`);
    for (const dependency of service.dependsOn ?? []) if (!nodes.has(dependency)) fail(`services.${name} references unknown dependency ${dependency}.`);
  }
}

function validateSelectionReferences(config: DevFnConfig, ports: Set<string>, processes: Set<string>, services: Set<string>): void {
  for (const [name, profile] of Object.entries(config.profiles)) {
    for (const process of profile.processes ?? []) if (!processes.has(process)) fail(`profiles.${name} references unknown process ${process}.`);
    for (const service of profile.services ?? []) if (!services.has(service)) fail(`profiles.${name} references unknown service ${service}.`);
    if (!profile.tunnel) continue;
    if (!profile.proxy) fail(`profiles.${name}.tunnel requires proxy: true; public routes are served through the DevFn proxy.`, `profiles.${name}.tunnel`);
    for (const route of profile.tunnel.routes) {
      const hostname = config.hostnames?.[route];
      if (!hostname || (hostname.profiles && !hostname.profiles.includes(name))) fail(`profiles.${name}.tunnel.routes references ${route}, which is not a hostname route of this profile.`, `profiles.${name}.tunnel.routes`);
      if (config.ports?.[hostname.target]?.protocol === "udp") fail(`profiles.${name}.tunnel.routes cannot publish UDP port ${hostname.target}.`, `profiles.${name}.tunnel.routes`);
      // The public hostname is <label>-<worktree>-<suffix>.<binding domain>, one DNS label under it.
      const label = hostname.host ?? route;
      if (label.length > 40 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) fail(`profiles.${name}.tunnel.routes: ${route} needs a lowercase DNS host label of at most 40 characters.`, `profiles.${name}.tunnel.routes`);
    }
  }
  for (const [name, hostname] of Object.entries(config.hostnames ?? {})) {
    if (!ports.has(hostname.target)) fail(`hostnames.${name} references unknown port ${hostname.target}.`);
    for (const profile of hostname.profiles ?? []) if (!config.profiles[profile]) fail(`hostnames.${name} references unknown profile ${profile}.`);
    const activeProfiles = hostname.profiles ?? Object.keys(config.profiles);
    if (config.ports?.[hostname.target]?.protocol === "udp" && activeProfiles.some((profile) => config.profiles[profile]?.proxy)) {
      fail(`hostnames.${name} cannot target UDP port ${hostname.target} from a proxy-enabled profile.`, `hostnames.${name}.target`);
    }
  }
  if (config.defaultProfile && !config.profiles[config.defaultProfile]) fail(`defaultProfile references unknown profile ${config.defaultProfile}.`);
}

function validateReferences(config: DevFnConfig): void {
  const ports = new Set(Object.keys(config.ports ?? {}));
  const processes = new Set(Object.keys(config.processes ?? {}));
  const services = new Set(Object.keys(config.services ?? {}));
  for (const name of [...processes, ...services]) if (!/^[A-Za-z0-9_.-]+$/.test(name) || name !== name.trim()) fail(`Lifecycle node ${name} must use only letters, numbers, dots, underscores, and hyphens.`);
  for (const name of ports) if (!/^[A-Za-z0-9_.-]+$/.test(name) || name !== name.trim()) fail(`Port name ${JSON.stringify(name)} must use only letters, numbers, dots, underscores, and hyphens.`);
  const collision = [...processes].find((name) => services.has(name));
  if (collision) fail(`Lifecycle node ${collision} cannot be both a process and a service.`);
  const nodes = new Set([...processes, ...services]);
  validateProcessReferences(config, ports, nodes);
  validateServiceReferences(config, ports, nodes);
  validateSelectionReferences(config, ports, processes, services);
  validateResourceReferences(config);
  const environmentOwners = new Map<string, string>();
  for (const [name, spec] of Object.entries(config.ports ?? {})) {
    if (spec.env?.toUpperCase().startsWith("DEVFN_")) fail(`ports.${name}.env cannot use reserved DEVFN_ runtime variables.`, `ports.${name}.env`);
    if (spec.env) environmentKey(spec.env, `ports.${name}.env`);
    const generated = `DEVFN_PORT_${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
    const generatedUrl = `DEVFN_URL_${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
    for (const environmentName of new Set([generated, generatedUrl, ...(spec.env ? [spec.env] : [])])) {
      const owner = environmentOwners.get(environmentName.toUpperCase());
      if (owner !== undefined && owner !== name) fail(`Ports ${owner} and ${name} both emit environment variable ${environmentName}.`, `ports.${name}`);
      environmentOwners.set(environmentName.toUpperCase(), name);
    }
  }
  for (const [name, spec] of Object.entries(config.hostnames ?? {})) {
    if (spec.name) continue;
    if (spec.domain) {
      const label = spec.host ?? name;
      if (label.length > 40 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) {
        fail(`hostnames.${name} requires a registered-domain host label of at most 40 DNS-safe characters.`, `hostnames.${name}${spec.host ? ".host" : ""}`);
      }
      continue;
    }
    const expanded = (spec.hostname ?? `${name}-{instance}.localhost`).replaceAll("{instance}", "instance").replaceAll("{project}", config.project.id);
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+localhost$/i.test(expanded)) fail(`hostnames.${name}.hostname resolves to an invalid .localhost hostname for project ${config.project.id}.`, `hostnames.${name}.hostname`);
  }
}

export function validateDevFnConfig(value: unknown): DevFnConfig {
  const input = record(value, "config");
  if (input.version !== 1) fail("config.version must be 1.", "version");
  const project = record(input.project, "project");
  const profiles = named(input.profiles, "profiles", profileSpec);
  if (Object.keys(profiles).length === 0) fail("At least one profile is required.", "profiles");
  const config: DevFnConfig = {
    version: 1,
    project: { id: string(project.id, "project.id"), ...(optionalString(project.name, "project.name") ? { name: optionalString(project.name, "project.name") } : {}) },
    profiles,
    ...(optionalString(input.defaultProfile, "defaultProfile") ? { defaultProfile: optionalString(input.defaultProfile, "defaultProfile") } : {}),
    ...(input.runtimeDir === undefined ? {} : { runtimeDir: relativePath(input.runtimeDir, "runtimeDir") }),
    ...(input.ports === undefined ? {} : { ports: named(input.ports, "ports", portSpec) }),
    ...(input.processes === undefined ? {} : { processes: named(input.processes, "processes", processSpec) }),
    ...(input.services === undefined ? {} : { services: named(input.services, "services", serviceSpec) }),
    ...(input.hostnames === undefined ? {} : { hostnames: named(input.hostnames, "hostnames", hostnameSpec) }),
    ...(input.resources === undefined ? {} : { resources: named(input.resources, "resources", resourceSpec) }),
    ...(prerequisites(input.prerequisites) ? { prerequisites: prerequisites(input.prerequisites) } : {}),
    ...(environmentOutputs(input.environmentOutputs) ? { environmentOutputs: environmentOutputs(input.environmentOutputs) } : {}),
    ...(input.policy === undefined ? {} : { policy: relativePath(input.policy, "policy") }),
  };
  if (!config.defaultProfile && !config.profiles.default) {
    fail("profiles.default is required when defaultProfile is omitted.", "profiles.default");
  }
  validateReferences(config);
  return config;
}

function policyEntry(value: unknown, field: string): PortPolicyEntry {
  const input = record(value, field);
  const kind = string(input.kind, `${field}.kind`);
  if (!["protected", "preferred", "excluded"].includes(kind)) fail(`${field}.kind is unsupported.`);
  const configuredRange = range(input.range, `${field}.range`);
  const port = input.port === undefined ? undefined : integer(input.port, `${field}.port`);
  if ((port === undefined) === (configuredRange === undefined)) fail(`${field} requires exactly one of port or range.`);
  return {
    name: string(input.name, `${field}.name`),
    kind: kind as PortPolicyEntry["kind"],
    ...(port === undefined ? {} : { port }),
    ...(configuredRange === undefined ? {} : { range: configuredRange }),
    ...(optionalString(input.project, `${field}.project`) ? { project: optionalString(input.project, `${field}.project`) } : {}),
    ...(optionalString(input.description, `${field}.description`) ? { description: optionalString(input.description, `${field}.description`) } : {}),
  };
}

export function validateDevFnPolicy(value: unknown): DevFnPolicy {
  const input = record(value, "policy");
  if (input.version !== 1) fail("policy.version must be 1.", "version");
  const ports = input.ports === undefined ? undefined : (() => {
    if (!Array.isArray(input.ports)) fail("policy.ports must be an array.", "ports");
    return input.ports.map((item, index) => policyEntry(item, `ports[${index}]`));
  })();
  const hostnameSuffix = optionalString(input.hostnameSuffix, "hostnameSuffix");
  // The shortest generated hostname adds a one-character route key and a
  // 23-character "-o-<20 hex>" owner component, within 253 characters.
  if (hostnameSuffix && (!/^\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*localhost$/i.test(hostnameSuffix) || hostnameSuffix.length > 229)) fail("hostnameSuffix must be a valid dot-prefixed .localhost suffix.", "hostnameSuffix");
  return {
    version: 1,
    ...(range(input.fallbackRange, "fallbackRange") ? { fallbackRange: range(input.fallbackRange, "fallbackRange") } : {}),
    ...(hostnameSuffix ? { hostnameSuffix } : {}),
    ...(ports ? { ports } : {}),
  };
}
