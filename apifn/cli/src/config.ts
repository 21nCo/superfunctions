import { existsSync } from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";
import { exoticKind } from "./commands/mcp-plain-data.js";

export interface ApifnConfig {
  openapi?: {
    info?: {
      title?: string;
      version?: string;
      description?: string;
      termsOfService?: string;
      contact?: { name?: string; url?: string; email?: string };
      license?: { name: string; url?: string };
    };
    servers?: Array<{ url: string; description?: string }>;
  };
  router?: string;
  collection?: string;
  output?: string;
  defaultEnvironment?: string;
  watchfn?: { url?: string };
  diff?: { failOnBreaking?: boolean; ignoreExtensions?: boolean };
  snippets?: string[];
  /** Defaults for `apifn mcp`; its flags win. */
  mcp?: ApifnMcpConfig;
}

/** The `mcp` block: the same fields as the `apifn mcp` flags. */
export interface ApifnMcpConfig {
  /** OpenAPI document to read instead of the router. */
  spec?: string;
  baseUrl?: string;
  include?: string[];
  exclude?: string[];
  allowMutations?: boolean;
  includeDeprecated?: boolean;
  prefix?: string;
  /** Upstream headers, each read from the named environment variable: `{ Authorization: "API_TOKEN" }`. */
  headers?: Record<string, string>;
  /** Per-call timeout in milliseconds. */
  timeout?: number;
  maxResponseBytes?: number;
  /** Serve Streamable HTTP on this port of 127.0.0.1 (0 picks a free one), as `--http` does. */
  http?: number;
  /** Print the tools and skipped operations, then exit, as `--list` does. */
  list?: boolean;
  /**
   * The security schemes a router's routes name in their `security` (router documents only), each
   * sent as a header the operator supplies: `{ keyAuth: { type: "apiKey", in: "header", name: "X-Api-Key" } }`.
   */
  securitySchemes?: Record<string, ApifnMcpSecurityScheme>;
}

/** A header-based security scheme the `mcp` block can declare for a router's document. */
export type ApifnMcpSecurityScheme =
  | { type: "apiKey"; in: "header"; name: string; description?: string }
  | { type: "http"; scheme: string; bearerFormat?: string; description?: string };

const DEFAULT_CONFIG_FILE = "apifn.config.ts";

export function defineConfig(config: ApifnConfig): ApifnConfig {
  return config;
}

function ensureString(value: unknown, pathLabel: string): void {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`${pathLabel} must be a string`);
  }
}

function ensureBoolean(value: unknown, pathLabel: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`${pathLabel} must be a boolean`);
  }
}

function ensureStringArray(value: unknown, pathLabel: string): void {
  if (value !== undefined && (!Array.isArray(value) || value.some((v) => typeof v !== "string"))) {
    throw new Error(`${pathLabel} must be a string[]`);
  }
}

const MCP_FIELDS = new Set([
  "spec",
  "baseUrl",
  "include",
  "exclude",
  "allowMutations",
  "includeDeprecated",
  "prefix",
  "headers",
  "timeout",
  "maxResponseBytes",
  "http",
  "list",
  "securitySchemes",
]);

/** The fields of each scheme type `mcp.securitySchemes` accepts. */
const SCHEME_FIELDS: Record<string, Record<string, (value: unknown) => boolean>> = {
  apiKey: {
    type: () => true,
    in: (value) => value === "header",
    name: (value) => typeof value === "string" && value.length > 0,
    description: (value) => typeof value === "string",
  },
  http: {
    type: () => true,
    scheme: (value) => typeof value === "string" && value.length > 0,
    bearerFormat: (value) => typeof value === "string",
    description: (value) => typeof value === "string",
  },
};
const REQUIRED_SCHEME_FIELDS: Record<string, string[]> = { apiKey: ["in", "name"], http: ["scheme"] };

function validateMcpSecuritySchemes(value: unknown): void {
  if (value === undefined) return;
  if (!isPlainRecord(value)) throw new Error("mcp.securitySchemes must be an object of scheme name to scheme");
  for (const [name, scheme] of ownDataEntries(value, "mcp.securitySchemes")) {
    const at = `mcp.securitySchemes.${name}`;
    // The generator copies the scheme table by assignment, where this name sets the prototype.
    if (name === "__proto__") throw new Error(`${at} is not a supported scheme name`);
    if (!isPlainRecord(scheme)) throw new Error(`${at} must be a plain object`);
    const fields = new Map(ownDataEntries(scheme, at));
    const type = fields.get("type");
    const checks = typeof type === "string" && Object.hasOwn(SCHEME_FIELDS, type) ? SCHEME_FIELDS[type] : undefined;
    if (!checks) throw new Error(`${at}.type must be "apiKey" or "http"`);
    for (const [key, field] of fields) {
      if (!Object.hasOwn(checks, key)) throw new Error(`Unknown config field: ${at}.${key}`);
      if (!checks[key](field)) throw new Error(`${at}.${key} is not valid for an ${type} scheme${key === "in" ? ' (only "header")' : ""}`);
    }
    const missing = REQUIRED_SCHEME_FIELDS[type as string].find((key) => !fields.has(key));
    if (missing) throw new Error(`${at}.${missing} is required for an ${type} scheme`);
  }
}

function ensureInteger(value: unknown, pathLabel: string, min: number, max: number): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)) {
    throw new Error(`${pathLabel} must be an integer from ${min} to ${max}`);
  }
}

/** True for an object literal: Object.prototype or a null prototype. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || exoticKind(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The values of a plain container's own keys, each checked to be an enumerable data property with
 * a string key: the only keys the IPC snapshot copies, so validation and the snapshot see the same
 * data. A symbol key, a non-enumerable or accessor property is an error, never silently dropped.
 * `keyLabel` names a key in that error.
 */
function ownDataEntries(
  value: object,
  pathLabel: string,
  skip?: (key: string) => boolean,
  keyLabel: (key: string) => string = (key) => `${pathLabel}.${key}`
): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") throw new Error(`${pathLabel} must not have symbol keys`);
    if (skip?.(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!descriptor.enumerable || !("value" in descriptor)) {
      throw new Error(`${keyLabel(key)} must be a plain enumerable data property`);
    }
    entries.push([key, descriptor.value]);
  }
  return entries;
}

/** A plain array (no subclass, no extra or accessor properties) of strings. */
function ensurePlainStringArray(value: unknown, pathLabel: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || exoticKind(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(`${pathLabel} must be a string[]`);
  }
  const items = ownDataEntries(value, pathLabel, (key) => key === "length");
  if (items.length !== value.length || items.some(([key, item], index) => key !== String(index) || typeof item !== "string")) {
    throw new Error(`${pathLabel} must be a string[]`);
  }
}

function validateMcpConfig(value: unknown): void {
  // Plain data only: an object literal whose fields are its own enumerable data properties, so
  // what is validated here is exactly what the snapshot sends to the command.
  if (!isPlainRecord(value)) {
    throw new Error("mcp must be a plain object");
  }
  const entries = ownDataEntries(value, "mcp");
  for (const [key] of entries) {
    if (!MCP_FIELDS.has(key)) throw new Error(`Unknown config field: mcp.${key}`);
  }
  const mcp = Object.setPrototypeOf(Object.fromEntries(entries), null) as Record<string, unknown>;
  ensureString(mcp.spec, "mcp.spec");
  ensureString(mcp.baseUrl, "mcp.baseUrl");
  ensureString(mcp.prefix, "mcp.prefix");
  ensurePlainStringArray(mcp.include, "mcp.include");
  ensurePlainStringArray(mcp.exclude, "mcp.exclude");
  ensureBoolean(mcp.allowMutations, "mcp.allowMutations");
  ensureBoolean(mcp.includeDeprecated, "mcp.includeDeprecated");
  ensureBoolean(mcp.list, "mcp.list");
  // The largest delay a Node timer accepts.
  ensureInteger(mcp.timeout, "mcp.timeout", 1, 2_147_483_647);
  ensureInteger(mcp.maxResponseBytes, "mcp.maxResponseBytes", 1, Number.MAX_SAFE_INTEGER);
  ensureInteger(mcp.http, "mcp.http", 0, 65_535);
  if (mcp.headers !== undefined) {
    // A plain object only: a Map or Headers has no own enumerable entries, so its credentials
    // would be dropped without a word.
    if (!isPlainRecord(mcp.headers)) {
      throw new Error("mcp.headers must be an object of header name to environment variable name");
    }
    // An error never repeats a header's name: it may be a credential given there by mistake.
    for (const [index, [, variable]] of ownDataEntries(mcp.headers, "mcp.headers", undefined, () => "each mcp.headers entry").entries()) {
      if (typeof variable !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) {
        throw new Error(`mcp.headers entry ${index + 1} must name an environment variable`);
      }
    }
  }
  validateMcpSecuritySchemes(mcp.securitySchemes);
}

/**
 * A plain copy of a validated `mcp` block: the value the mcp loader sends to the command over IPC.
 * Validation allows only own enumerable data properties, plain arrays and plain records, so the
 * copy holds exactly the fields that were checked; it is validated again to keep that true.
 */
export function snapshotMcpConfig(mcp: ApifnMcpConfig): ApifnMcpConfig {
  validateMcpConfig(mcp);
  const snapshot: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(mcp)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) snapshot[key] = Array.from({ length: value.length }, (_, index) => value[index] as string);
    else if (key === "headers") snapshot.headers = Object.fromEntries(Object.entries(value as Record<string, string>));
    else if (key === "securitySchemes") {
      snapshot.securitySchemes = Object.fromEntries(Object.entries(value as object).map(([name, scheme]) => [name, { ...scheme }]));
    }
    else snapshot[key] = value;
  }
  validateMcpConfig(snapshot);
  return snapshot as ApifnMcpConfig;
}

function validateConfig(raw: unknown): ApifnConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Config must export an object");
  }

  const config = raw as Record<string, unknown>;
  const allowed = new Set([
    "openapi",
    "router",
    "collection",
    "output",
    "defaultEnvironment",
    "watchfn",
    "diff",
    "snippets",
    "mcp",
  ]);

  for (const key of Object.keys(config)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown config field: ${key}`);
    }
  }

  ensureString(config.router, "router");
  ensureString(config.collection, "collection");
  ensureString(config.output, "output");
  ensureString(config.defaultEnvironment, "defaultEnvironment");

  if (config.openapi !== undefined) {
    if (!config.openapi || typeof config.openapi !== "object" || Array.isArray(config.openapi)) {
      throw new Error("openapi must be an object");
    }

    const openapi = config.openapi as Record<string, unknown>;
    if (openapi.info !== undefined) {
      if (!openapi.info || typeof openapi.info !== "object" || Array.isArray(openapi.info)) {
        throw new Error("openapi.info must be an object");
      }
      const info = openapi.info as Record<string, unknown>;
      ensureString(info.title, "info.title");
      ensureString(info.version, "info.version");
      ensureString(info.description, "info.description");
      ensureString(info.termsOfService, "info.termsOfService");
    }

    if (openapi.servers !== undefined) {
      if (!Array.isArray(openapi.servers)) {
        throw new Error("openapi.servers must be an array");
      }
      for (const [index, server] of openapi.servers.entries()) {
        if (!server || typeof server !== "object" || Array.isArray(server)) {
          throw new Error(`openapi.servers[${index}] must be an object`);
        }
        const serverRecord = server as Record<string, unknown>;
        ensureString(serverRecord.url, `openapi.servers[${index}].url`);
        ensureString(serverRecord.description, `openapi.servers[${index}].description`);
      }
    }
  }

  if (config.watchfn !== undefined) {
    if (!config.watchfn || typeof config.watchfn !== "object" || Array.isArray(config.watchfn)) {
      throw new Error("watchfn must be an object");
    }
    ensureString((config.watchfn as Record<string, unknown>).url, "watchfn.url");
  }

  if (config.diff !== undefined) {
    if (!config.diff || typeof config.diff !== "object" || Array.isArray(config.diff)) {
      throw new Error("diff must be an object");
    }
    const diff = config.diff as Record<string, unknown>;
    ensureBoolean(diff.failOnBreaking, "diff.failOnBreaking");
    ensureBoolean(diff.ignoreExtensions, "diff.ignoreExtensions");
  }

  ensureStringArray(config.snippets, "snippets");
  if (config.mcp !== undefined) validateMcpConfig(config.mcp);

  return config as ApifnConfig;
}

export async function loadConfig(options?: {
  cwd?: string;
  configPath?: string;
}): Promise<{ config: ApifnConfig; path?: string }> {
  const cwd = options?.cwd ?? process.cwd();
  const configuredPath = options?.configPath;
  const candidates = configuredPath
    ? [configuredPath]
    : ["apifn.config.ts", "apifn.config.js", "apifn.config.mjs"];

  for (const candidate of candidates) {
    const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
    if (!existsSync(resolved)) {
      continue;
    }

    const jiti = createJiti(process.cwd(), { moduleCache: false });
    const loaded = (await jiti.import(resolved)) as { default?: unknown };
    const configValue = loaded?.default ?? loaded;
    return { config: validateConfig(configValue), path: resolved };
  }

  if (configuredPath) {
    throw new Error(`Config file not found: ${configuredPath}`);
  }

  return { config: {}, path: undefined };
}

export const DEFAULT_CONFIG_PATH = DEFAULT_CONFIG_FILE;
